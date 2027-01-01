use std::env;

use axum::{
    Json, Router,
    body::{Bytes, to_bytes},
    extract::{FromRequestParts, Path, RawQuery, Request},
    http::{StatusCode, request::Parts},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::task::spawn_blocking;
use uuid::Uuid;

use super::{
    BODY_LIMIT, INTERNAL_ERROR, INVITATIONS, Invitation, ResultBody, Snapshot, TOO_LARGE, digest,
    input, now_ms, settings,
};
use crate::{ApiError, AuthSession, UNAUTHORIZED, VerifiedIdentity, check_expected};

type Reply = Result<Json<Value>, ApiError>;

pub(crate) fn authenticated_routes() -> Router<Snapshot> {
    Router::new()
        .route("/api/admin/registration", post(change))
        .route("/api/admin/member-invitations", get(list).post(issue))
        .route("/api/admin/member-invitations/{id}/revoke", post(revoke))
}

struct Admin {
    state: Snapshot,
    session: AuthSession,
}

impl FromRequestParts<Snapshot> for Admin {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &Snapshot) -> Result<Self, ApiError> {
        let identity = parts
            .extensions
            .get::<VerifiedIdentity>()
            .ok_or(UNAUTHORIZED)?;
        let session = parts.extensions.get::<AuthSession>().ok_or(UNAUTHORIZED)?;
        if session.instance_id != state.instance_id
            || identity.instance_id != state.instance_id
            || session.user_id != identity.user_id
        {
            return Err(UNAUTHORIZED);
        }
        check_expected(&parts.headers, &session.user_id)?;
        if session.role != "admin" {
            return Err(ApiError(StatusCode::FORBIDDEN, "仅限管理员"));
        }
        Ok(Self {
            state: state.clone(),
            session: session.clone(),
        })
    }
}

impl Admin {
    async fn run(
        self,
        behavior: TransactionBehavior,
        operation: impl FnOnce(&Transaction<'_>, &AuthSession) -> ResultBody + Send + 'static,
    ) -> Reply {
        spawn_blocking(move || {
            let execute = |tx: Transaction<'_>| -> Reply {
                let session = &self.session;
                let authorized = tx
                    .prepare_cached(
                        "SELECT 1 FROM auth_session s JOIN auth_user u ON s.userId=u.id
                     WHERE s.id=? AND u.id=? AND julianday(s.expiresAt)>julianday('now')
                     AND u.role='admin' AND (SELECT id FROM instance)=?",
                    )?
                    .exists([&session.session_id, &session.user_id, &session.instance_id])?;
                if !authorized {
                    return Err(ApiError(StatusCode::FORBIDDEN, "账号授权已失效"));
                }
                let value = operation(&tx, session)?;
                tx.commit()?;
                Ok(Json(value))
            };
            if matches!(behavior, TransactionBehavior::Deferred) {
                let mut db = self.state.read_connection()?;
                let tx = db.transaction_with_behavior(behavior)?;
                execute(tx)
            } else {
                let mut db = self.state.write_connection()?;
                let tx = db.transaction_with_behavior(behavior)?;
                execute(tx)
            }
        })
        .await
        .map_err(|_| INTERNAL_ERROR)?
    }
}

async fn change(admin: Admin, request: Request) -> Reply {
    let body = to_bytes(request.into_body(), BODY_LIMIT)
        .await
        .map_err(|_| TOO_LARGE)?;
    let (mode, version) = input::change(&body, &admin.state.instance_id)?;
    admin.run(TransactionBehavior::Immediate, move |tx, session| {
        if tx.execute(
            "UPDATE auth_registration_settings SET mode=?, version=version+1 WHERE instanceId=? AND version=?",
            params![mode, session.instance_id, version],
        )? != 1 {
            return Err(ApiError(StatusCode::CONFLICT, "配置已变更，请刷新后重试。"));
        }
        settings(tx, &session.instance_id)
    }).await
}

async fn list(admin: Admin, RawQuery(query): RawQuery) -> Reply {
    let include_settings = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(key, _)| key == "registration")
        .is_some_and(|(_, value)| value == "1");
    admin
        .run(TransactionBehavior::Deferred, move |tx, session| {
            let instance = &session.instance_id;
            let invitations = tx
                .prepare(&format!(
                    "{INVITATIONS} ORDER BY createdAt DESC, rowid DESC"
                ))?
                .query_map(params![now_ms()?, instance], Invitation::read)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if include_settings {
                Ok(json!({ "registration": settings(tx, instance)?, "invitations": invitations }))
            } else {
                Ok(json!(invitations))
            }
        })
        .await
}

// Hono regenerates the same code for the same administrator, instance and request ID.
fn invitation_code(
    db: &Connection,
    session: &AuthSession,
    request_id: &str,
) -> Result<String, ApiError> {
    let secret = match env::var("BETTER_AUTH_SECRET")
        .ok()
        .filter(|s| !s.is_empty())
    {
        Some(secret) => secret,
        None => db.query_row("SELECT secret FROM auth_local WHERE id=1", [], |row| {
            row.get(0)
        })?,
    };
    let input = serde_json::to_vec(&[
        "member-invitation",
        &session.instance_id,
        &session.user_id,
        request_id,
    ])
    .map_err(|_| INTERNAL_ERROR)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).map_err(|_| INTERNAL_ERROR)?;
    mac.update(&input);
    Ok(URL_SAFE_NO_PAD.encode(&mac.finalize().into_bytes()[..16]))
}

async fn issue(admin: Admin, body: Bytes) -> Reply {
    let request_id = input::creation(&body)?;
    admin.run(TransactionBehavior::Immediate, move |tx, session| {
        let code = invitation_code(tx, session, &request_id)?;
        let hash = digest(&code);
        let instance = &session.instance_id;
        let now = now_ms()?;
        tx.execute(
            "INSERT INTO auth_member_invites (id, instanceId, createdBy, codeHash, createdAt, expiresAt)
             VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(codeHash) DO NOTHING",
            params![Uuid::new_v4().to_string(), instance, session.user_id, hash, now, now + 86_400_000],
        )?;
        let item = Invitation::by_code(tx, instance, &hash, now)?;
        if item.status != "active" {
            return Err(ApiError(StatusCode::GONE, "邀请已失效，请重新创建"));
        }
        let mut value = json!(item);
        value["code"] = json!(code);
        value["instanceId"] = json!(instance);
        Ok(value)
    }).await
}

async fn revoke(admin: Admin, Path(id): Path<String>) -> Reply {
    admin
        .run(TransactionBehavior::Immediate, move |tx, session| {
            let now = now_ms()?;
            let instance = &session.instance_id;
            tx.execute(
                "UPDATE auth_member_invites SET revokedAt=? WHERE instanceId=? AND id=?
             AND revokedAt IS NULL AND claimedAt IS NULL AND expiresAt>?",
                params![now, instance, id, now],
            )?;
            let item = tx
                .query_row(
                    &format!("{INVITATIONS} AND id=?"),
                    params![now, instance, id],
                    Invitation::read,
                )
                .optional()?
                .ok_or(ApiError(StatusCode::NOT_FOUND, "找不到此记录"))?;
            if item.status != "revoked" {
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "内容已更新，请重新查看后再提交。",
                ));
            }
            Ok(json!(item))
        })
        .await
}
