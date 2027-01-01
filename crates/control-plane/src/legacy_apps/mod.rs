//! Legacy Light Apps HTTP routes ported from Hono with 100% contract parity:
//! - `/api/light-apps/shares*` (`shares.rs`)
//! - `/api/light-apps/project-sync*` & `/api/light-apps/functions*` (`project_sync.rs`)
//! - `/api/light-apps/watches*` (`watches.rs`)
pub mod project_sync;
pub mod shares;
#[cfg(test)]
mod tests;
pub mod watches;

use std::time::{SystemTime, UNIX_EPOCH};

use axum::{
    Extension, Router,
    extract::{FromRequestParts, State},
    http::{StatusCode, request::Parts},
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use uuid::{Uuid, Variant};

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, VerifiedIdentity};

/// Mount all Batch D Legacy Light Apps routes onto a `Router<Snapshot>`.
/// Wired into `server.rs` at integration merge.
#[allow(dead_code)]
pub(crate) fn router() -> Router<Snapshot> {
    Router::new()
        .merge(shares::routes())
        .merge(project_sync::routes())
        .merge(watches::routes())
}

pub(crate) struct LegacyCaller {
    pub snapshot: Snapshot,
    pub session: AuthSession,
    pub expected_user: Option<String>,
}

impl FromRequestParts<Snapshot> for LegacyCaller {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &Snapshot) -> Result<Self, ApiError> {
        type Context = (
            State<Snapshot>,
            Extension<VerifiedIdentity>,
            Extension<AuthSession>,
        );
        let (State(snapshot), Extension(identity), Extension(session)) =
            Context::from_request_parts(parts, state)
                .await
                .map_err(|_| UNAUTHORIZED)?;
        if session.instance_id != snapshot.instance_id
            || session.instance_id != identity.instance_id
            || session.user_id != identity.user_id
        {
            return Err(UNAUTHORIZED);
        }
        crate::check_expected(&parts.headers, &session.user_id)?;
        let expected_user = parts
            .headers
            .get("x-expected-user")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        Ok(Self {
            snapshot,
            session,
            expected_user,
        })
    }
}

impl LegacyCaller {
    pub(crate) fn require_expected_user_header(&self) -> Result<(), ApiError> {
        match self.expected_user.as_deref() {
            Some(expected) if expected == self.session.user_id => Ok(()),
            _ => Err(UNAUTHORIZED),
        }
    }

    pub(crate) async fn read<T: Send + 'static>(
        &self,
        op: impl FnOnce(&Transaction<'_>, &AuthSession) -> Result<T, ApiError> + Send + 'static,
    ) -> Result<T, ApiError> {
        let snapshot = self.snapshot.clone();
        let session = self.session.clone();
        tokio::task::spawn_blocking(move || {
            let mut db = snapshot.read_connection()?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Deferred)?;
            verify_active_session(&tx, &session)?;
            let result = op(&tx, &session)?;
            tx.commit()?;
            Ok(result)
        })
        .await
        .map_err(|_| INTERNAL_ERROR)?
    }

    pub(crate) async fn write<T: Send + 'static>(
        &self,
        op: impl FnOnce(&Transaction<'_>, &AuthSession) -> Result<T, ApiError> + Send + 'static,
    ) -> Result<T, ApiError> {
        let snapshot = self.snapshot.clone();
        let session = self.session.clone();
        tokio::task::spawn_blocking(move || {
            let mut db = snapshot.write_connection()?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            verify_active_session(&tx, &session)?;
            let result = op(&tx, &session)?;
            tx.commit()?;
            Ok(result)
        })
        .await
        .map_err(|_| INTERNAL_ERROR)?
    }
}

pub(crate) fn verify_active_session(
    tx: &Connection,
    session: &AuthSession,
) -> Result<(), ApiError> {
    let ok = tx
        .prepare_cached(
            "SELECT 1 FROM auth_session s JOIN auth_user u ON u.id = s.userId
             WHERE s.id = ?1 AND s.userId = ?2 AND julianday(s.expiresAt) > julianday('now')
               AND (SELECT id FROM instance) = ?3",
        )?
        .exists(params![
            session.session_id,
            session.user_id,
            session.instance_id
        ])?;
    if !ok {
        return Err(UNAUTHORIZED);
    }
    Ok(())
}

pub(crate) fn now_ms() -> Result<i64, ApiError> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| INTERNAL_ERROR)?
        .as_millis() as i64)
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Matches Zod v4 `z.uuid()` (including nil and max sentinels).
pub(crate) fn valid_uuid(value: &str) -> bool {
    let Ok(id) = Uuid::parse_str(value) else {
        return false;
    };
    value.len() == 36
        && (id.is_nil()
            || value.eq_ignore_ascii_case("ffffffff-ffff-ffff-ffff-ffffffffffff")
            || (id.get_variant() == Variant::RFC4122 && (1..=8).contains(&id.get_version_num())))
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

pub(crate) fn share_usage_bytes(tx: &Connection, owner_id: &str) -> rusqlite::Result<(i64, i64)> {
    Ok(tx
        .prepare_cached("SELECT active, bytes FROM light_app_share_usage WHERE ownerId = ?1")?
        .query_row([owner_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?
        .unwrap_or((0, 0)))
}

pub(crate) fn bad_request(message: &'static str) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, message)
}
