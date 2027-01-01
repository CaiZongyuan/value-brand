//! Member registration on the initialized instance database, shared with Hono on rollback.
mod admin;
mod input;
mod limit;
mod signup;

use std::{
    env,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{Json, Router, extract::State, http::StatusCode, routing::get};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::task::spawn_blocking;

use crate::{ApiError, INTERNAL_ERROR, Snapshot};

pub(crate) use admin::authenticated_routes;

const INVALID: ApiError = ApiError(StatusCode::BAD_REQUEST, "请求数据格式有误");
const TOO_LARGE: ApiError = ApiError(StatusCode::PAYLOAD_TOO_LARGE, INVALID.1);
const BODY_LIMIT: usize = 4096;
const CLAIMED: ApiError = ApiError(StatusCode::CONFLICT, "邀请已被领取");
const GONE: ApiError = ApiError(
    StatusCode::GONE,
    "邀请无效、已过期或已撤销，请核对实例或向管理员索取新邀请",
);
const MAX_PASSWORD_LENGTH: usize = 128;

type ResultBody = Result<Value, ApiError>;

pub(crate) fn public_routes() -> Router<Snapshot> {
    let limits = limit::Limits::new();
    Router::new()
        .route("/api/registration", get(policy))
        .route("/api/register", limits.post(signup::register))
        .route("/api/member-invitations/verify", limits.post(verify))
        .route("/api/member-invitations/claim", limits.post(signup::claim))
}

fn min_password_length() -> usize {
    if env::var("NODE_ENV").as_deref() == Ok("development") {
        6
    } else {
        12
    }
}

fn settings(db: &Connection, instance: &str) -> ResultBody {
    let (mode, version): (String, i64) = db.query_row(
        "SELECT mode, version FROM auth_registration_settings WHERE instanceId=?",
        [instance],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(json!({ "instanceId": instance, "mode": mode, "version": version }))
}

async fn policy(State(state): State<Snapshot>) -> Result<Json<Value>, ApiError> {
    spawn_blocking(move || {
        let db = state.read_connection()?;
        let mut policy = settings(&db, &state.instance_id)?;
        policy["minPasswordLength"] = json!(min_password_length());
        policy["maxPasswordLength"] = json!(MAX_PASSWORD_LENGTH);
        Ok(Json(policy))
    })
    .await
    .map_err(|_| INTERNAL_ERROR)?
}

fn now_ms() -> Result<i64, ApiError> {
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| INTERNAL_ERROR)?;
    Ok(elapsed.as_millis() as i64)
}

fn digest(code: &str) -> String {
    hex::encode(Sha256::digest(code.as_bytes()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Invitation {
    id: String,
    created_at: i64,
    expires_at: i64,
    status: String,
}

const INVITATIONS: &str = "SELECT id, createdAt, expiresAt, CASE
    WHEN claimedAt IS NOT NULL THEN 'claimed' WHEN revokedAt IS NOT NULL THEN 'revoked'
    WHEN expiresAt <= ? THEN 'expired' ELSE 'active' END AS status
    FROM auth_member_invites WHERE instanceId = ?";

impl Invitation {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            created_at: row.get(1)?,
            expires_at: row.get(2)?,
            status: row.get(3)?,
        })
    }

    fn by_code(db: &Connection, instance: &str, hash: &str, now: i64) -> Result<Self, ApiError> {
        db.query_row(
            &format!("{INVITATIONS} AND codeHash = ?"),
            params![now, instance, hash],
            Self::read,
        )
        .optional()?
        .ok_or(GONE)
    }

    fn find(db: &Connection, instance: &str, hash: &str, now: i64) -> Result<Self, ApiError> {
        let item = Self::by_code(db, instance, hash, now)?;
        match item.status.as_str() {
            "active" | "claimed" => Ok(item),
            _ => Err(GONE),
        }
    }
}

fn verify(state: &Snapshot, body: &[u8]) -> ResultBody {
    let hash = input::verification(body, &state.instance_id)?;
    let db = state.read_connection()?;
    let item = Invitation::find(&db, &state.instance_id, &hash, now_ms()?)?;
    if item.status != "active" {
        return Err(CLAIMED);
    }
    Ok(json!({
        "expiresAt": item.expires_at,
        "minPasswordLength": min_password_length(),
        "maxPasswordLength": MAX_PASSWORD_LENGTH,
    }))
}
