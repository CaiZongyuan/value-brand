//! Legacy checklist share links (`/api/light-apps/shares*`), 100% parity with
//! `packages/light-apps/shares.ts` and `tests/light-app-shares.jsonl`.
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, FromRequest, Path, Request},
    http::StatusCode,
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{LegacyCaller, bad_request, now_ms, sha256_hex, share_usage_bytes, valid_uuid};
use crate::{ApiError, INTERNAL_ERROR, Snapshot};

const LIFETIME_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const ACCOUNT_BYTES: i64 = 2 * 1024 * 1024;
const INSTANCE_BYTES: i64 = 128 * 1024 * 1024;
const MAX_SHARES: i64 = 100;
const MAX_BODY_BYTES: usize = 160 * 1024;
const LIST_TITLE_MAX: usize = 80;
const LIST_ITEM_MAX: usize = 240;
const LIST_COUNT_MAX: usize = 100;

const INVALID_SHARE: ApiError = ApiError(StatusCode::BAD_REQUEST, "清单分享参数有误");
const TOO_LARGE: ApiError = ApiError(StatusCode::PAYLOAD_TOO_LARGE, "分享请求过大");
const NOT_FOUND: ApiError = ApiError(StatusCode::NOT_FOUND, "分享不存在或已失效");
const FORBIDDEN: ApiError = ApiError(StatusCode::FORBIDDEN, "只有分享者可以撤销分享");

const RETIRE_PREFIX: &str = "UPDATE light_app_shares
    SET id = NULL, kind = NULL, title = NULL, expiresAt = NULL, items = NULL,
        fingerprint = NULL, bytes = octet_length(ownerId) + octet_length(requestId)";

pub(super) fn routes() -> Router<Snapshot> {
    Router::new()
        .route(
            "/api/light-apps/shares",
            get(list_shares)
                .post(create_share)
                .layer(DefaultBodyLimit::max(MAX_BODY_BYTES)),
        )
        .route(
            "/api/light-apps/shares/{id}",
            get(get_share).delete(delete_share),
        )
}

struct ShareBody(Bytes);

