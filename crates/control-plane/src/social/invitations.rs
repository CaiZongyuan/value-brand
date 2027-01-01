use std::collections::{HashMap, HashSet};

use axum::{
    Json,
    body::Bytes,
    extract::{Path, RawQuery},
};
use rusqlite::{OptionalExtension, Row, params};
use serde::Serialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::{
    Account, DomainError, JsonResult, SocialDb,
    groups::{optional_id, parse_body, parse_member_ids},
    now_ms,
};
use crate::INTERNAL_ERROR;

const INVITATION_LIFETIME_MS: i64 = 7 * 24 * 60 * 60 * 1000;

#[derive(Clone, Debug)]
struct InvitationRow {
    id: String,
    conversation_id: String,
    participant_id: String,
    recipient_id: Option<String>,
    actor_id: String,
    status: String,
}

fn read_invitation(row: &Row<'_>) -> rusqlite::Result<InvitationRow> {
    Ok(InvitationRow {
        id: row.get(0)?,
        conversation_id: row.get(1)?,
        participant_id: row.get(2)?,
        recipient_id: row.get(3)?,
        actor_id: row.get(4)?,
        status: row.get(5)?,
    })
}

const INV_COLS: &str = "id,conversationId,participantId,recipientId,actorId,status";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InviteInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_request_id: Option<String>,
    pub member_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegate_id: Option<String>,
}

