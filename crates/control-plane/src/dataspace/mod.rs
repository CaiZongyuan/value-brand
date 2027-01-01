//! Unified DataSpace engine: releases, subject-scoped spaces, CAS/3-way-merge ops,
//! bounded UNION ALL sparse cursor changes, and large-space broadcast notifications.
pub mod changes;
pub mod ops;
pub mod releases;
pub mod spaces;
#[cfg(test)]
mod tests;

use std::{
    sync::{Arc, LazyLock},
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    Extension, Json, Router,
    extract::{FromRequestParts, State},
    http::{StatusCode, request::Parts},
    response::{IntoResponse, Response},
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, VerifiedIdentity};

pub(crate) const MAX_JSON_DEPTH: usize = 32;
pub(crate) const LARGE_SPACE_FANOUT_THRESHOLD: usize = 32;
pub(crate) const RECEIPT_TTL_MS: i64 = 14 * 24 * 60 * 60 * 1000;
pub(crate) const RECEIPT_MIN_RETAIN_COUNT: i64 = 128;

/// Broadcast hint published when a space changes (used to avoid O(N) DB fan-out on >32 members).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpaceHint {
    pub space_id: String,
    pub head_seq: i64,
    pub subject_id: Option<String>,
    pub kind: String,
}

/// In-memory broadcast hub for large DataSpace change hints (>32 active members).
pub struct SpaceNotifier {
    tx: broadcast::Sender<SpaceHint>,
}

static SHARED_NOTIFIER: LazyLock<Arc<SpaceNotifier>> =
    LazyLock::new(|| Arc::new(SpaceNotifier::new(1024)));

impl SpaceNotifier {
    pub fn new(capacity: usize) -> Self {
        let (tx, _) = broadcast::channel(capacity.max(16));
        Self { tx }
    }

    pub fn shared() -> Arc<Self> {
        SHARED_NOTIFIER.clone()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<SpaceHint> {
        self.tx.subscribe()
    }

    pub fn publish(&self, hint: SpaceHint) {
        let _ = self.tx.send(hint);
    }

    pub fn subscriber_count(&self) -> usize {
        self.tx.receiver_count()
    }
}

impl Default for SpaceNotifier {
    fn default() -> Self {
        Self::new(1024)
    }
}

/// Mount all Unified DataSpace routes onto a `Router<Snapshot>`.
/// Wired into `server.rs` at integration merge.
#[allow(dead_code)]
pub(crate) fn router() -> Router<Snapshot> {
    router_with_notifier(SpaceNotifier::shared())
}

/// Mount DataSpace routes using an explicit `SpaceNotifier` hub (used by tests or custom wiring).
#[allow(dead_code)]
pub(crate) fn router_with_notifier(notifier: Arc<SpaceNotifier>) -> Router<Snapshot> {
    Router::new()
        .merge(releases::routes())
        .merge(spaces::routes())
        .merge(ops::routes())
        .merge(changes::routes())
        .layer(Extension(notifier))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FieldMergeConflict {
    pub field: String,
    pub base_value: Value,
    pub server_value: Value,
    pub client_value: Value,
}

#[derive(Debug)]
pub(crate) struct DataSpaceError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    pub extra: Option<Map<String, Value>>,
}

impl DataSpaceError {
    pub(crate) fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            extra: None,
        }
    }

    pub(crate) fn with_extra(
        status: StatusCode,
        code: &'static str,
        message: impl Into<String>,
        extra: Map<String, Value>,
    ) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            extra: Some(extra),
        }
    }

    pub(crate) fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, message)
    }

    pub(crate) fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "unauthorized", message)
    }

    pub(crate) fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, code, message)
    }

    pub(crate) fn not_found(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, code, message)
    }

    pub(crate) fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, code, message)
    }

    pub(crate) fn payload_too_large(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::PAYLOAD_TOO_LARGE, code, message)
    }

    pub(crate) fn internal() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            INTERNAL_ERROR.1,
        )
    }
}

impl From<ApiError> for DataSpaceError {
    fn from(value: ApiError) -> Self {
        let code = match value.0 {
            StatusCode::UNAUTHORIZED => "unauthorized",
            StatusCode::FORBIDDEN => "forbidden",
            StatusCode::NOT_FOUND => "not_found",
            StatusCode::CONFLICT => "conflict",
            StatusCode::PAYLOAD_TOO_LARGE => "payload_too_large",
            StatusCode::BAD_REQUEST => "bad_request",
            _ => "internal_error",
        };
        Self::new(value.0, code, value.1)
    }
}

impl From<rusqlite::Error> for DataSpaceError {
    fn from(_: rusqlite::Error) -> Self {
        Self::internal()
    }
}

