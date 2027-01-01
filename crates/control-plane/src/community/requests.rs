use std::collections::HashMap;

use axum::{Json, body::Bytes, extract::Path};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

use super::{
    AccountRow, BAD_INPUT, CommunityCtx, check_keys, member_for, parse_json_object, req_nonneg_int,
    req_str, require_change, run_community_write,
};
use crate::{
    INTERNAL_ERROR,
    social::{Account, DomainError, JsonResult, now_ms, send_direct_message},
};

pub(crate) fn list_tickets(ctx: &CommunityCtx<'_>, admin: bool) -> Result<Vec<Value>, DomainError> {
    let users: HashMap<String, Value> = ctx
        .all_users()?
        .into_iter()
        .map(|u| (u.id.clone(), json!({ "id": u.id, "name": u.name })))
        .collect();
    let filter_col = if admin { "advisorId" } else { "memberId" };
    let sql = format!(
        "SELECT id, memberId, advisorId, share, createdAt, roomId, status, version,
                CASE WHEN ?1=1 THEN draft END AS draft,
                CASE WHEN ?1=1 THEN (SELECT text FROM community_replies r WHERE r.requestId=t.id AND r.sentAt IS NULL) END AS pendingReply
         FROM community_requests t
         WHERE roomId IS NOT NULL AND {filter_col}=?2 ORDER BY createdAt DESC"
    );
    let mut stmt = ctx.db.prepare_cached(&sql)?;
    let mut rows = stmt.query(params![i64::from(admin), ctx.user.id])?;
    let mut tickets = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let member_id: String = row.get(1)?;
        let advisor_id: String = row.get(2)?;
        let share_raw: String = row.get(3)?;
        let created_at: i64 = row.get(4)?;
        let room_id: String = row.get(5)?;
        let status: String = row.get(6)?;
        let version: i64 = row.get(7)?;
        let draft: Option<String> = row.get(8)?;
        let pending_reply: Option<String> = row.get(9)?;

        let share: Value = serde_json::from_str(&share_raw).unwrap_or_else(|_| json!({}));
        let member = users
            .get(&member_id)
            .cloned()
            .unwrap_or_else(|| json!({ "id": member_id, "name": "已停用的会员" }));
        let advisor = users
            .get(&advisor_id)
            .cloned()
            .unwrap_or_else(|| json!({ "id": advisor_id, "name": "已停用的顾问" }));
        let mut item = json!({
            "summary": share["summary"],
            "quotes": share["quotes"],
            "attachments": share["attachments"],
            "id": id,
            "createdAt": created_at,
            "roomId": room_id,
            "member": member,
            "advisor": advisor,
            "status": status,
            "version": version,
        });
        if let Some(d) = draft.filter(|s| !s.is_empty()) {
            item["draft"] = json!(d);
        }
        if let Some(p) = pending_reply.filter(|s| !s.is_empty()) {
            item["pendingReply"] = json!(p);
        }
        tickets.push(item);
    }
    Ok(tickets)
}

