use std::collections::HashSet;

use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{ApiError, INTERNAL_ERROR};

const INVALID: ApiError = ApiError(StatusCode::BAD_REQUEST, "请提交有效的请求参数");
const MAX_SAFE: i64 = 9_007_199_254_740_991;

// Match the Zod input object's declaration order, omitted optional fields and
// defaults. The old writer hashes JSON.stringify(parsed) before verifying files.
pub(super) fn fingerprint(body: &impl Serialize) -> Result<String, ApiError> {
    let bytes = serde_json::to_vec(body).map_err(|_| INTERNAL_ERROR)?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

pub(super) fn whitespace(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

fn id(value: &str) -> bool {
    !value.trim_matches(whitespace).is_empty()
        && !value.contains('\0')
        && value.encode_utf16().count() <= 256
}

fn body(bytes: &[u8]) -> Result<Value, ApiError> {
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    let value: Value = serde_json::from_slice(bytes)
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "请提交有效的 JSON"))?;
    if !value.is_object() {
        return Err(INVALID);
    }
    Ok(value)
}

fn optional_id(value: Option<&Value>, error: &'static str) -> Result<Option<String>, ApiError> {
    value
        .map(|v| {
            v.as_str()
                .filter(|s| id(s))
                .map(str::to_owned)
                .ok_or(ApiError(StatusCode::BAD_REQUEST, error))
        })
        .transpose()
}

fn member_ids(value: &Value, error: &'static str) -> Result<Vec<String>, ApiError> {
    let invalid = ApiError(StatusCode::BAD_REQUEST, error);
    let Some(array) = value.as_array().filter(|items| items.len() <= 256) else {
        return Err(invalid);
    };
    let mut result = vec![];
    let mut seen = HashSet::new();
    for item in array {
        let Some(s) = item.as_str().filter(|s| id(s)) else {
            return Err(invalid);
        };
        if seen.insert(s) {
            result.push(s.to_owned());
        }
    }
    Ok(result)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Create {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    member_ids: Option<Vec<String>>,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    first_message: Option<String>,
}

pub(super) fn create(bytes: &[u8]) -> Result<Create, ApiError> {
    let value = body(bytes)?;
    let client_request_id = optional_id(
        value.get("clientRequestId"),
        "请求参数有误，请检查 clientRequestId",
    )?;
    let member_ids = value
        .get("memberIds")
        .map(|v| member_ids(v, "请求参数有误，请检查 memberIds"))
        .transpose()?;
    let kind = match value["kind"].as_str() {
        Some(kind @ ("direct" | "main" | "topic" | "ops" | "group")) => kind.to_owned(),
        _ => {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "请求参数有误，请检查 kind",
            ));
        }
    };
    let peer_id = optional_id(value.get("peerId"), "请求参数有误，请检查 peerId")?;
    let title = value
        .get("title")
        .map(|v| {
            v.as_str()
                .map(|s| s.trim_matches(whitespace))
                .filter(|s| s.encode_utf16().count() <= 200)
                .map(str::to_owned)
                .ok_or(ApiError(
                    StatusCode::BAD_REQUEST,
                    "请求参数有误，请检查 title",
                ))
        })
        .transpose()?;
    let first_message = value
        .get("firstMessage")
        .map(|v| {
            v.as_str()
                .filter(|s| s.encode_utf16().count() <= 100_000)
                .map(str::to_owned)
                .ok_or(ApiError(
                    StatusCode::BAD_REQUEST,
                    "请求参数有误，请检查 firstMessage",
                ))
        })
        .transpose()?;
    if kind == "group" {
        return Err(ApiError(StatusCode::NOT_IMPLEMENTED, "暂不支持新建群聊"));
    }
    if value.get("delegateId").is_some()
        || member_ids.as_ref().is_some_and(|v| !v.is_empty())
        || first_message.as_ref().is_some_and(|s| !s.is_empty())
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "只有群聊可以指定邀请名单和首条消息",
        ));
    }
    Ok(Create {
        client_request_id,
        member_ids,
        kind,
        peer_id,
        title,
        first_message,
    })
}

