use rusqlite::{OptionalExtension, Row, params};
use serde_json::Value;

use super::{
    ApiError, Chat, NOT_VISIBLE, Room,
    input::{Page, whitespace},
};
use crate::receipt;

// Keep m.* so the same projection works before and after adding localApp. Only
// resolve a quoted source (including its execution metadata) in this interval.
const SELECT: &str = "SELECT m.*, source.id AS visibleReply, target.deviceId, target.allowHandoff,
    (SELECT json_group_array(json_object('name',s.name,'status',s.status) ORDER BY s.rowid)
       FROM chat_tool_steps s WHERE s.runId=m.runId) AS toolSteps
    FROM chat_messages m
    LEFT JOIN chat_messages source ON source.id=m.replyTo AND source.conversationId=m.conversationId
       AND source.seq>=?2 AND source.seq<m.seq
    LEFT JOIN chat_execution target ON target.sourceId=CASE WHEN m.runId IS NULL THEN m.id ELSE source.id END
    WHERE m.conversationId=?1 AND m.seq>=?2";

// packages/contracts/reply.ts strips echoed transport headers only from model replies.
fn reply_body(raw: &str) -> &str {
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

fn message(row: &Row<'_>) -> rusqlite::Result<Value> {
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

impl Chat<'_> {
    pub(super) fn message(&self, room: &Room, id: &str) -> Result<Value, ApiError> {
        self.db
            .prepare_cached(&format!("{SELECT} AND m.id=?3"))?
            .query_row(params![room.id, room.start, id], message)
            .optional()?
            .ok_or(NOT_VISIBLE)
    }

    pub(super) fn history(&self, room: &Room, page: Page) -> Result<Value, ApiError> {
        let direction = if page.after.is_some() { "ASC" } else { "DESC" };
        let mut statement = self.db.prepare_cached(&format!(
            "{SELECT} AND m.seq>?3 AND m.seq<?4 AND instr(m.text,?5)>0 ORDER BY m.seq {direction}"
        ))?;
        let mut rows = statement.query(params![
            room.id,
            room.start,
            page.after.unwrap_or(0),
            page.before.unwrap_or(room.last + 1),
            page.query
        ])?;
        let mut messages = vec![];
        while let Some(row) = rows.next()? {
            let value = message(row)?;
            // Filtering after decode prevents a search hit on a hidden transport header.
            if !page.query.is_empty()
                && !value["text"]
                    .as_str()
                    .unwrap_or_default()
                    .contains(&page.query)
            {
                continue;
            }
            messages.push(value);
            if messages.len() as i64 == page.limit {
                break;
            }
        }
        if page.after.is_none() {
            messages.reverse();
        }
        Ok(Value::Array(messages))
    }

    pub(super) fn preview(&self, room: &Room, topic_hint: bool) -> rusqlite::Result<String> {
        let end = if topic_hint { 1 } else { room.last };
        let latest = self
            .db
            .prepare_cached(
                "SELECT text,runId,json_extract(attachments,'$[0].name') FROM chat_messages
             WHERE conversationId=? AND seq>=? AND seq<=? ORDER BY seq DESC LIMIT 1",
            )?
            .query_row(params![room.id, room.start, end], |row| {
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
}