impl SocialDb<'_> {
    fn alert_invitation(&self, inv: &InvitationRow) -> Result<(), DomainError> {
        let mut recipients = HashSet::new();
        recipients.insert(inv.actor_id.as_str());
        if let Some(ref recipient) = inv.recipient_id {
            recipients.insert(recipient.as_str());
        }
        for uid in recipients {
            if !uid.is_empty() {
                self.notify(uid, "invitation", &inv.id)?;
            }
        }
        Ok(())
    }

    pub(crate) fn expire_invitations(&self) -> Result<(), DomainError> {
        let mut stmt = self.db.prepare_cached(&format!(
            "UPDATE chat_invitations SET status='expired'
             WHERE status='pending' AND expiresAt<=?1
             RETURNING {INV_COLS}"
        ))?;
        let expired: Vec<InvitationRow> = stmt
            .query_map([now_ms()], read_invitation)?
            .collect::<rusqlite::Result<_>>()?;
        for inv in &expired {
            self.alert_invitation(inv)?;
        }
        Ok(())
    }

    pub(crate) fn cancel_pending_invitations_by(
        &self,
        room_id: &str,
        actor_or_inviter: Option<&str>,
    ) -> Result<(), DomainError> {
        let cancelled: Vec<InvitationRow> = if let Some(participant_id) = actor_or_inviter {
            let mut stmt = self.db.prepare_cached(&format!(
                "UPDATE chat_invitations SET status='cancelled'
                 WHERE conversationId=?1 AND status='pending' AND (actorId=?2 OR inviterId=?2)
                 RETURNING {INV_COLS}"
            ))?;
            stmt.query_map([room_id, participant_id], read_invitation)?
                .collect::<rusqlite::Result<_>>()?
        } else {
            let mut stmt = self.db.prepare_cached(&format!(
                "UPDATE chat_invitations SET status='cancelled'
                 WHERE conversationId=?1 AND status='pending'
                 RETURNING {INV_COLS}"
            ))?;
            stmt.query_map([room_id], read_invitation)?
                .collect::<rusqlite::Result<_>>()?
        };
        for inv in &cancelled {
            self.alert_invitation(inv)?;
        }
        Ok(())
    }

    pub(crate) fn notify_removal(
        &self,
        room_id: &str,
        participant_id: &str,
    ) -> Result<(), DomainError> {
        if !participant_id.starts_with("agent:") {
            return self.notify(participant_id, "removed", room_id);
        }
        let inv = self
            .db
            .prepare_cached(
                "SELECT id,recipientId FROM chat_invitations
                 WHERE conversationId=?1 AND participantId=?2 AND status='accepted'
                 ORDER BY rowid DESC LIMIT 1",
            )?
            .query_row([room_id, participant_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .optional()?;
        if let Some((inv_id, Some(recipient_id))) = inv {
            self.notify(&recipient_id, "invitation", &inv_id)?;
        }
        Ok(())
    }

    pub(crate) fn invite_members(
        &self,
        room_id: &str,
        actor: &Value,
        ids: &[String],
    ) -> Result<String, DomainError> {
        let access = self.access(room_id)?;
        if access.room.kind != "group" {
            return Err(DomainError::bad_request("只能邀请加入群聊"));
        }
        let active: HashSet<String> = access
            .members
            .iter()
            .map(|m| m.participant_id.clone())
            .collect();
        let actor_id = actor["id"]
            .as_str()
            .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
        let actor_name = actor["name"]
            .as_str()
            .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
        if !active.contains(actor_id) {
            return Err(DomainError::forbidden("受托助手尚未加入该群"));
        }
        self.expire_invitations()?;
        let mut seen = HashSet::new();
        for id in ids {
            if !seen.insert(id.as_str()) || active.contains(id) {
                continue;
            }
            let target = self.available(id)?;
            if target["id"].as_str() == Some("agent:ops") {
                return Err(DomainError::forbidden("运营助手仅限管理面板使用"));
            }
            let automatic = target["id"].as_str() == Some("agent:events");
            let recipient = if target["kind"].as_str() == Some("human") {
                target["id"].as_str().map(str::to_owned)
            } else {
                target["ownerId"].as_str().map(str::to_owned)
            };
            let status = if automatic { "accepted" } else { "pending" };
            let expires_at = now_ms() + INVITATION_LIFETIME_MS;
            let inserted = self
                .db
                .prepare_cached(&format!(
                    "INSERT INTO chat_invitations
                     (id,conversationId,participantId,recipientId,inviter,inviterId,actorId,status,expiresAt)
                     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT DO NOTHING
                     RETURNING {INV_COLS}"
                ))?
                .query_row(
                    params![
                        Uuid::new_v4().to_string(),
                        room_id,
                        id,
                        recipient,
                        actor_name,
                        actor_id,
                        self.user.id,
                        status,
                        expires_at,
                    ],
                    read_invitation,
                )
                .optional()?;
            if let Some(inv) = inserted {
                self.alert_invitation(&inv)?;
                if automatic {
                    self.join(room_id, &target)?;
                    self.audience_changed(room_id)?;
                }
            }
        }
        Ok(room_id.to_owned())
    }

    pub(crate) fn invite_command(
        &self,
        room_id: &str,
        input: &InviteInput,
    ) -> Result<Value, DomainError> {
        let action = format!("invite:{room_id}");
        self.command(&action, input.client_request_id.as_deref(), input, || {
            let actor = self.inviter_participant(input.delegate_id.as_deref())?;
            self.invite_members(room_id, &actor, &input.member_ids)
        })?;
        self.room_view(room_id)
    }

    fn active_assistant_invites(&self) -> Result<HashMap<String, String>, DomainError> {
        let agent_id = format!("agent:{}", self.user.id);
        let mut stmt = self.db.prepare_cached(
            "SELECT i.id, i.conversationId FROM chat_invitations i
             JOIN chat_members m ON m.roomId=i.conversationId AND m.participantId=i.participantId AND m.endSeq IS NULL
             WHERE i.recipientId=?1 AND i.participantId=?2 AND i.status='accepted'
             ORDER BY i.rowid",
        )?;
        let mut map = HashMap::new();
        let mut rows = stmt.query([&self.user.id, &agent_id])?;
        while let Some(row) = rows.next()? {
            let invite_id: String = row.get(0)?;
            let room_id: String = row.get(1)?;
            map.insert(room_id, invite_id);
        }
        Ok(map)
    }

    pub(crate) fn withdraw_assistant(&self, invite_id: &str) -> Result<Value, DomainError> {
        let inv = self
            .db
            .prepare_cached(&format!(
                "SELECT {INV_COLS} FROM chat_invitations WHERE id=?1"
            ))?
            .query_row([invite_id], read_invitation)
            .optional()?;
        let own_agent = format!("agent:{}", self.user.id);
        let Some(inv) = inv else {
            return Err(DomainError::forbidden("无权处理该邀请"));
        };
        if inv.recipient_id.as_deref() != Some(self.user.id.as_str())
            || inv.participant_id != own_agent
        {
            return Err(DomainError::forbidden("无权处理该邀请"));
        }
        let active = self.active_assistant_invites()?;
        if active.get(&inv.conversation_id).map(String::as_str) != Some(invite_id) {
            return Err(DomainError::conflict(
                "助手已离群或重新加入，请刷新邀请记录",
            ));
        }
        self.remove_member_internal(&inv.conversation_id, &inv.participant_id, None)
    }

    pub(crate) fn list_invitations(&self, all: bool) -> Result<Value, DomainError> {
        self.expire_invitations()?;
        let active = if all {
            self.active_assistant_invites()?
        } else {
            HashMap::new()
        };
        let own_agent = format!("agent:{}", self.user.id);
        let mut stmt = self.db.prepare_cached(
            "SELECT i.id, i.conversationId, r.title, i.participantId, i.inviter, i.inviterId,
                    i.status, i.expiresAt, CASE WHEN i.inviterId<>i.actorId THEN i.actorId END AS onBehalfOf
             FROM chat_invitations i JOIN chat_rooms r ON r.id=i.conversationId
             WHERE (i.recipientId=?1 AND i.status='pending' AND i.expiresAt>?2 AND r.closed=0)
                OR (?3=1 AND (i.recipientId=?1 OR i.actorId=?1))
             ORDER BY i.rowid DESC",
        )?;
        let rows: Vec<Value> = stmt
            .query_map(params![self.user.id, now_ms(), i64::from(all)], |row| {
                let id: String = row.get(0)?;
                let conversation_id: String = row.get(1)?;
                let title: String = row.get(2)?;
                let participant_id: String = row.get(3)?;
                let inviter: String = row.get(4)?;
                let inviter_id: String = row.get(5)?;
                let status: String = row.get(6)?;
                let expires_at: i64 = row.get(7)?;
                let on_behalf_of: Option<String> = row.get(8)?;
                let mut item = json!({
                    "id": id,
                    "conversationId": conversation_id,
                    "title": title,
                    "participantId": participant_id,
                    "inviter": inviter,
                    "inviterId": inviter_id,
                    "status": status,
                    "expiresAt": expires_at,
                    "onBehalfOf": on_behalf_of,
                });
                if all && participant_id == own_agent && status == "accepted" {
                    item["assistantActive"] = json!(
                        active.get(&conversation_id).map(String::as_str) == Some(id.as_str())
                    );
                }
                Ok(item)
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Value::Array(rows))
    }

    pub(crate) fn decide_invitation(
        &self,
        invite_id: &str,
        status: &str,
    ) -> Result<Value, DomainError> {
        self.expire_invitations()?;
        let inv = self
            .db
            .prepare_cached(&format!(
                "SELECT {INV_COLS} FROM chat_invitations WHERE id=?1"
            ))?
            .query_row([invite_id], read_invitation)
            .optional()?
            .ok_or_else(|| DomainError::not_found("邀请不存在"))?;
        let expected_actor = if status == "cancelled" {
            Some(inv.actor_id.as_str())
        } else {
            inv.recipient_id.as_deref()
        };
        if expected_actor != Some(self.user.id.as_str()) {
            return Err(DomainError::forbidden("无权处理该邀请"));
        }
        if inv.status == "expired" {
            return Ok(json!({ "status": "expired" }));
        }
        if inv.status != "pending" && inv.status != status {
            return Err(DomainError::conflict("邀请已处理或撤销"));
        }
        let room_id = inv.conversation_id.clone();
        if inv.status == "pending" {
            self.db
                .prepare_cached("UPDATE chat_invitations SET status=?1 WHERE id=?2")?
                .execute([status, invite_id])?;
            if status == "accepted" {
                let participant = self.participant(&inv.participant_id)?;
                self.join(&room_id, &participant)?;
                self.audience_changed(&room_id)?;
            }
            self.alert_invitation(&inv)?;
        }
        Ok(json!({ "status": status, "conversationId": room_id }))
    }
}

// --- HTTP Handlers ---

pub(super) async fn list_handler(account: Account, RawQuery(query): RawQuery) -> JsonResult {
    let all = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "all")
        .is_some_and(|(_, v)| v == "1");
    account
        .run_write(move |ctx| ctx.list_invitations(all))
        .await
        .map(Json)
}

pub(super) async fn decide_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let parsed = parse_body(&body)?;
    let accept = parsed
        .get("accept")
        .and_then(Value::as_bool)
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 accept"))?;
    let status = if accept { "accepted" } else { "declined" };
    account
        .run_write(move |ctx| ctx.decide_invitation(&id, status))
        .await
        .map(Json)
}

pub(super) async fn cancel_handler(account: Account, Path(id): Path<String>) -> JsonResult {
    account
        .run_write(move |ctx| ctx.decide_invitation(&id, "cancelled"))
        .await
        .map(Json)
}

pub(super) async fn withdraw_handler(account: Account, Path(id): Path<String>) -> JsonResult {
    account
        .run_write(move |ctx| ctx.withdraw_assistant(&id))
        .await
        .map(Json)
}

pub(super) async fn invite_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let parsed = parse_body(&body)?;
    let client_request_id = optional_id(parsed.get("clientRequestId"), "clientRequestId")?;
    let member_ids = parsed
        .get("memberIds")
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 memberIds"))
        .and_then(|v| parse_member_ids(v, "memberIds"))?;
    let delegate_id = optional_id(parsed.get("delegateId"), "delegateId")?;
    let input = InviteInput {
        client_request_id,
        member_ids,
        delegate_id,
    };
    account
        .run_write(move |ctx| ctx.invite_command(&id, &input))
        .await
        .map(Json)
}