fn valid_handoff_id(s: &str) -> bool {
    (16..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

struct HandoffInput {
    id: String,
    advisor_id: String,
    summary: String,
    quotes: Vec<String>,
    attachments: Vec<Value>,
}

fn parse_handoff(bytes: &[u8]) -> Result<HandoffInput, DomainError> {
    let obj = parse_json_object(bytes)?;
    check_keys(
        &obj,
        &[
            "id",
            "advisorId",
            "confirmed",
            "summary",
            "quotes",
            "attachments",
        ],
    )?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| valid_handoff_id(s))
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?
        .to_owned();
    let advisor_id = obj
        .get("advisorId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?
        .to_owned();
    if obj.get("confirmed").and_then(Value::as_bool) != Some(true) {
        return Err(DomainError::bad_request(BAD_INPUT));
    }
    let summary = req_str(&obj, "summary", 1, 1200)?;
    let raw_quotes = obj
        .get("quotes")
        .and_then(Value::as_array)
        .filter(|a| a.len() <= 8)
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
    let mut quotes = Vec::with_capacity(raw_quotes.len());
    for q in raw_quotes {
        let s = q
            .as_str()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 2000)
            .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
        quotes.push(s.to_owned());
    }
    let raw_att = obj
        .get("attachments")
        .and_then(Value::as_array)
        .filter(|a| a.len() <= 5)
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
    let mut attachments = Vec::with_capacity(raw_att.len());
    for a in raw_att {
        let a_obj = a
            .as_object()
            .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
        let aid = a_obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
        let name = a_obj
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
        let mime = a_obj
            .get("mime")
            .and_then(Value::as_str)
            .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
        let size = req_nonneg_int(a_obj, "size")?;
        attachments.push(json!({ "id": aid, "name": name, "mime": mime, "size": size }));
    }
    Ok(HandoffInput {
        id,
        advisor_id,
        summary,
        quotes,
        attachments,
    })
}

fn open_ticket(
    ctx: &CommunityCtx<'_>,
    id: &str,
    version: i64,
) -> Result<(String, String), DomainError> {
    let row = ctx
        .db
        .prepare_cached(
            "SELECT memberId, roomId, status, version FROM community_requests
             WHERE id=?1 AND advisorId=?2 AND roomId IS NOT NULL",
        )?
        .query_row([id, &ctx.user.id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })
        .optional()?
        .ok_or_else(|| DomainError::not_found("服务请求不可用。"))?;
    if row.3 != version || row.2 == "已办结" {
        return Err(DomainError::conflict("请求进度已变化，请重新查看。"));
    }
    let users = ctx.all_users()?;
    if !users.iter().any(|u| u.id == row.0) {
        return Err(DomainError::conflict("会员已停用。"));
    }
    Ok((row.0, row.1))
}

// --- HTTP Handlers ---

pub(super) async fn submit_request_handler(account: Account, body: Bytes) -> JsonResult {
    let input = parse_handoff(&body)?;
    run_community_write(account, false, move |ctx| {
        let share = serde_json::to_string(&json!({
            "summary": input.summary,
            "quotes": input.quotes,
            "attachments": input.attachments,
        }))
        .map_err(|_| DomainError::from(INTERNAL_ERROR))?;

        let prior = ctx
            .db
            .prepare_cached(
                "SELECT memberId, advisorId, share, roomId FROM community_requests WHERE id=?1",
            )?
            .query_row([&input.id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })
            .optional()?;
        if let Some((p_member, p_advisor, p_share, p_room)) = &prior {
            if p_member != &ctx.user.id || p_advisor != &input.advisor_id || p_share != &share {
                return Err(DomainError::conflict("转交内容已变化，请重新预览。"));
            }
            if let Some(rid) = p_room {
                return Ok(json!({ "id": input.id, "roomId": rid }));
            }
        }

        let users = ctx.all_users()?;
        let self_row = AccountRow {
            id: ctx.user.id.clone(),
            name: ctx.user.name.clone(),
            role: ctx.user.role.clone(),
        };
        let member = member_for(ctx.db, &self_row, &users)?;
        if member["advisor"]["id"].as_str() != Some(input.advisor_id.as_str()) {
            return Err(DomainError::conflict("专属顾问已变更，请重新确认收件人。"));
        }

        // Verify ownership & exact metadata of every attached file (never trusting client claims).
        let mut verified_attachments = Vec::with_capacity(input.attachments.len());
        for att in &input.attachments {
            let aid = att["id"].as_str().unwrap_or("");
            let row = ctx
                .db
                .prepare_cached(
                    "SELECT name, mime, size FROM files_attachments
                     WHERE id=?1 AND owner_id=?2 AND state='ready'",
                )?
                .query_row([aid, &ctx.user.id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                })
                .optional()?
                .ok_or_else(|| {
                    DomainError::forbidden("附件不存在、已过期或无权读取，请重新选择附件。")
                })?;
            if row.0 != att["name"].as_str().unwrap_or("")
                || row.1 != att["mime"].as_str().unwrap_or("")
                || row.2 != att["size"].as_i64().unwrap_or(-1)
            {
                return Err(DomainError::conflict("附件已变更，请重新选择。"));
            }
            verified_attachments.push(crate::social::groups::Attachment {
                id: aid.to_owned(),
                name: row.0,
                mime: row.1,
                size: row.2,
            });
        }

        let mut parts = vec!["服务请求".to_owned(), input.summary.clone()];
        for q in &input.quotes {
            parts.push(format!("引用：{q}"));
        }
        let text = parts.join("\n\n");
        if text.encode_utf16().count() > 4000 {
            return Err(DomainError::bad_request(
                "转交内容较长，请精简摘要或减少引用。",
            ));
        }

        if prior.is_none() {
            ctx.db
                .prepare_cached(
                    "INSERT INTO community_requests (id, memberId, advisorId, share, createdAt)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                )?
                .execute(params![
                    input.id,
                    ctx.user.id,
                    input.advisor_id,
                    share,
                    now_ms()
                ])?;
        }
        let (room_id, _) = send_direct_message(
            ctx.db,
            ctx.user,
            ctx.session_id,
            ctx.community,
            &input.advisor_id,
            &format!("community-{}", input.id),
            &text,
            verified_attachments,
        )?;
        ctx.db
            .prepare_cached("UPDATE community_requests SET roomId=?1 WHERE id=?2")?
            .execute([&room_id, &input.id])?;
        ctx.notify(&input.advisor_id, "community", &input.id)?;
        ctx.notify(&ctx.user.id, "community", &input.id)?;
        Ok(json!({ "id": input.id, "roomId": room_id }))
    })
    .await
    .map(Json)
}

pub(super) async fn update_status_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(&obj, &["status", "version"])?;
    let status = match obj.get("status").and_then(Value::as_str) {
        Some(s @ ("跟进中" | "已办结")) => s.to_owned(),
        _ => return Err(DomainError::bad_request(BAD_INPUT)),
    };
    let version = req_nonneg_int(&obj, "version")?;
    run_community_write(account, true, move |ctx| {
        let (member_id, _) = open_ticket(ctx, &id, version)?;
        if ctx
            .db
            .prepare_cached("SELECT 1 FROM community_replies WHERE requestId=?1 AND version=?2")?
            .exists(params![id, version])?
        {
            return Err(DomainError::conflict("回复正在发送，请先核对会话。"));
        }
        ctx.db
            .prepare_cached(
                "UPDATE community_requests SET status=?1, version=version+1,
                 draft=CASE WHEN ?1='已办结' THEN NULL ELSE draft END
                 WHERE id=?2",
            )?
            .execute([&status, &id])?;
        ctx.notify(&member_id, "community", &id)?;
        ctx.notify(&ctx.user.id, "community", &id)?;
        Ok(json!({ "ok": true }))
    })
    .await
    .map(Json)
}

pub(super) async fn send_reply_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(&obj, &["text", "version", "confirmed"])?;
    let text = req_str(&obj, "text", 1, 2000)?;
    let version = req_nonneg_int(&obj, "version")?;
    if obj.get("confirmed").and_then(Value::as_bool) != Some(true) {
        return Err(DomainError::bad_request(BAD_INPUT));
    }
    run_community_write(account, true, move |ctx| {
        let prior = ctx
            .db
            .prepare_cached(
                "SELECT r.text, r.sentAt, t.roomId FROM community_replies r
                 JOIN community_requests t ON t.id=r.requestId
                 WHERE r.requestId=?1 AND r.version=?2 AND t.advisorId=?3",
            )?
            .query_row(params![id, version, ctx.user.id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .optional()?;
        if let Some((p_text, p_sent, p_room)) = &prior {
            if p_text != &text {
                return Err(DomainError::conflict("该版本已确认其他回复，请核对会话。"));
            }
            if p_sent.is_some() {
                return Ok(json!({ "roomId": p_room }));
            }
        }
        let (member_id, room_id) = open_ticket(ctx, &id, version)?;
        if prior.is_none() {
            ctx.db
                .prepare_cached(
                    "INSERT INTO community_replies (requestId,version,text,confirmedAt)
                     VALUES (?1,?2,?3,?4)",
                )?
                .execute(params![id, version, text, now_ms()])?;
        }
        let _ = send_direct_message(
            ctx.db,
            ctx.user,
            ctx.session_id,
            ctx.community,
            &member_id,
            &format!("community-reply-{id}-{version}"),
            &text,
            Vec::new(),
        )?;
        let changed = ctx
            .db
            .prepare_cached(
                "UPDATE community_requests SET status='跟进中', draft=NULL, version=version+1
                 WHERE id=?1 AND version=?2",
            )?
            .execute(params![id, version])?;
        require_change(changed)?;
        ctx.db
            .prepare_cached(
                "UPDATE community_replies SET sentAt=?1 WHERE requestId=?2 AND version=?3",
            )?
            .execute(params![now_ms(), id, version])?;
        ctx.notify(&member_id, "community", &id)?;
        ctx.notify(&ctx.user.id, "community", &id)?;
        Ok(json!({ "roomId": room_id }))
    })
    .await
    .map(Json)
}