#[derive(Serialize, Deserialize)]
pub(super) struct Attachment {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Execution {
    device_id: String,
    allow_handoff: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Draft {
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

fn integer(value: f64) -> Option<i64> {
    (value.fract() == 0.0 && value >= 0.0 && value <= MAX_SAFE as f64).then_some(value as i64)
}

pub(super) fn draft(bytes: &[u8], local: bool) -> Result<Draft, ApiError> {
    let mut value = body(bytes)?;
    let text = value["text"]
        .as_str()
        .filter(|s| s.encode_utf16().count() <= 100_000)
        .ok_or(ApiError(
            StatusCode::BAD_REQUEST,
            "请求参数有误，请检查 text",
        ))?
        .to_owned();
    let client_message_id = value["clientMessageId"]
        .as_str()
        .filter(|s| id(s))
        .ok_or(ApiError(
            StatusCode::BAD_REQUEST,
            "请求参数有误，请检查 clientMessageId",
        ))?
        .to_owned();
    let mentions = value
        .get("mentions")
        .map(|v| member_ids(v, "请求参数有误，请检查 mentions"))
        .transpose()?
        .unwrap_or_default();
    let reply_to = optional_id(value.get("replyTo"), "请求参数有误，请检查 replyTo")?;
    let voice_call = value
        .get("voiceCall")
        .map(|v| {
            v.as_bool().filter(|b| *b).ok_or(ApiError(
                StatusCode::BAD_REQUEST,
                "请求参数有误，请检查 voiceCall",
            ))
        })
        .transpose()?;
    let mut attachments = Vec::new();
    if let Some(items) = value.get_mut("attachments") {
        let invalid = ApiError(StatusCode::BAD_REQUEST, "请求参数有误，请检查 attachments");
        let Some(items) = items.as_array_mut().filter(|v| v.len() <= 64) else {
            return Err(invalid);
        };
        for item in items {
            let Some(size) = item["size"].as_f64().and_then(integer) else {
                return Err(invalid);
            };
            item["size"] = size.into();
            let Ok(file) = serde_json::from_value::<Attachment>(item.take()) else {
                return Err(invalid);
            };
            if !id(&file.id) {
                return Err(invalid);
            }
            attachments.push(file);
        }
    }
    let execution = value
        .get_mut("execution")
        .map(|v| {
            serde_json::from_value::<Execution>(v.take())
                .ok()
                .filter(|e| id(&e.device_id))
                .ok_or(ApiError(
                    StatusCode::BAD_REQUEST,
                    "请求参数有误，请检查 execution",
                ))
        })
        .transpose()?;
    if text.trim_matches(whitespace).is_empty() && attachments.is_empty() {
        return Err(ApiError(StatusCode::BAD_REQUEST, "请输入消息或添加附件"));
    }
    Ok(Draft {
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

pub(super) fn read_seq(bytes: &[u8]) -> Result<Option<i64>, ApiError> {
    body(bytes)?
        .get("seq")
        .map(|v| {
            v.as_f64().and_then(integer).ok_or(ApiError(
                StatusCode::BAD_REQUEST,
                "请求参数有误，请检查 seq",
            ))
        })
        .transpose()
}

pub(super) struct Page {
    pub before: Option<i64>,
    pub after: Option<i64>,
    pub limit: i64,
    pub query: String,
}

pub(super) fn page(raw: &str) -> Result<Page, ApiError> {
    let query = form_urlencoded::parse(raw.as_bytes());
    let first = |name: &str| query.clone().find(|(key, _)| key == name).map(|(_, v)| v);
    let number = |name: &str, min, max, error| {
        first(name)
            .map(|v| {
                let v = v.trim_matches(whitespace);
                let number = if v.is_empty() {
                    Some(0)
                } else {
                    v.parse::<f64>().ok().and_then(integer)
                };
                number
                    .filter(|value| (min..=max).contains(value))
                    .ok_or(ApiError(StatusCode::BAD_REQUEST, error))
            })
            .transpose()
    };
    let before = number("before", 1, MAX_SAFE, "请求参数有误，请检查 before")?;
    let after = number("after", 0, MAX_SAFE, "请求参数有误，请检查 after")?;
    let limit = number("limit", 1, 500, "请求参数有误，请检查 limit")?.unwrap_or(-1);
    let query = first("q").unwrap_or_default().into_owned();
    if query.encode_utf16().count() > 500 {
        return Err(ApiError(StatusCode::BAD_REQUEST, "请求参数有误，请检查 q"));
    }
    Ok(Page {
        before,
        after,
        limit,
        query,
    })
}
