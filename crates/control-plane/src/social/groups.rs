use std::collections::HashSet;

use axum::{
    Json,
    body::Bytes,
    extract::{Path, RawQuery},
    http::StatusCode,
    response::Response,
};
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{
    Access, Account, DomainError, FORBIDDEN, JsonResult, NOT_VISIBLE, Room, RunWakeup, SocialDb,
    now_ms,
};
use crate::{INTERNAL_ERROR, receipt};

const MAX_SAFE: i64 = 9_007_199_254_740_991;
const DEVICE_ONLINE_WINDOW_MS: i64 = 36_000;
const INVALID_PARAMS: &str = "请提交有效的请求参数";

pub(crate) fn fingerprint(body: &impl Serialize) -> Result<String, DomainError> {
    let bytes = serde_json::to_vec(body).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

pub(crate) fn whitespace(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

pub(crate) fn valid_id(value: &str) -> bool {
    !value.trim_matches(whitespace).is_empty()
        && !value.contains('\0')
        && value.encode_utf16().count() <= 256
}

pub(crate) fn parse_body(bytes: &[u8]) -> Result<Value, DomainError> {
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    let value: Value =
        serde_json::from_slice(bytes).map_err(|_| DomainError::bad_request("请提交有效的 JSON"))?;
    if !value.is_object() {
        return Err(DomainError::bad_request(INVALID_PARAMS));
    }
    Ok(value)
}

pub(crate) fn optional_id(
    value: Option<&Value>,
    field: &str,
) -> Result<Option<String>, DomainError> {
    value
        .map(|v| {
            v.as_str()
                .filter(|s| valid_id(s))
                .map(str::to_owned)
                .ok_or_else(|| DomainError::bad_request(format!("请求参数有误，请检查 {field}")))
        })
        .transpose()
}

pub(crate) fn parse_member_ids(value: &Value, field: &str) -> Result<Vec<String>, DomainError> {
    let err = || DomainError::bad_request(format!("请求参数有误，请检查 {field}"));
    let Some(array) = value.as_array().filter(|items| items.len() <= 256) else {
        return Err(err());
    };
    let mut result = Vec::with_capacity(array.len());
    let mut seen = HashSet::new();
    for item in array {
        let Some(s) = item.as_str().filter(|s| valid_id(s)) else {
            return Err(err());
        };
        if seen.insert(s) {
            result.push(s.to_owned());
        }
    }
    Ok(result)
}

pub(crate) fn integer(value: f64) -> Option<i64> {
    (value.fract() == 0.0 && value >= 0.0 && value <= MAX_SAFE as f64).then_some(value as i64)
}

pub(crate) fn positive_integer(value: f64) -> Option<i64> {
    integer(value).filter(|&n| n >= 1)
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Attachment {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: i64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Execution {
    pub device_id: String,
    pub allow_handoff: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct DeviceGrant {
    pub device_id: String,
    pub origin: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegate_id: Option<String>,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_message: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DraftInput {
    pub text: String,
    pub client_message_id: String,
    pub mentions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voice_call: Option<bool>,
    pub attachments: Vec<Attachment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution: Option<Execution>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_app: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollaborationInput {
    pub client_request_id: String,
    pub agent_ids: [String; 2],
    pub text: String,
}

pub(crate) struct PageQuery {
    pub before: Option<i64>,
    pub after: Option<i64>,
    pub limit: i64,
    pub query: String,
}

fn parse_create(bytes: &[u8]) -> Result<CreateInput, DomainError> {
    let value = parse_body(bytes)?;
    let client_request_id = optional_id(value.get("clientRequestId"), "clientRequestId")?;
    let member_ids = value
        .get("memberIds")
        .map(|v| parse_member_ids(v, "memberIds"))
        .transpose()?;
    let delegate_id = optional_id(value.get("delegateId"), "delegateId")?;
    let kind = match value.get("kind").and_then(Value::as_str) {
        Some(k @ ("main" | "topic" | "direct" | "group" | "ops")) => k.to_owned(),
        _ => return Err(DomainError::bad_request("请求参数有误，请检查 kind")),
    };
    let peer_id = optional_id(value.get("peerId"), "peerId")?;
    let title = value
        .get("title")
        .map(|v| {
            v.as_str()
                .map(|s| s.trim_matches(whitespace))
                .filter(|s| s.encode_utf16().count() <= 200)
                .map(str::to_owned)
                .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 title"))
        })
        .transpose()?;
    let first_message = value
        .get("firstMessage")
        .map(|v| {
            v.as_str()
                .filter(|s| s.encode_utf16().count() <= 100_000)
                .map(str::to_owned)
                .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 firstMessage"))
        })
        .transpose()?;
    Ok(CreateInput {
        client_request_id,
        member_ids,
        delegate_id,
        kind,
        peer_id,
        title,
        first_message,
    })
}

fn parse_draft(bytes: &[u8], local: bool) -> Result<DraftInput, DomainError> {
    let mut value = parse_body(bytes)?;
    let text = value
        .get("text")
        .and_then(Value::as_str)
        .filter(|s| s.encode_utf16().count() <= 100_000)
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 text"))?
        .to_owned();
    let client_message_id = value
        .get("clientMessageId")
        .and_then(Value::as_str)
        .filter(|s| valid_id(s))
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 clientMessageId"))?
        .to_owned();
    let mentions = value
        .get("mentions")
        .map(|v| parse_member_ids(v, "mentions"))
        .transpose()?
        .unwrap_or_default();
    let reply_to = optional_id(value.get("replyTo"), "replyTo")?;
    let voice_call = value
        .get("voiceCall")
        .map(|v| {
            v.as_bool()
                .filter(|b| *b)
                .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 voiceCall"))
        })
        .transpose()?;
    let mut attachments = Vec::new();
    if let Some(items) = value.get_mut("attachments") {
        let err = || DomainError::bad_request("请求参数有误，请检查 attachments");
        let Some(items) = items.as_array_mut().filter(|v| v.len() <= 64) else {
            return Err(err());
        };
        for item in items {
            let Some(size) = item.get("size").and_then(Value::as_f64).and_then(integer) else {
                return Err(err());
            };
            item["size"] = size.into();
            let Ok(file) = serde_json::from_value::<Attachment>(item.take()) else {
                return Err(err());
            };
            if !valid_id(&file.id) {
                return Err(err());
            }
            attachments.push(file);
        }
    }
    let execution = value
        .get_mut("execution")
        .map(|v| {
            serde_json::from_value::<Execution>(v.take())
                .ok()
                .filter(|e| valid_id(&e.device_id))
                .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 execution"))
        })
        .transpose()?;
    if text.trim_matches(whitespace).is_empty() && attachments.is_empty() {
        return Err(DomainError::bad_request("请输入消息或添加附件"));
    }
    Ok(DraftInput {
        text,
        client_message_id,
        mentions,
        reply_to,
        voice_call,
        attachments,
        execution,
        local_app: local.then_some(true),
    })
}

fn parse_page(raw: &str) -> Result<PageQuery, DomainError> {
    let query = form_urlencoded::parse(raw.as_bytes());
    let first = |name: &str| query.clone().find(|(k, _)| k == name).map(|(_, v)| v);
    let number = |name: &str, min: i64, max: i64| -> Result<Option<i64>, DomainError> {
        first(name)
            .map(|v| {
                let v = v.trim_matches(whitespace);
                let parsed = if v.is_empty() {
                    Some(0)
                } else {
                    v.parse::<f64>().ok().and_then(integer)
                };
                parsed
                    .filter(|n| (min..=max).contains(n))
                    .ok_or_else(|| DomainError::bad_request(format!("请求参数有误，请检查 {name}")))
            })
            .transpose()
    };
    let before = number("before", 1, MAX_SAFE)?;
    let after = number("after", 0, MAX_SAFE)?;
    let limit = number("limit", 1, 500)?.unwrap_or(-1);
    let q = first("q").unwrap_or_default().into_owned();
    if q.encode_utf16().count() > 500 {
        return Err(DomainError::bad_request("请求参数有误，请检查 q"));
    }
    Ok(PageQuery {
        before,
        after,
        limit,
        query: q,
    })
}

fn parse_collaboration(bytes: &[u8]) -> Result<CollaborationInput, DomainError> {
    let value = parse_body(bytes)?;
    let obj = value
        .as_object()
        .ok_or_else(|| DomainError::bad_request(INVALID_PARAMS))?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "clientRequestId" | "agentIds" | "text") {
            return Err(DomainError::bad_request(INVALID_PARAMS));
        }
    }
    let client_request_id = obj
        .get("clientRequestId")
        .and_then(Value::as_str)
        .filter(|s| valid_id(s))
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 clientRequestId"))?
        .to_owned();
    let agents = obj
        .get("agentIds")
        .and_then(Value::as_array)
        .filter(|arr| arr.len() == 2)
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 agentIds"))?;
    let first = agents[0]
        .as_str()
        .filter(|s| valid_id(s))
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 agentIds"))?
        .to_owned();
    let second = agents[1]
        .as_str()
        .filter(|s| valid_id(s))
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 agentIds"))?
        .to_owned();
    let text = obj
        .get("text")
        .and_then(Value::as_str)
        .map(|s| s.trim_matches(whitespace))
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 100_000)
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 text"))?
        .to_owned();
    Ok(CollaborationInput {
        client_request_id,
        agent_ids: [first, second],
        text,
    })
}

fn parse_audience_version(value: &Value) -> Result<Option<i64>, DomainError> {
    value
        .get("audienceVersion")
        .map(|v| {
            v.as_f64()
                .and_then(positive_integer)
                .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 audienceVersion"))
        })
        .transpose()
}

const SELECT_MESSAGE: &str = "SELECT m.*, source.id AS visibleReply, target.deviceId, target.allowHandoff,
    (SELECT json_group_array(json_object('name',s.name,'status',s.status) ORDER BY s.rowid)
       FROM chat_tool_steps s WHERE s.runId=m.runId) AS toolSteps
    FROM chat_messages m
    LEFT JOIN chat_messages source ON source.id=m.replyTo AND source.conversationId=m.conversationId
       AND source.seq>=?2 AND source.seq<m.seq
    LEFT JOIN chat_execution target ON target.sourceId=CASE WHEN m.runId IS NULL THEN m.id ELSE source.id END
    WHERE m.conversationId=?1 AND m.seq>=?2";

pub(crate) fn reply_body(raw: &str) -> &str {
    let start = raw.trim_start_matches(whitespace);
    if !start.starts_with('{') {
        return raw;
    }
    let (header, body) = start.split_once('\n').unwrap_or((start, ""));
    if let Ok(header) = serde_json::from_str::<Value>(header)
        && header["id"].is_string()
        && header["sender"]["id"].is_string()
        && header["time"].is_string()
        && header["mentions"].is_array()
    {
        return body.trim_start_matches(whitespace);
    }
    raw
}

fn decode_message(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut value = receipt::message(row)?;
    if row.get::<_, Option<String>>("visibleReply")?.is_none()
        && let Some(fields) = value.as_object_mut()
    {
        fields.remove("replyTo");
    }
    if let Some(run) = row.get::<_, Option<String>>("runId")? {
        value["runId"] = Value::String(run);
        let raw = value["text"].as_str().unwrap_or_default();
        let body = reply_body(raw);
        if body.len() != raw.len() {
            value["text"] = Value::String(body.to_owned());
        }
        let steps: Value = row.get("toolSteps")?;
        if steps.as_array().is_some_and(|items| !items.is_empty()) {
            value["toolSteps"] = steps;
        }
    }
    Ok(value)
}

#[derive(Clone, Debug)]
struct RunRow {
    id: String,
    room_id: String,
    requester_id: String,
    agent_id: String,
    source_id: String,
    reply_id: String,
    audience_version: i64,
    status: String,
    history_ids: Option<String>,
}

fn read_run_row(row: &Row<'_>) -> rusqlite::Result<RunRow> {
    Ok(RunRow {
        id: row.get(0)?,
        room_id: row.get(1)?,
        requester_id: row.get(2)?,
        agent_id: row.get(3)?,
        source_id: row.get(4)?,
        reply_id: row.get(5)?,
        audience_version: row.get(6)?,
        status: row.get(7)?,
        history_ids: row.get(8)?,
    })
}

#[derive(Default)]
struct EnqueueOptions<'a> {
    retry_of: Option<&'a str>,
    parent_reply_id: Option<&'a str>,
    device: Option<&'a DeviceGrant>,
}

const SELECT_RUN: &str =
    "SELECT id,roomId,requesterId,agentId,sourceId,replyId,audienceVersion,status,historyIds
    FROM chat_runs";

impl SocialDb<'_> {
    pub(crate) fn command<T: Serialize>(
        &self,
        action: &str,
        request_id: Option<&str>,
        body: &T,
        apply: impl FnOnce() -> Result<String, DomainError>,
    ) -> Result<String, DomainError> {
        let Some(request_id) = request_id else {
            return apply();
        };
        let hash = fingerprint(body)?;
        let existing = self
            .db
            .prepare_cached(
                "SELECT fingerprint,resultId FROM chat_commands WHERE actorId=?1 AND action=?2 AND requestId=?3",
            )?
            .query_row([&self.user.id, action, request_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .optional()?;
        if let Some((prior, result_id)) = existing {
            if prior != hash {
                return Err(DomainError::conflict("请求 ID 已用于另一项操作"));
            }
            return Ok(result_id);
        }
        let result_id = apply()?;
        self.db
            .prepare_cached(
                "INSERT INTO chat_commands(actorId,action,requestId,fingerprint,resultId) VALUES (?1,?2,?3,?4,?5)",
            )?
            .execute([&self.user.id, action, request_id, &hash, &result_id])?;
        Ok(result_id)
    }

    pub(crate) fn message_view(
        &self,
        room_id: &str,
        message_id: &str,
        from: i64,
    ) -> Result<Value, DomainError> {
        self.db
            .prepare_cached(&format!("{SELECT_MESSAGE} AND m.id=?3"))?
            .query_row(params![room_id, from, message_id], decode_message)
            .optional()?
            .ok_or_else(|| DomainError::forbidden(NOT_VISIBLE))
    }

    pub(crate) fn list_messages(
        &self,
        access: &Access,
        page: &PageQuery,
    ) -> Result<Value, DomainError> {
        let direction = if page.after.is_some() { "ASC" } else { "DESC" };
        let after = page.after.unwrap_or(0);
        let before = page.before.unwrap_or(access.room.last_seq + 1);
        let mut stmt = self.db.prepare_cached(&format!(
            "{SELECT_MESSAGE} AND m.seq>?3 AND m.seq<?4 AND instr(m.text,?5)>0 ORDER BY m.seq {direction}"
        ))?;
        let mut rows = stmt.query(params![
            access.room.id,
            access.seat.start_seq,
            after,
            before,
            page.query
        ])?;
        let mut messages = Vec::new();
        while let Some(row) = rows.next()? {
            let value = decode_message(row)?;
            if !page.query.is_empty()
                && !value["text"]
                    .as_str()
                    .unwrap_or_default()
                    .contains(&page.query)
            {
                continue;
            }
            messages.push(value);
            if page.limit > 0 && messages.len() as i64 == page.limit {
                break;
            }
        }
        if page.after.is_none() {
            messages.reverse();
        }
        Ok(Value::Array(messages))
    }

    fn preview(
        &self,
        room: &Room,
        start_seq: i64,
        topic_hint: bool,
    ) -> Result<String, DomainError> {
        let end = if topic_hint { 1 } else { room.last_seq };
        let latest = self
            .db
            .prepare_cached(
                "SELECT text,runId,json_extract(attachments,'$[0].name') FROM chat_messages
                 WHERE conversationId=?1 AND seq>=?2 AND seq<=?3 ORDER BY seq DESC LIMIT 1",
            )?
            .query_row(params![room.id, start_seq, end], |row| {
                let text: String = row.get(0)?;
                let body = if row.get::<_, Option<String>>(1)?.is_some() {
                    reply_body(&text)
                } else {
                    &text
                };
                let file = row.get::<_, Option<String>>(2)?.unwrap_or_default();
                if topic_hint {
                    let trimmed = body
                        .split(whitespace)
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join(" ");
                    let hint = if trimmed.is_empty() { file } else { trimmed };
                    Ok(hint.chars().take(24).collect::<String>())
                } else {
                    let preview = if body.is_empty() { &file } else { body };
                    let mut units = 0;
                    Ok(preview
                        .chars()
                        .take_while(|c| {
                            units += c.len_utf16();
                            units <= 120
                        })
                        .collect())
                }
            })
            .optional()?
            .unwrap_or_default();
        if topic_hint && latest.is_empty() {
            return Ok("新话题".to_owned());
        }
        Ok(latest)
    }

    pub(crate) fn room_view(&self, room_id: &str) -> Result<Value, DomainError> {
        let access = self.access(room_id)?;
        let mut members = Vec::with_capacity(access.members.len());
        for seat in &access.members {
            members.push(self.participant(&seat.participant_id)?);
        }
        let unread: i64 = self
            .db
            .prepare_cached(
                "SELECT count(*) FROM chat_messages
                 WHERE conversationId=?1 AND seq>=?2 AND seq>?3 AND senderId<>?4",
            )?
            .query_row(
                params![
                    access.room.id,
                    access.seat.start_seq,
                    access.seat.read_seq,
                    self.user.id
                ],
                |row| row.get(0),
            )?;
        let preview = self.preview(&access.room, access.seat.start_seq, false)?;
        let title = match access.room.kind.as_str() {
            "main" | "direct" => members
                .iter()
                .find(|m| m["id"].as_str() != Some(self.user.id.as_str()))
                .and_then(|m| m["name"].as_str())
                .unwrap_or_default()
                .to_owned(),
            "topic" if access.room.title.is_empty() => {
                self.preview(&access.room, access.seat.start_seq, true)?
            }
            _ => access.room.title.clone(),
        };
        let mut view = json!({
            "id": access.room.id,
            "kind": access.room.kind,
            "title": title,
            "ownerId": access.room.owner_id,
            "updatedAt": access.room.updated_at,
            "members": members,
            "unread": unread,
            "preview": preview,
        });
        if access.room.kind == "group" {
            view["audienceVersion"] = access.room.audience_version.into();
        }
        Ok(view)
    }

    pub(crate) fn list_conversations(&self) -> Result<Value, DomainError> {
        self.ensure_main_room_id()?;
        let allow_ops = i64::from(self.user.role == "admin" && self.community);
        let mut stmt = self.db.prepare_cached(
            "SELECT r.id FROM chat_rooms r
             JOIN chat_members m ON m.roomId=r.id
             WHERE m.participantId=?1 AND m.kind='human' AND m.endSeq IS NULL AND r.closed=0
               AND (r.kind<>'ops' OR ?2=1)
             ORDER BY r.updatedAt DESC, r.rowid DESC",
        )?;
        let ids: Vec<String> = stmt
            .query_map(params![self.user.id, allow_ops], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let mut rooms = Vec::with_capacity(ids.len());
        for id in ids {
            if let Ok(view) = self.room_view(&id) {
                rooms.push(view);
            }
        }
        Ok(Value::Array(rooms))
    }

    pub(crate) fn inviter_participant(
        &self,
        delegate_id: Option<&str>,
    ) -> Result<Value, DomainError> {
        if let Some(delegate) = delegate_id {
            if delegate != format!("agent:{}", self.user.id) {
                return Err(DomainError::forbidden("只能委托自己的个人助手"));
            }
            return self.participant(delegate);
        }
        self.participant(&self.user.id)
    }

    pub(crate) fn ensure_main_room_id(&self) -> Result<String, DomainError> {
        self.create_room_id(&CreateInput {
            client_request_id: None,
            member_ids: None,
            delegate_id: None,
            kind: "main".to_owned(),
            peer_id: None,
            title: None,
            first_message: None,
        })
    }

    pub(crate) fn ensure_direct_room(&self, peer_id: &str) -> Result<String, DomainError> {
        self.create_room_id(&CreateInput {
            client_request_id: None,
            member_ids: None,
            delegate_id: None,
            kind: "direct".to_owned(),
            peer_id: Some(peer_id.to_owned()),
            title: None,
            first_message: None,
        })
    }

    pub(crate) fn create_room_id(&self, input: &CreateInput) -> Result<String, DomainError> {
        self.command("create", input.client_request_id.as_deref(), input, || {
            let owner = self.user.id.as_str();
            let actor = self.inviter_participant(input.delegate_id.as_deref())?;
            if input.kind != "group"
                && (input.member_ids.as_ref().is_some_and(|m| !m.is_empty())
                    || input.delegate_id.is_some()
                    || input.first_message.as_ref().is_some_and(|s| !s.is_empty()))
            {
                return Err(DomainError::bad_request("只有群聊可以指定邀请名单和首条消息"));
            }

            let mut key: Option<String> = None;
            let mut peer: Option<Value> = None;
            match input.kind.as_str() {
                "main" | "topic" => {
                    peer = Some(self.participant(&format!("agent:{owner}"))?);
                    if input.kind == "main" {
                        key = Some(format!("main:{owner}"));
                    }
                }
                "ops" => {
                    if self.user.role != "admin" || !self.community {
                        return Err(DomainError::forbidden("无权使用运营助手"));
                    }
                    peer = Some(self.participant("agent:ops")?);
                    key = Some(format!("ops:{owner}"));
                }
                "direct" => {
                    let peer_id = input
                        .peer_id
                        .as_deref()
                        .filter(|p| *p != owner)
                        .ok_or_else(|| DomainError::bad_request("请选择联系人"))?;
                    if peer_id == format!("agent:{owner}") {
                        return self.ensure_main_room_id();
                    }
                    let target = self.available(peer_id)?;
                    if target["kind"].as_str() != Some("human") && peer_id != "agent:events" {
                        return Err(DomainError::forbidden("无权私聊该助手"));
                    }
                    let mut pair = [owner, peer_id];
                    pair.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
                    key = Some(format!("direct:{}", json!(pair)));
                    peer = Some(target);
                }
                "group" => {}
                _ => return Err(DomainError::bad_request("请求参数有误，请检查 kind")),
            }

            if let Some(ref k) = key
                && let Some(existing) = self
                    .db
                    .prepare_cached("SELECT id FROM chat_rooms WHERE uniqueKey=?1")?
                    .query_row([k], |row| row.get::<_, String>(0))
                    .optional()?
            {
                return Ok(existing);
            }

            let room_id = Uuid::new_v4().to_string();
            let title = if input.kind == "ops" {
                "运营助手".to_owned()
            } else {
                input
                    .title
                    .as_deref()
                    .map(|s| s.trim_matches(whitespace))
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| match input.kind.as_str() {
                        "topic" => String::new(),
                        "group" => "新群聊".to_owned(),
                        _ => "新话题".to_owned(),
                    })
            };
            self.db
                .prepare_cached(
                    "INSERT INTO chat_rooms(id,kind,title,ownerId,uniqueKey,updatedAt) VALUES (?1,?2,?3,?4,?5,?6)",
                )?
                .execute(params![room_id, input.kind, title, owner, key, now_ms()])?;

            let owner_part = self.participant(owner)?;
            self.join(&room_id, &owner_part)?;
            if let Some(ref p) = peer {
                self.join(&room_id, p)?;
            }
            if input.kind == "group" {
                if actor["kind"].as_str() == Some("agent") {
                    self.join(&room_id, &actor)?;
                }
                if let Some(ref ids) = input.member_ids {
                    self.invite_members(&room_id, &actor, ids)?;
                }
                if let Some(ref first) = input.first_message
                    && !first.trim_matches(whitespace).is_empty()
                {
                    self.append_message(
                        &room_id,
                        &actor,
                        first,
                        &[],
                        &[],
                        None,
                        false,
                        false,
                        None,
                        None,
                        None,
                        None,
                    )?;
                }
            }
            self.notify_room(&room_id)?;
            Ok(room_id)
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn append_message(
        &self,
        room_id: &str,
        sender: &Value,
        text: &str,
        mentions: &[String],
        attachments: &[Attachment],
        reply_to: Option<&str>,
        voice_call: bool,
        local_app: bool,
        execution: Option<&Execution>,
        run_id: Option<&str>,
        client_id: Option<&str>,
        hash: Option<&str>,
    ) -> Result<Value, DomainError> {
        let now = now_ms();
        let seq: i64 = self
            .db
            .prepare_cached(
                "UPDATE chat_rooms SET lastSeq=lastSeq+1,updatedAt=?1 WHERE id=?2 RETURNING lastSeq",
            )?
            .query_row(params![now, room_id], |row| row.get(0))?;
        let id = Uuid::new_v4().to_string();
        let sender_id = sender["id"]
            .as_str()
            .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
        let status = if run_id.is_some() {
            "streaming"
        } else {
            "sent"
        };
        let sender_json =
            serde_json::to_string(sender).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        let mentions_json =
            serde_json::to_string(mentions).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        let attachments_json =
            serde_json::to_string(attachments).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        self.db
            .prepare_cached(
                "INSERT INTO chat_messages (id,conversationId,seq,senderId,sender,createdAt,text,status,
                  mentions,attachments,replyTo,runId,clientId,fingerprint,voiceCall,localApp)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
            )?
            .execute(params![
                id,
                room_id,
                seq,
                sender_id,
                sender_json,
                now,
                text,
                status,
                mentions_json,
                attachments_json,
                reply_to,
                run_id,
                client_id,
                hash,
                i64::from(voice_call),
                i64::from(local_app),
            ])?;
        if let Some(exec) = execution {
            self.db
                .prepare_cached(
                    "INSERT INTO chat_execution (sourceId,deviceId,allowHandoff) VALUES (?1,?2,?3)",
                )?
                .execute(params![id, exec.device_id, i64::from(exec.allow_handoff)])?;
        }
        for file in attachments {
            self.db
                .prepare_cached(
                    "INSERT OR IGNORE INTO attachment_access(attachment_id,user_id,room_id)
                     SELECT ?1,participantId,roomId FROM chat_members
                     WHERE roomId=?2 AND kind='human' AND endSeq IS NULL AND startSeq<=?3",
                )?
                .execute(params![file.id, room_id, seq])?;
        }
        self.notify_room(room_id)?;
        self.message_view(room_id, &id, 1)
    }

    pub(crate) fn revise_message(
        &self,
        room_id: &str,
        message_id: &str,
        status: &str,
        text: Option<&str>,
    ) -> Result<(), DomainError> {
        if status != "streaming" {
            self.db
                .prepare_cached(
                    "UPDATE chat_tool_steps SET status='failed' WHERE status='running'
                     AND runId=(SELECT runId FROM chat_messages WHERE id=?1 AND conversationId=?2)",
                )?
                .execute(params![message_id, room_id])?;
        }
        self.db
            .prepare_cached(
                "UPDATE chat_messages SET status=?1,text=coalesce(?2,text),version=version+1
                 WHERE id=?3 AND conversationId=?4 AND status='streaming'",
            )?
            .execute(params![status, text, message_id, room_id])?;
        self.db
            .prepare_cached("UPDATE chat_rooms SET updatedAt=?1 WHERE id=?2")?
            .execute(params![now_ms(), room_id])?;
        self.notify_room(room_id)?;
        Ok(())
    }

    fn verify_files(&self, files: &mut [Attachment]) -> Result<(), DomainError> {
        if files.len() > 6 {
            return Err(DomainError::bad_request("每条消息最多可附 6 个文件。"));
        }
        let unavailable =
            || DomainError::not_found("附件不存在、已过期或无权读取，请重新选择附件。");
        let mut seen = HashSet::new();
        for file in files {
            if file.id.encode_utf16().count() != 36 || !seen.insert(file.id.as_str()) {
                return Err(unavailable());
            }
            (file.name, file.mime, file.size) = self
                .db
                .prepare_cached(
                    "SELECT name,mime,size FROM files_attachments WHERE id=?1 AND owner_id=?2 AND state='ready'",
                )?
                .query_row([&file.id, &self.user.id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .optional()?
                .ok_or_else(unavailable)?;
            if file.size > 8 * 1024 * 1024 {
                return Err(DomainError::new(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "每个附件最大 8 MiB。",
                ));
            }
            self.db
                .prepare_cached(
                    "UPDATE files_attachments SET due_at=NULL WHERE id=?1 AND storage<>'sqlite' AND due_at IS NOT NULL",
                )?
                .execute([&file.id])?;
        }
        Ok(())
    }

    fn require_online_device(&self, device_id: &str) -> Result<DeviceGrant, DomainError> {
        let row = self
            .db
            .prepare_cached(
                "SELECT d.presence, d.lastSeen, d.localOnly, d.sessionId
                 FROM device_registrations d
                 JOIN auth_session s ON s.id=d.sessionId AND s.userId=d.userId
                 WHERE d.userId=?1 AND d.id=?2 AND julianday(s.expiresAt)>julianday('now')",
            )?
            .query_row(params![self.user.id, device_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .optional()?
            .ok_or_else(|| DomainError::forbidden("目标设备未登录或已失效，请重新选择设备"))?;
        let (presence, last_seen, local_only, device_session) = row;
        if presence == "disabled" {
            return Err(DomainError::conflict("目标设备已停用，请重新选择设备"));
        }
        let local = !self.session_id.is_empty() && device_session == self.session_id;
        if local_only != 0 && !local {
            return Err(DomainError::forbidden("该设备只执行本机发起的任务"));
        }
        let online = presence == "foreground" && last_seen + DEVICE_ONLINE_WINDOW_MS > now_ms();
        if !online {
            return Err(DomainError::conflict("目标设备已离线，请重新选择设备"));
        }
        Ok(DeviceGrant {
            device_id: device_id.to_owned(),
            origin: if local { "local" } else { "remote" },
        })
    }

    fn room_scope(room: &Room) -> &'static str {
        if room.kind == "ops" {
            "ops"
        } else if room.kind == "group" || room.kind == "direct" {
            "group"
        } else {
            "private"
        }
    }

    fn enqueue_run(
        &self,
        room: &Room,
        source_id: &str,
        requester_id: &str,
        agent: &Value,
        options: EnqueueOptions<'_>,
    ) -> Result<(String, String), DomainError> {
        let agent_id = agent["id"]
            .as_str()
            .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
        let run_id = Uuid::new_v4().to_string();
        if let Some(grant) = options.device {
            self.db
                .prepare_cached(
                    "INSERT INTO device_dispatch (runId,deviceId,state,origin) VALUES (?1,?2,'waiting',?3)",
                )?
                .execute(params![run_id, grant.device_id, grant.origin])?;
        }
        let busy = self
            .db
            .prepare_cached(
                "SELECT 1 FROM chat_runs WHERE roomId=?1 AND agentId=?2 AND status IN ('queued','running') LIMIT 1",
            )?
            .exists([&room.id, agent_id])?;
        let placeholder = if options.parent_reply_id.is_some() {
            "等待前一位助手完成…"
        } else if busy {
            "排队中…"
        } else {
            ""
        };
        let reply_to = options.parent_reply_id.unwrap_or(source_id);
        let reply = self.append_message(
            &room.id,
            agent,
            placeholder,
            &[],
            &[],
            Some(reply_to),
            false,
            false,
            None,
            Some(&run_id),
            None,
            None,
        )?;
        let reply_id = reply["id"]
            .as_str()
            .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?
            .to_owned();
        let policy_json = if Self::room_scope(room) == "private" {
            let policy = super::context::read_context_policy(self.db, &room.id)?;
            Some(serde_json::to_string(&policy).map_err(|_| DomainError::from(INTERNAL_ERROR))?)
        } else {
            None
        };
        self.db
            .prepare_cached(
                "INSERT INTO chat_runs(id,roomId,requesterId,agentId,sourceId,replyId,audienceVersion,status,retryOf,contextPolicy)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,'queued',?8,?9)",
            )?
            .execute(params![
                run_id,
                room.id,
                requester_id,
                agent_id,
                source_id,
                reply_id,
                room.audience_version,
                options.retry_of,
                policy_json,
            ])?;

        // Community ticket availability lookup (ADR 0024): enqueue into `community_device_jobs`
        // atomically inside the same transaction so `POST /api/community-device/claim` sees it
        // immediately with zero race condition.
        let mut waiting_community_device = false;
        if options.parent_reply_id.is_none()
            && self.community
            && agent_id == crate::devices::community::TICKET_AGENT_ID
            && room.kind == "group"
            && !self.instance_id.is_empty()
            && self.db.table_exists(None, "community_device_jobs")?
        {
            let (source_text, source_created_at): (String, i64) = self
                .db
                .prepare_cached("SELECT text, createdAt FROM chat_messages WHERE id=?1")?
                .query_row([source_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            let queue = crate::devices::community::CommunityQueue::default();
            if queue
                .start_job(
                    self.db,
                    self.instance_id,
                    &run_id,
                    &source_text,
                    source_created_at,
                )
                .map_err(DomainError::from)?
            {
                let still_queued: bool = self
                    .db
                    .prepare_cached("SELECT 1 FROM chat_runs WHERE id=?1 AND status='queued'")?
                    .exists([&run_id])?;
                if still_queued {
                    self.revise_message(&room.id, &reply_id, "streaming", Some("等待设备…"))?;
                }
                waiting_community_device = true;
            }
        }

        if options.parent_reply_id.is_none() && !waiting_community_device {
            self.push_wakeup(RunWakeup {
                run_id: run_id.clone(),
                room_id: room.id.clone(),
                agent_id: agent_id.to_owned(),
                requester_id: requester_id.to_owned(),
                source_id: source_id.to_owned(),
                reply_id: reply_id.clone(),
                audience_version: room.audience_version,
            });
        }
        Ok((run_id, reply_id))
    }

    pub(crate) fn send_internal(
        &self,
        room_id: &str,
        client_message_id: &str,
        text: &str,
        attachments: Vec<Attachment>,
    ) -> Result<Value, DomainError> {
        let draft = DraftInput {
            text: text.to_owned(),
            client_message_id: client_message_id.to_owned(),
            mentions: Vec::new(),
            reply_to: None,
            voice_call: None,
            attachments,
            execution: None,
            local_app: None,
        };
        self.send_message(room_id, draft)
    }

    pub(crate) fn send_message(
        &self,
        room_id: &str,
        mut draft: DraftInput,
    ) -> Result<Value, DomainError> {
        let access = self.access(room_id)?;
        let personal = matches!(access.room.kind.as_str(), "main" | "topic");
        if draft.voice_call.is_some() && !personal {
            return Err(DomainError::bad_request("请在私人助手对话中发起通话"));
        }
        if draft.local_app.is_some() {
            let private = personal
                && access.room.owner_id == self.user.id
                && access.members.len() == 2
                && access.members.iter().any(|m| {
                    m.kind == "agent" && m.participant_id == format!("agent:{}", self.user.id)
                });
            if !private {
                return Err(DomainError::forbidden("请在本人的主对话或话题中制作应用"));
            }
            if draft.execution.is_some()
                || draft.voice_call.is_some()
                || draft.reply_to.is_some()
                || !draft.mentions.is_empty()
                || !draft.attachments.is_empty()
            {
                return Err(DomainError::bad_request("本机应用指令仅支持文字"));
            }
        }
        let hash = fingerprint(&draft)?;
        let client_id = format!("send:{}", draft.client_message_id);
        if let Some((msg_id, seq, prior)) = self
            .db
            .prepare_cached(
                "SELECT id,seq,fingerprint FROM chat_messages
                 WHERE conversationId=?1 AND senderId=?2 AND clientId=?3",
            )?
            .query_row(params![room_id, self.user.id, client_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .optional()?
        {
            if seq < access.seat.start_seq {
                return Err(DomainError::forbidden(NOT_VISIBLE));
            }
            if prior.as_deref() != Some(hash.as_str()) {
                return Err(DomainError::conflict("消息 ID 已用于不同内容"));
            }
            return self.message_view(room_id, &msg_id, access.seat.start_seq);
        }

        let device = if let Some(ref exec) = draft.execution {
            if !personal || access.room.owner_id != self.user.id {
                return Err(DomainError::forbidden("只能在本人的主对话或话题中选择设备"));
            }
            Some(self.require_online_device(&exec.device_id)?)
        } else {
            None
        };

        // Structured @mentions MUST match active room members.
        for mentioned in &draft.mentions {
            if !access
                .members
                .iter()
                .any(|m| m.participant_id == *mentioned)
            {
                return Err(DomainError::forbidden("提及对象不在当前会话中"));
            }
        }
        let mut targets: HashSet<String> = draft.mentions.iter().cloned().collect();
        if let Some(ref reply_to) = draft.reply_to {
            let original = self.message_view(room_id, reply_to, access.shared_from)?;
            if original["sender"]["kind"].as_str() == Some("agent")
                && let Some(agent_id) = original["sender"]["id"].as_str()
            {
                targets.insert(agent_id.to_owned());
            }
        }

        if !draft.attachments.is_empty() {
            self.verify_files(&mut draft.attachments)?;
        }

        let sender = self.participant(&self.user.id)?;
        let source = self.append_message(
            room_id,
            &sender,
            &draft.text,
            &draft.mentions,
            &draft.attachments,
            draft.reply_to.as_deref(),
            draft.voice_call.unwrap_or(false),
            draft.local_app.unwrap_or(false),
            draft.execution.as_ref(),
            None,
            Some(&client_id),
            Some(&hash),
        )?;
        if draft.local_app.is_some() {
            return Ok(source);
        }
        let source_id = source["id"]
            .as_str()
            .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
        for member in &access.members {
            if member.kind != "agent" {
                continue;
            }
            if access.room.kind == "group" && !targets.contains(&member.participant_id) {
                continue;
            }
            let agent = self.available(&member.participant_id)?;
            self.enqueue_run(
                &access.room,
                source_id,
                &self.user.id,
                &agent,
                EnqueueOptions {
                    device: device.as_ref(),
                    ..Default::default()
                },
            )?;
        }
        Ok(source)
    }

    fn check_agent(&self, access: &Access, agent_id: &str) -> Result<(), DomainError> {
        if !access
            .members
            .iter()
            .any(|m| m.kind == "agent" && m.participant_id == agent_id)
        {
            return Err(DomainError::forbidden("请选择已加入本群的助手"));
        }
        if agent_id == "agent:ops" && access.room.kind != "ops" {
            return Err(DomainError::forbidden("运营助手仅限管理面板使用"));
        }
        if agent_id == "agent:events" && !self.community {
            return Err(DomainError::forbidden("活动助手已停用"));
        }
        if !matches!(agent_id, "agent:ops" | "agent:events") {
            let owner = agent_id
                .strip_prefix("agent:")
                .ok_or_else(|| DomainError::forbidden("请选择已加入本群的助手"))?;
            let _ = self.user_exists(owner)?;
        }
        Ok(())
    }

    fn collaboration_for(&self, run_id: &str) -> Result<Option<(String, String)>, DomainError> {
        self.db
            .prepare_cached(
                "SELECT rootId,summaryId FROM chat_collaborations WHERE rootId=?1 OR summaryId=?1",
            )?
            .query_row([run_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()
            .map_err(DomainError::from)
    }

    pub(crate) fn list_collaborations(&self, room_id: &str) -> Result<Value, DomainError> {
        let access = self.access(room_id)?;
        let mut stmt = self.db.prepare_cached(
            "SELECT c.rootId, m.text FROM chat_collaborations c
             JOIN chat_runs r ON r.id=c.summaryId
             JOIN chat_messages m ON m.id=r.sourceId
             WHERE r.roomId=?1 AND r.requesterId=?2 AND r.audienceVersion=?3 AND m.seq>=?4
               AND r.status IN ('queued','running')
             ORDER BY m.seq",
        )?;
        let rows: Vec<Value> = stmt
            .query_map(
                params![
                    access.room.id,
                    self.user.id,
                    access.room.audience_version,
                    access.shared_from
                ],
                |row| {
                    Ok(json!({
                        "rootId": row.get::<_, String>(0)?,
                        "text": row.get::<_, String>(1)?,
                    }))
                },
            )?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Value::Array(rows))
    }

    pub(crate) fn collaborate(
        &self,
        room_id: &str,
        task: &CollaborationInput,
    ) -> Result<Value, DomainError> {
        let access = self.access(room_id)?;
        if access.room.kind != "group" {
            return Err(DomainError::bad_request("只能在群聊中发起协作"));
        }
        let action = format!("collaborate:{room_id}");
        let source_id = self.command(&action, Some(&task.client_request_id), task, || {
            let [first, second] = &task.agent_ids;
            if first == second {
                return Err(DomainError::bad_request("请选择两位不同的助手"));
            }
            self.check_agent(&access, first)?;
            self.check_agent(&access, second)?;
            let sender = self.participant(&self.user.id)?;
            let mentions = vec![first.clone(), second.clone()];
            let source = self.append_message(
                room_id,
                &sender,
                &task.text,
                &mentions,
                &[],
                None,
                false,
                false,
                None,
                None,
                None,
                None,
            )?;
            let src_id = source["id"]
                .as_str()
                .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?
                .to_owned();
            let first_agent = self.participant(first)?;
            let second_agent = self.participant(second)?;
            let (root_id, root_reply_id) = self.enqueue_run(
                &access.room,
                &src_id,
                &self.user.id,
                &first_agent,
                EnqueueOptions::default(),
            )?;
            let (summary_id, _) = self.enqueue_run(
                &access.room,
                &src_id,
                &self.user.id,
                &second_agent,
                EnqueueOptions {
                    parent_reply_id: Some(&root_reply_id),
                    ..Default::default()
                },
            )?;
            self.db
                .prepare_cached("INSERT INTO chat_collaborations(rootId,summaryId) VALUES (?1,?2)")?
                .execute([&root_id, &summary_id])?;
            Ok(src_id)
        })?;
        self.message_view(room_id, &source_id, access.seat.start_seq)
    }

    fn stop_run_row(&self, work: &RunRow) -> Result<(), DomainError> {
        let ids: Vec<String> = match self.collaboration_for(&work.id)? {
            Some((root, summary)) => vec![root, summary],
            None => vec![work.id.clone()],
        };
        for id in ids {
            let stopped = self
                .db
                .prepare_cached(
                    "UPDATE chat_runs SET status='stopped' WHERE id=?1 AND status IN ('queued','running')
                     RETURNING id,roomId,requesterId,agentId,sourceId,replyId,audienceVersion,status,historyIds",
                )?
                .query_row([&id], read_run_row)
                .optional()?;
            if let Some(stopped) = stopped {
                self.db
                    .prepare_cached(
                        "UPDATE chat_group_proposals SET status='cancelled' WHERE id=?1 AND status='pending'",
                    )?
                    .execute([&id])?;
                let clear = stopped.history_ids.is_none();
                self.revise_message(
                    &stopped.room_id,
                    &stopped.reply_id,
                    "stopped",
                    if clear { Some("") } else { None },
                )?;
            }
        }
        Ok(())
    }

    fn run_permitted(&self, work: &RunRow, refreshing: bool) -> Result<bool, DomainError> {
        let Ok((_, role)) = self.user_exists(&work.requester_id) else {
            return Ok(false);
        };
        let Ok(access) = self.access_for(&work.room_id, &work.requester_id, &role) else {
            return Ok(false);
        };
        if !refreshing && access.room.audience_version != work.audience_version {
            return Ok(false);
        }
        let Ok(source) = self.message_view(&work.room_id, &work.source_id, access.shared_from)
        else {
            return Ok(false);
        };
        if source["sender"]["id"].as_str() != Some(work.requester_id.as_str())
            || source["sender"]["kind"].as_str() != Some("human")
        {
            return Ok(false);
        }
        if source.get("execution").is_some() && Self::room_scope(&access.room) != "private" {
            return Ok(false);
        }
        if Self::room_scope(&access.room) == "private"
            && (access.room.owner_id != work.requester_id
                || work.agent_id != format!("agent:{}", work.requester_id)
                || access.members.len() != 2)
        {
            return Ok(false);
        }
        let chain = self.collaboration_for(&work.id)?;
        if chain.is_some() && refreshing {
            return Ok(false);
        }
        if chain.is_some() {
            if let Some(mentions) = source["mentions"].as_array() {
                for m in mentions {
                    if let Some(id) = m.as_str()
                        && self.check_agent(&access, id).is_err()
                    {
                        return Ok(false);
                    }
                }
            }
        } else if self.check_agent(&access, &work.agent_id).is_err() {
            return Ok(false);
        }
        Ok(true)
    }

    pub(crate) fn audience_changed(&self, room_id: &str) -> Result<(), DomainError> {
        let new_version: i64 = self
            .db
            .prepare_cached(
                "UPDATE chat_rooms SET audienceVersion=audienceVersion+1,updatedAt=?1 WHERE id=?2 RETURNING audienceVersion",
            )?
            .query_row(params![now_ms(), room_id], |row| row.get(0))?;
        let mut stmt = self.db.prepare_cached(&format!(
            "{SELECT_RUN} WHERE roomId=?1 AND status IN ('queued','running')"
        ))?;
        let pending: Vec<RunRow> = stmt
            .query_map([room_id], read_run_row)?
            .collect::<rusqlite::Result<_>>()?;
        for work in pending {
            if work.status == "queued"
                && work.history_ids.is_none()
                && self.run_permitted(&work, true)?
            {
                self.db
                    .prepare_cached("UPDATE chat_runs SET audienceVersion=?1 WHERE id=?2")?
                    .execute(params![new_version, work.id])?;
            } else {
                self.stop_run_row(&work)?;
            }
        }
        self.notify_room(room_id)?;
        Ok(())
    }

    pub(crate) fn control_run(
        &self,
        run_id: &str,
        action: &str,
        client_request_id: Option<&str>,
    ) -> Result<Value, DomainError> {
        let work = self
            .db
            .prepare_cached(&format!("{SELECT_RUN} WHERE id=?1"))?
            .query_row([run_id], read_run_row)
            .optional()?
            .ok_or_else(|| DomainError::not_found("任务不存在"))?;
        if work.requester_id != self.user.id {
            return Err(DomainError::forbidden("只能管理本人发起的任务"));
        }
        let access = self.access(&work.room_id)?;
        let reply = self.message_view(&access.room.id, &work.reply_id, access.seat.start_seq)?;
        if action == "stop" {
            self.stop_run_row(&work)?;
            return self.message_view(&access.room.id, &work.reply_id, access.seat.start_seq);
        }
        if self.collaboration_for(run_id)?.is_some() {
            return Err(DomainError::conflict("请从「协作」重新确认任务和两位助手"));
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct RetryPayload<'a> {
            client_request_id: &'a str,
            id: &'a str,
        }
        let req_id = client_request_id.unwrap_or(run_id);
        let payload = RetryPayload {
            client_request_id: req_id,
            id: run_id,
        };
        let reply_id = self.command("retry", Some(req_id), &payload, || {
            if reply["status"].as_str() == Some("streaming") {
                return Err(DomainError::conflict("请先停止本次回复"));
            }
            let source = self.message_view(&access.room.id, &work.source_id, access.shared_from)?;
            let device = if let Some(exec) = source.get("execution") {
                let device_id = exec["deviceId"]
                    .as_str()
                    .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
                Some(self.require_online_device(device_id)?)
            } else {
                None
            };
            if !access
                .members
                .iter()
                .any(|m| m.participant_id == work.agent_id)
            {
                return Err(DomainError::forbidden("助手已退出会话"));
            }
            let agent = self.available(&work.agent_id)?;
            let (_, new_reply_id) = self.enqueue_run(
                &access.room,
                &work.source_id,
                &self.user.id,
                &agent,
                EnqueueOptions {
                    retry_of: Some(run_id),
                    device: device.as_ref(),
                    ..Default::default()
                },
            )?;
            Ok(new_reply_id)
        })?;
        self.message_view(&access.room.id, &reply_id, access.seat.start_seq)
    }

    pub(crate) fn remove_member_internal(
        &self,
        room_id: &str,
        participant_id: &str,
        member_request: Option<Option<i64>>,
    ) -> Result<Value, DomainError> {
        let own_assistant = participant_id == format!("agent:{}", self.user.id);
        let room = if own_assistant && member_request.is_none() {
            self.room(room_id)?
        } else {
            self.access(room_id)?.room
        };
        if room.kind != "group" {
            return Err(DomainError::bad_request("只能退出群聊"));
        }
        if !own_assistant && self.user.id != room.owner_id && participant_id != self.user.id {
            return Err(DomainError::forbidden("无权移除成员"));
        }
        if participant_id == room.owner_id {
            return Err(DomainError::conflict("群主请使用关闭群聊"));
        }
        if let Some(audience_version) = member_request {
            if let Some(expected) = audience_version {
                if expected != room.audience_version {
                    return Err(DomainError::conflict(
                        "群成员已变化，请刷新成员列表后重新确认",
                    ));
                }
            } else {
                let rejoined = self
                    .db
                    .prepare_cached(
                        "SELECT 1 FROM chat_members
                         WHERE roomId=?1 AND participantId IN (?2,?3) AND endSeq IS NOT NULL LIMIT 1",
                    )?
                    .exists([room_id, self.user.id.as_str(), participant_id])?;
                if rejoined {
                    return Err(DomainError::conflict(if own_assistant {
                        "成员已重新加入，请在新版客户端刷新成员列表后重试，或从邀请记录撤回助手"
                    } else {
                        "成员已重新加入，请在新版客户端刷新成员列表后重试"
                    }));
                }
            }
        }
        let changed = self
            .db
            .prepare_cached(
                "UPDATE chat_members SET endSeq=?1 WHERE roomId=?2 AND participantId=?3 AND endSeq IS NULL",
            )?
            .execute(params![room.last_seq, room_id, participant_id])?;
        if changed == 0 {
            return Err(DomainError::conflict("成员已不在群中"));
        }
        self.db
            .prepare_cached("DELETE FROM attachment_access WHERE room_id=?1 AND user_id=?2")?
            .execute([room_id, participant_id])?;
        self.cancel_pending_invitations_by(room_id, Some(participant_id))?;
        self.notify_removal(room_id, participant_id)?;
        self.audience_changed(room_id)?;
        Ok(json!({ "ok": true }))
    }

    pub(crate) fn close_group(&self, room_id: &str) -> Result<Value, DomainError> {
        let access = self.access(room_id)?;
        if access.room.kind != "group" || access.room.owner_id != self.user.id {
            return Err(DomainError::forbidden("仅群主可关闭群聊"));
        }
        self.db
            .prepare_cached("UPDATE chat_rooms SET closed=1 WHERE id=?1")?
            .execute([room_id])?;
        self.db
            .prepare_cached("UPDATE chat_members SET endSeq=?1 WHERE roomId=?2 AND endSeq IS NULL")?
            .execute(params![access.room.last_seq, room_id])?;
        self.db
            .prepare_cached("DELETE FROM attachment_access WHERE room_id=?1")?
            .execute([room_id])?;
        self.cancel_pending_invitations_by(room_id, None)?;
        for member in &access.members {
            self.notify_removal(room_id, &member.participant_id)?;
        }
        self.audience_changed(room_id)?;
        Ok(json!({ "ok": true }))
    }

    // --- Group proposals (packages/messaging/proposals.ts) ---

    fn authorize_private_proposal_room(&self, room_id: &str) -> Result<Room, DomainError> {
        let access = self.access(room_id)?;
        if access.room.owner_id != self.user.id
            || !matches!(access.room.kind.as_str(), "main" | "topic")
            || access.members.len() != 2
            || !access
                .members
                .iter()
                .any(|m| m.kind == "agent" && m.participant_id == format!("agent:{}", self.user.id))
        {
            return Err(DomainError::forbidden(
                "请在本人的私人助手对话中处理群聊事务",
            ));
        }
        Ok(access.room)
    }

    fn proposal_contacts(&self) -> Result<Vec<Value>, DomainError> {
        let mut stmt = self
            .db
            .prepare_cached("SELECT id,name FROM auth_user WHERE id<>?1 ORDER BY rowid")?;
        let mut people: Vec<Value> = stmt
            .query_map([&self.user.id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "name": row.get::<_, String>(1)?,
                    "kind": "human",
                }))
            })?
            .collect::<rusqlite::Result<_>>()?;
        if self.community {
            people.push(self.available("agent:events")?);
        }
        Ok(people)
    }

    pub(crate) fn read_proposal(
        &self,
        room_id: &str,
        proposal_id: Option<&str>,
    ) -> Result<Value, DomainError> {
        let room = self.authorize_private_proposal_room(room_id)?;
        let row = self
            .db
            .prepare_cached(
                "SELECT id,title,members,firstMessage,expiresAt,status,groupId
                 FROM chat_group_proposals
                 WHERE roomId=?1 AND ownerId=?2 AND (?3 IS NULL OR id=?3)
                 ORDER BY rowid DESC LIMIT 1",
            )?
            .query_row(params![room_id, self.user.id, proposal_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<String>>(6)?,
                ))
            })
            .optional()?;
        let Some((id, title, members_raw, first_message, expires_at, mut status, group_id)) = row
        else {
            return Ok(Value::Null);
        };
        if status == "pending" && expires_at <= now_ms() {
            self.db
                .prepare_cached("UPDATE chat_group_proposals SET status='expired' WHERE id=?1")?
                .execute([&id])?;
            status = "expired".to_owned();
            self.notify_room(room_id)?;
        }
        if proposal_id.is_none() && status != "pending" {
            let latest = self
                .db
                .prepare_cached("SELECT 1 FROM chat_messages WHERE runId=?1 AND seq=?2")?
                .exists(params![id, room.last_seq])?;
            if !latest {
                return Ok(Value::Null);
            }
        }
        let members: Value = serde_json::from_str(&members_raw).unwrap_or_else(|_| json!([]));
        let selected_ids: HashSet<String> = members
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| m["id"].as_str().map(str::to_owned))
            .collect();
        let source_text: Option<String> = self
            .db
            .prepare_cached(
                "SELECT m.text FROM chat_runs r JOIN chat_messages m ON m.id=r.sourceId
                 WHERE r.id=?1 AND r.roomId=?2",
            )?
            .query_row([&id, room_id], |row| row.get(0))
            .optional()?;
        let omitted: Vec<String> = if let Some(text) = source_text {
            self.proposal_contacts()?
                .into_iter()
                .filter_map(|person| {
                    let pid = person["id"].as_str()?;
                    let name = person["name"].as_str()?;
                    if name.chars().count() > 1
                        && text.contains(name)
                        && !selected_ids.contains(pid)
                    {
                        Some(name.to_owned())
                    } else {
                        None
                    }
                })
                .collect()
        } else {
            Vec::new()
        };
        let mut card = json!({
            "id": id,
            "title": title,
            "members": members,
            "firstMessage": first_message,
            "expiresAt": expires_at,
            "status": status,
            "groupId": group_id,
        });
        if !omitted.is_empty() {
            card["omitted"] = json!(omitted);
        }
        Ok(card)
    }

    pub(crate) fn decide_proposal(
        &self,
        room_id: &str,
        proposal_id: &str,
        action: &str,
    ) -> Result<Value, DomainError> {
        let mut card = self.read_proposal(room_id, Some(proposal_id))?;
        if card.is_null() {
            return Err(DomainError::not_found("建群卡片不存在"));
        }
        let target_status = if action == "confirm" {
            "confirmed"
        } else {
            "cancelled"
        };
        let current_status = card["status"].as_str().unwrap_or_default();
        if current_status == target_status || current_status == "expired" {
            return Ok(card);
        }
        if current_status != "pending" {
            return Err(DomainError::conflict("建群卡片已处理，请查看最新状态"));
        }
        let mut group_id = card["groupId"].as_str().map(str::to_owned);
        if action == "confirm" {
            let contacts = self.proposal_contacts()?;
            let members = card["members"]
                .as_array()
                .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
            let mut member_ids = Vec::with_capacity(members.len());
            for person in members {
                let pid = person["id"].as_str().unwrap_or_default();
                let pname = person["name"].as_str().unwrap_or_default();
                let current = contacts.iter().find(|c| c["id"].as_str() == Some(pid));
                if current.and_then(|c| c["name"].as_str()) != Some(pname) {
                    return Err(DomainError::conflict(
                        "邀请对象已变更，请重新核对名单并发起建群。",
                    ));
                }
                member_ids.push(pid.to_owned());
            }
            let created = self.create_room_id(&CreateInput {
                client_request_id: Some(format!("proposal:{proposal_id}")),
                member_ids: Some(member_ids),
                delegate_id: Some(format!("agent:{}", self.user.id)),
                kind: "group".to_owned(),
                peer_id: None,
                title: card["title"].as_str().map(str::to_owned),
                first_message: card["firstMessage"].as_str().map(str::to_owned),
            })?;
            group_id = Some(created);
        }
        self.db
            .prepare_cached("UPDATE chat_group_proposals SET status=?1,groupId=?2 WHERE id=?3")?
            .execute(params![target_status, group_id, proposal_id])?;
        self.notify_room(room_id)?;
        card["status"] = json!(target_status);
        card["groupId"] = json!(group_id);
        Ok(card)
    }
}

// --- HTTP Handlers ---

pub(super) async fn participants_handler(account: Account) -> JsonResult {
    account.run_read(|ctx| ctx.participants()).await.map(Json)
}

pub(super) async fn list_handler(account: Account) -> JsonResult {
    account
        .run_write(|ctx| ctx.list_conversations())
        .await
        .map(Json)
}

pub(super) async fn create_handler(account: Account, body: Bytes) -> JsonResult {
    let input = parse_create(&body)?;
    account
        .run_write(move |ctx| {
            let id = ctx.create_room_id(&input)?;
            ctx.room_view(&id)
        })
        .await
        .map(Json)
}

pub(super) async fn history_handler(
    account: Account,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
) -> JsonResult {
    let page = parse_page(query.as_deref().unwrap_or_default())?;
    account
        .run_read(move |ctx| {
            let access = ctx.access(&id)?;
            ctx.list_messages(&access, &page)
        })
        .await
        .map(Json)
}

pub(super) async fn send_handler(
    account: Account,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> JsonResult {
    let mut modes = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .filter(|(key, _)| key == "localApp");
    let mode = modes.next();
    if mode.as_ref().is_some_and(|(_, value)| value != "1") || modes.next().is_some() {
        return Err(DomainError::bad_request("本机应用指令无效"));
    }
    let draft = parse_draft(&body, mode.is_some())?;
    account
        .run_write(move |ctx| ctx.send_message(&id, draft))
        .await
        .map(Json)
}

pub(super) async fn receipt_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, DomainError> {
    let client_id = receipt::client_message_id(&body)?;
    let found = account
        .run_read(move |ctx| {
            let access = ctx.access(&id)?;
            if matches!(access.room.kind.as_str(), "main" | "topic")
                && access.room.owner_id != ctx.user.id
            {
                return Err(DomainError::forbidden(FORBIDDEN));
            }
            receipt::find(
                ctx.db,
                &access.room.id,
                &ctx.user.id,
                &client_id,
                access.seat.start_seq,
            )
            .map_err(DomainError::from)
        })
        .await?;
    Ok(receipt::response(found))
}

pub(super) async fn read_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let parsed = parse_body(&body)?;
    let seq = parsed
        .get("seq")
        .map(|v| {
            v.as_f64()
                .and_then(integer)
                .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 seq"))
        })
        .transpose()?;
    account
        .run_write(move |ctx| {
            let access = ctx.access(&id)?;
            let until = seq
                .unwrap_or(access.room.last_seq)
                .min(access.room.last_seq);
            let changed = ctx
                .db
                .prepare_cached(
                    "UPDATE chat_members SET readSeq=?1 WHERE roomId=?2 AND participantId=?3
                     AND kind='human' AND endSeq IS NULL AND readSeq<?1 AND startSeq<=?1",
                )?
                .execute(params![until, id, ctx.user.id])?;
            if changed > 0 {
                ctx.notify(&ctx.user.id, "read", &id)?;
            }
            Ok(json!({ "ok": true }))
        })
        .await
        .map(Json)
}

pub(super) async fn get_proposal_handler(account: Account, Path(id): Path<String>) -> JsonResult {
    account
        .run_write(move |ctx| ctx.read_proposal(&id, None))
        .await
        .map(Json)
}

pub(super) async fn decide_proposal_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let parsed = parse_body(&body)?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| DomainError::bad_request(INVALID_PARAMS))?;
    if obj.len() != 2 || !obj.contains_key("proposalId") || !obj.contains_key("action") {
        return Err(DomainError::bad_request(INVALID_PARAMS));
    }
    let proposal_id = obj
        .get("proposalId")
        .and_then(Value::as_str)
        .filter(|s| valid_id(s))
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 proposalId"))?
        .to_owned();
    let action = match obj.get("action").and_then(Value::as_str) {
        Some(a @ ("confirm" | "cancel")) => a.to_owned(),
        _ => return Err(DomainError::bad_request("请求参数有误，请检查 action")),
    };
    account
        .run_write(move |ctx| ctx.decide_proposal(&id, &proposal_id, &action))
        .await
        .map(Json)
}

pub(super) async fn list_collaborations_handler(
    account: Account,
    Path(id): Path<String>,
) -> JsonResult {
    account
        .run_read(move |ctx| ctx.list_collaborations(&id))
        .await
        .map(Json)
}

pub(super) async fn collaborate_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let task = parse_collaboration(&body)?;
    account
        .run_write(move |ctx| ctx.collaborate(&id, &task))
        .await
        .map(Json)
}

pub(super) async fn stop_run_handler(account: Account, Path(id): Path<String>) -> JsonResult {
    account
        .run_write(move |ctx| ctx.control_run(&id, "stop", None))
        .await
        .map(Json)
}

pub(super) async fn retry_run_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let parsed = parse_body(&body)?;
    let client_request_id = optional_id(parsed.get("clientRequestId"), "clientRequestId")?;
    account
        .run_write(move |ctx| ctx.control_run(&id, "retry", client_request_id.as_deref()))
        .await
        .map(Json)
}

pub(super) async fn leave_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let parsed = parse_body(&body)?;
    let audience_version = parse_audience_version(&parsed)?;
    account
        .run_write(move |ctx| {
            let me = ctx.user.id.clone();
            ctx.remove_member_internal(&id, &me, Some(audience_version))
        })
        .await
        .map(Json)
}

pub(super) async fn remove_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let parsed = parse_body(&body)?;
    let participant_id = parsed
        .get("participantId")
        .and_then(Value::as_str)
        .filter(|s| valid_id(s))
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 participantId"))?
        .to_owned();
    let audience_version = parse_audience_version(&parsed)?;
    account
        .run_write(move |ctx| {
            ctx.remove_member_internal(&id, &participant_id, Some(audience_version))
        })
        .await
        .map(Json)
}

pub(super) async fn close_handler(account: Account, Path(id): Path<String>) -> JsonResult {
    account
        .run_write(move |ctx| ctx.close_group(&id))
        .await
        .map(Json)
}