impl FromRequest<Snapshot> for ShareBody {
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &Snapshot) -> Result<Self, ApiError> {
        let bytes = Bytes::from_request(request, state).await.map_err(|error| {
            if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
                TOO_LARGE
            } else {
                INVALID_SHARE
            }
        })?;
        Ok(Self(bytes))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ShareItem {
    text: String,
    checked: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateShareInput {
    request_id: String,
    kind: String,
    title: String,
    items: Vec<ShareItem>,
}

fn valid_label(value: &str, max_utf16: usize) -> bool {
    !value.contains('\0')
        && value.encode_utf16().count() <= max_utf16
        && value
            .chars()
            .any(|c| c != '\u{feff}' && (!c.is_whitespace() || c == '\u{85}'))
}

fn parse_create_input(bytes: &[u8]) -> Result<CreateShareInput, ApiError> {
    let raw: Value = serde_json::from_slice(bytes).map_err(|_| INVALID_SHARE)?;
    let Some(obj) = raw.as_object() else {
        return Err(INVALID_SHARE);
    };
    // Bound items length before per-item deserialization, matching Zod `.max(100)`.
    let Some(items_arr) = obj.get("items").and_then(Value::as_array) else {
        return Err(INVALID_SHARE);
    };
    if items_arr.len() > LIST_COUNT_MAX || !items_arr.iter().all(Value::is_object) {
        return Err(INVALID_SHARE);
    }

    let mut input: CreateShareInput = serde_json::from_value(raw).map_err(|_| INVALID_SHARE)?;
    if !valid_uuid(&input.request_id) {
        return Err(INVALID_SHARE);
    }
    input.request_id = input.request_id.to_ascii_lowercase();
    if !matches!(input.kind.as_str(), "template" | "snapshot") {
        return Err(INVALID_SHARE);
    }
    if !valid_label(&input.title, LIST_TITLE_MAX) {
        return Err(INVALID_SHARE);
    }
    if input
        .items
        .iter()
        .any(|item| !valid_label(&item.text, LIST_ITEM_MAX))
    {
        return Err(INVALID_SHARE);
    }
    Ok(input)
}

fn has_expired(tx: &Connection, now: i64) -> rusqlite::Result<bool> {
    tx.prepare_cached("SELECT 1 FROM light_app_shares WHERE expiresAt <= ?1 LIMIT 1")?
        .exists([now])
}

fn reclaim_expired_in_tx(tx: &Connection, now: i64) -> rusqlite::Result<()> {
    if has_expired(tx, now)? {
        tx.prepare_cached(&format!(
            "{RETIRE_PREFIX} WHERE rowid IN (SELECT rowid FROM light_app_shares WHERE expiresAt <= ?1 ORDER BY expiresAt LIMIT 128)"
        ))?
        .execute([now])?;
    }
    Ok(())
}

async fn maybe_reclaim_expired(caller: &LegacyCaller, now: i64) -> Result<(), ApiError> {
    let snapshot = caller.snapshot.clone();
    let needs_reclaim = tokio::task::spawn_blocking(move || {
        let db = snapshot.read_connection()?;
        has_expired(&db, now).map_err(ApiError::from)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    if needs_reclaim {
        caller
            .write(move |tx, _| {
                reclaim_expired_in_tx(tx, now)?;
                Ok(())
            })
            .await?;
    }
    Ok(())
}

async fn create_share(
    caller: LegacyCaller,
    ShareBody(bytes): ShareBody,
) -> Result<Json<Value>, ApiError> {
    let input = parse_create_input(&bytes)?;
    let fingerprint = sha256_hex(
        serde_json::to_string(&input)
            .map_err(|_| INTERNAL_ERROR)?
            .as_bytes(),
    );

    let result = caller
        .write(move |tx, session| {
            let now = now_ms()?;
            reclaim_expired_in_tx(tx, now)?;
            let owner_id = &session.user_id;

            struct PriorShare {
                id: Option<String>,
                kind: Option<String>,
                title: Option<String>,
                expires_at: Option<i64>,
                fingerprint: Option<String>,
            }

            let prior: Option<PriorShare> = tx
                .prepare_cached(
                    "SELECT id, kind, title, expiresAt, fingerprint
                     FROM light_app_shares WHERE ownerId = ?1 AND requestId = ?2",
                )?
                .query_row(params![owner_id, input.request_id], |row| {
                    Ok(PriorShare {
                        id: row.get(0)?,
                        kind: row.get(1)?,
                        title: row.get(2)?,
                        expires_at: row.get(3)?,
                        fingerprint: row.get(4)?,
                    })
                })
                .optional()?;

            if let Some(PriorShare {
                id: prior_id,
                kind: prior_kind,
                title: prior_title,
                expires_at: prior_expires,
                fingerprint: prior_fp,
            }) = prior {
                let Some(id) = prior_id else {
                    return Err(ApiError(
                        StatusCode::CONFLICT,
                        "分享已失效，请重新发起分享",
                    ));
                };
                if prior_expires.unwrap_or(0) <= now {
                    return Err(ApiError(
                        StatusCode::CONFLICT,
                        "分享已失效，请重新发起分享",
                    ));
                }
                if prior_fp.as_deref() != Some(fingerprint.as_str()) {
                    return Err(ApiError(
                        StatusCode::CONFLICT,
                        "同一分享请求的内容已变更，请重新发起分享",
                    ));
                }
                return Ok(json!({
                    "id": id,
                    "kind": prior_kind.unwrap_or_default(),
                    "title": prior_title.unwrap_or_default(),
                    "expiresAt": prior_expires.unwrap_or(0),
                }));
            }

            let mut random = [0u8; 24];
            getrandom::fill(&mut random).map_err(|_| INTERNAL_ERROR)?;
            let id = URL_SAFE_NO_PAD.encode(random);
            let expires_at = now + LIFETIME_MS;

            let stored_items: Vec<ShareItem> = if input.kind == "template" {
                input
                    .items
                    .iter()
                    .map(|item| ShareItem {
                        text: item.text.clone(),
                        checked: false,
                    })
                    .collect()
            } else {
                input.items.clone()
            };
            let content = serde_json::to_string(&stored_items).map_err(|_| INTERNAL_ERROR)?;
            let metadata = json!({
                "id": id,
                "kind": input.kind,
                "title": input.title,
                "expiresAt": expires_at,
                "ownerId": owner_id,
                "requestId": input.request_id,
                "fingerprint": fingerprint,
            })
            .to_string();
            let bytes = (content.len() + metadata.len()) as i64;

            tx.prepare_cached(&format!(
                "{RETIRE_PREFIX} WHERE ownerId = ?1 AND expiresAt <= ?2"
            ))?
            .execute(params![owner_id, now])?;

            let (account_active, account_bytes) = share_usage_bytes(tx, owner_id)?;
            if account_active >= MAX_SHARES || account_bytes.saturating_add(bytes) > ACCOUNT_BYTES {
                return Err(ApiError(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "清单分享已达账号上限，请先撤销部分分享",
                ));
            }
            let (_, instance_bytes) = share_usage_bytes(tx, "")?;
            if instance_bytes.saturating_add(bytes) > INSTANCE_BYTES {
                return Err(ApiError(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "实例清单分享空间不足，请联系管理员",
                ));
            }

            tx.prepare_cached(
                "INSERT INTO light_app_shares(ownerId, requestId, bytes, id, kind, title, expiresAt, items, fingerprint)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )?
            .execute(params![
                owner_id,
                input.request_id,
                bytes,
                id,
                input.kind,
                input.title,
                expires_at,
                content,
                fingerprint,
            ])?;

            Ok(json!({
                "id": id,
                "kind": input.kind,
                "title": input.title,
                "expiresAt": expires_at,
            }))
        })
        .await?;

    Ok(Json(result))
}

async fn list_shares(caller: LegacyCaller) -> Result<Json<Value>, ApiError> {
    let now = now_ms()?;
    maybe_reclaim_expired(&caller, now).await?;
    let rows = caller
        .read(move |tx, session| {
            let mut stmt = tx.prepare_cached(
                "SELECT id, kind, title, expiresAt
                 FROM light_app_shares
                 WHERE ownerId = ?1 AND expiresAt > ?2
                 ORDER BY expiresAt DESC, rowid DESC",
            )?;
            let mut list = Vec::new();
            let mut result = stmt.query(params![session.user_id, now])?;
            while let Some(row) = result.next()? {
                list.push(json!({
                    "id": row.get::<_, String>(0)?,
                    "kind": row.get::<_, String>(1)?,
                    "title": row.get::<_, String>(2)?,
                    "expiresAt": row.get::<_, i64>(3)?,
                }));
            }
            Ok(Value::Array(list))
        })
        .await?;
    Ok(Json(rows))
}

async fn get_share(caller: LegacyCaller, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    if id.is_empty() || id.len() > 128 {
        return Err(bad_request("分享编号无效"));
    }
    let now = now_ms()?;
    maybe_reclaim_expired(&caller, now).await?;
    let share = caller
        .read(move |tx, _session| {
            let row: Option<(String, String, String, i64, String)> = tx
                .prepare_cached(
                    "SELECT id, kind, title, expiresAt, items
                     FROM light_app_shares WHERE id = ?1 AND expiresAt > ?2",
                )?
                .query_row(params![id, now], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                })
                .optional()?;

            let (id, kind, title, expires_at, items_raw) = row.ok_or(NOT_FOUND)?;
            let items: Value = serde_json::from_str(&items_raw).map_err(|_| INTERNAL_ERROR)?;
            Ok(json!({
                "id": id,
                "kind": kind,
                "title": title,
                "expiresAt": expires_at,
                "items": items,
            }))
        })
        .await?;
    Ok(Json(share))
}

async fn delete_share(
    caller: LegacyCaller,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    caller
        .write(move |tx, session| {
            let now = now_ms()?;
            reclaim_expired_in_tx(tx, now)?;
            let changed = tx
                .prepare_cached(&format!(
                    "{RETIRE_PREFIX} WHERE id = ?1 AND ownerId = ?2 AND expiresAt > ?3"
                ))?
                .execute(params![id, session.user_id, now])?;
            if changed == 0 {
                let exists = tx
                    .prepare_cached(
                        "SELECT 1 FROM light_app_shares WHERE id = ?1 AND expiresAt > ?2",
                    )?
                    .exists(params![id, now])?;
                return Err(if exists { FORBIDDEN } else { NOT_FOUND });
            }
            Ok(())
        })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