impl IntoResponse for DataSpaceError {
    fn into_response(self) -> Response {
        let mut obj = Map::new();
        obj.insert("error".into(), Value::String(self.message));
        obj.insert("code".into(), Value::String(self.code.into()));
        if let Some(extra) = self.extra {
            for (k, v) in extra {
                obj.insert(k, v);
            }
        }
        (self.status, Json(Value::Object(obj))).into_response()
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Actor {
    pub user_id: String,
    pub role: String,
}

pub(crate) struct Caller {
    pub snapshot: Snapshot,
    pub session: AuthSession,
    pub notifier: Arc<SpaceNotifier>,
}

impl FromRequestParts<Snapshot> for Caller {
    type Rejection = DataSpaceError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Snapshot,
    ) -> Result<Self, Self::Rejection> {
        type Context = (
            State<Snapshot>,
            Extension<VerifiedIdentity>,
            Extension<AuthSession>,
        );
        let (State(snapshot), Extension(identity), Extension(session)) =
            Context::from_request_parts(parts, state)
                .await
                .map_err(|_| DataSpaceError::from(UNAUTHORIZED))?;
        if session.instance_id != snapshot.instance_id
            || session.instance_id != identity.instance_id
            || session.user_id != identity.user_id
        {
            return Err(DataSpaceError::from(UNAUTHORIZED));
        }
        crate::check_expected(&parts.headers, &session.user_id)?;
        let notifier = parts
            .extensions
            .get::<Arc<SpaceNotifier>>()
            .cloned()
            .unwrap_or_else(SpaceNotifier::shared);
        Ok(Self {
            snapshot,
            session,
            notifier,
        })
    }
}

impl Caller {
    pub(crate) async fn read<T: Send + 'static>(
        &self,
        op: impl FnOnce(&Transaction<'_>, &Actor) -> Result<T, DataSpaceError> + Send + 'static,
    ) -> Result<T, DataSpaceError> {
        let snapshot = self.snapshot.clone();
        let session = self.session.clone();
        tokio::task::spawn_blocking(move || {
            let mut db = snapshot.read_connection()?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Deferred)?;
            let actor = verify_session(&tx, &session)?;
            let result = op(&tx, &actor)?;
            tx.commit()?;
            Ok(result)
        })
        .await
        .map_err(|_| DataSpaceError::internal())?
    }

    pub(crate) async fn write<T: Send + 'static>(
        &self,
        op: impl FnOnce(&Transaction<'_>, &Actor) -> Result<(T, Vec<SpaceHint>), DataSpaceError>
        + Send
        + 'static,
    ) -> Result<T, DataSpaceError> {
        let snapshot = self.snapshot.clone();
        let session = self.session.clone();
        let notifier = self.notifier.clone();
        let (result, hints) = tokio::task::spawn_blocking(move || {
            let mut db = snapshot.write_connection()?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let actor = verify_session(&tx, &session)?;
            let output = op(&tx, &actor)?;
            tx.commit()?;
            Ok::<_, DataSpaceError>(output)
        })
        .await
        .map_err(|_| DataSpaceError::internal())??;
        for hint in hints {
            notifier.publish(hint);
        }
        Ok(result)
    }
}

fn verify_session(tx: &Connection, session: &AuthSession) -> Result<Actor, DataSpaceError> {
    let role: String = tx
        .prepare_cached(
            "SELECT CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END
             FROM auth_session s JOIN auth_user u ON u.id=s.userId
             WHERE s.id=?1 AND s.userId=?2 AND julianday(s.expiresAt)>julianday('now')
               AND (SELECT id FROM instance)=?3",
        )?
        .query_row(
            params![session.session_id, session.user_id, session.instance_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| DataSpaceError::unauthorized(UNAUTHORIZED.1))?;
    Ok(Actor {
        user_id: session.user_id.clone(),
        role,
    })
}

pub(crate) fn now_ms() -> Result<i64, DataSpaceError> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| DataSpaceError::internal())?
        .as_millis() as i64)
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub(crate) fn is_forbidden_key(key: &str) -> bool {
    matches!(key, "__proto__" | "prototype" | "constructor")
}

pub(crate) fn is_safe_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value != "."
        && value != ".."
        && !is_forbidden_key(value)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'.' | b'-'))
}

pub(crate) fn is_safe_name(value: &str, max_len: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_len
        && !value.contains('\0')
        && !value.trim().is_empty()
        && !is_forbidden_key(value)
}

pub(crate) fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn validate_json_value(value: &Value, depth: usize) -> Result<(), DataSpaceError> {
    if depth > MAX_JSON_DEPTH {
        return Err(DataSpaceError::bad_request(
            "json_depth_exceeded",
            "JSON 层级过深",
        ));
    }
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                if is_forbidden_key(k) {
                    return Err(DataSpaceError::bad_request(
                        "forbidden_key",
                        "JSON 包含非法字段名",
                    ));
                }
                validate_json_value(v, depth + 1)?;
            }
        }
        Value::Array(items) => {
            for item in items {
                validate_json_value(item, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Deterministic canonical JSON string (recursively sorts object keys) for idempotency hashing.
pub(crate) fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical_json(value, &mut out);
    out
}

fn write_canonical_json(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            out.push('{');
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by_key(|(a, _)| *a);
            for (idx, (k, v)) in entries.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).expect("string serialization never fails"));
                out.push(':');
                write_canonical_json(v, out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        _ => {
            out.push_str(&serde_json::to_string(value).expect("scalar serialization never fails"));
        }
    }
}

pub(crate) fn notify_auth_change(
    tx: &Transaction<'_>,
    user_id: &str,
    kind: &str,
    key: &str,
) -> rusqlite::Result<()> {
    tx.prepare_cached(
        "INSERT INTO auth_changes(user_id, seq, kind, key)
         SELECT ?1, coalesce(max(seq), 0) + 1, ?2, ?3 FROM auth_changes WHERE user_id = ?1",
    )?
    .execute(params![user_id, kind, key])?;
    Ok(())
}

/// Deserializer distinguishing an omitted JSON field (`None`) from explicit `null` (`Some(None)`)
/// and explicit value (`Some(Some(T))`).
pub(crate) fn deserialize_double_option<'de, T, D>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}
