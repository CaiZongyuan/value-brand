use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde_json::{Value, json};

use crate::{ApiError, Snapshot, User};

pub(super) fn client_message_id(body: &[u8]) -> Result<String, ApiError> {
    let input: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(body)
            .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "请提交有效的 JSON"))?
    };
    let invalid = ApiError(StatusCode::BAD_REQUEST, "请提交有效的请求参数");
    let Some(fields) = input.as_object() else {
        return Err(invalid);
    };
    // Zod counts UTF-16 code units. Whitespace is checked without trimming the lookup key.
    let id = fields
        .get("clientMessageId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let blank = id
        .chars()
        .all(|c| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'));
    if blank || id.contains('\0') || id.encode_utf16().count() > 256 {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "请求参数有误，请检查 clientMessageId",
        ));
    }
    if fields.len() != 1 {
        return Err(invalid);
    }
    Ok(format!("send:{id}"))
}

// Only human submissions have a send: client ID. Preserve their original sender and text.
pub(super) fn message(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut result = json!({
        "id": row.get::<_, String>("id")?,
        "conversationId": row.get::<_, String>("conversationId")?,
        "seq": row.get::<_, i64>("seq")?,
        "version": row.get::<_, i64>("version")?,
        "createdAt": row.get::<_, i64>("createdAt")?,
        "text": row.get::<_, String>("text")?,
        "status": row.get::<_, String>("status")?,
        "sender": row.get::<_, Value>("sender")?,
        "mentions": row.get::<_, Value>("mentions")?,
    });
    let attachments: Value = row.get("attachments")?;
    if attachments
        .as_array()
        .is_some_and(|items| !items.is_empty())
    {
        result["attachments"] = attachments;
    }
    if let Some(reply) = row
        .get::<_, Option<String>>("replyTo")?
        .filter(|id| !id.is_empty())
    {
        result["replyTo"] = Value::String(reply);
    }
    if row.get::<_, bool>("voiceCall")? {
        result["voiceCall"] = Value::Bool(true);
    }
    // Frozen databases created before inline apps have no localApp column.
    if let Ok(index) = row.as_ref().column_index("localApp")
        && row.get::<_, bool>(index)?
    {
        result["localApp"] = Value::Bool(true);
    }
    if let Some(device) = row
        .get::<_, Option<String>>("deviceId")?
        .filter(|id| !id.is_empty())
    {
        result["execution"] =
            json!({ "deviceId": device, "allowHandoff": row.get::<_, bool>("allowHandoff")? });
    }
    Ok(result)
}

pub(super) async fn lookup(
    user: User,
    State(state): State<Snapshot>,
    Path(room): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let client_id = client_message_id(&body)?;
    tokio::task::spawn_blocking(move || read_receipt(&state, &user, room, client_id))
        .await
        .map_err(|_| crate::INTERNAL_ERROR)?
}

fn read_receipt(
    state: &Snapshot,
    user: &User,
    room: String,
    client_id: String,
) -> Result<Response, ApiError> {
    let db = state.read_connection()?;
    let (kind, owner, start) = db
        .query_row(
            "SELECT r.kind, r.ownerId, m.startSeq FROM chat_rooms r
             LEFT JOIN chat_members m ON m.roomId=r.id AND m.participantId=?
                 AND m.kind='human' AND m.endSeq IS NULL
             WHERE r.id=? AND r.closed=0",
            params![user.id, room],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                ))
            },
        )
        .optional()?
        .ok_or(ApiError(StatusCode::NOT_FOUND, "会话不存在或已关闭"))?;
    let forbidden = ApiError(StatusCode::FORBIDDEN, "无权访问该会话");
    if (kind == "ops" && (owner != user.id || user.role != "admin" || !state.community))
        || (matches!(kind.as_str(), "main" | "topic") && owner != user.id)
    {
        return Err(forbidden);
    }
    let start = start.ok_or(forbidden)?;
    Ok(response(find(&db, &room, &user.id, &client_id, start)?))
}

pub(super) fn find(
    db: &Connection,
    room: &str,
    user: &str,
    client_id: &str,
    start: i64,
) -> Result<Value, ApiError> {
    Ok(db
        .query_row(
            "SELECT m.*, e.deviceId, e.allowHandoff
             FROM chat_messages m LEFT JOIN chat_execution e ON e.sourceId=m.id
             WHERE m.conversationId=? AND m.senderId=? AND m.clientId=? AND m.seq>=?",
            params![room, user, client_id, start],
            message,
        )
        .optional()?
        .unwrap_or(Value::Null))
}

pub(super) fn response(found: Value) -> Response {
    if found.is_null() {
        StatusCode::NO_CONTENT.into_response()
    } else {
        Json(found).into_response()
    }
}

#[test]
fn matches_javascript_string_length_and_trim_rules() {
    let parse = |id: &str| client_message_id(json!({"clientMessageId": id}).to_string().as_bytes());
    assert!(parse(&"🧳".repeat(128)).is_ok());
    assert!(parse(&"🧳".repeat(129)).is_err());
    assert!(parse(" \u{feff}").is_err());
    assert_eq!(parse(" \u{85}").unwrap(), "send: \u{85}");
}
