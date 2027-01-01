mod auth;
pub mod community;
mod compat;
pub mod dataspace;
mod db;
pub mod devices;
mod events;
mod files;
pub mod jobs;
pub mod legacy_apps;
pub mod legacy_retired;
pub mod membership;
mod messaging;
pub mod migrations;
pub mod models;
pub mod personal;
pub mod pi_supervisor;
pub mod push;
mod receipt;
mod registration;
pub mod s3;
pub mod server;
pub mod social;
mod spaces;
pub mod speech;
mod static_files;
mod sync;
#[cfg(test)]
mod p1_tests;
#[cfg(test)]
mod tests;
mod worker;

pub use auth::AuthSession;
pub use spaces::run_space_writer;

use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    path::Path,
};

use axum::{
    Json, Router,
    extract::{FromRequestParts, Request},
    http::{HeaderMap, HeaderValue, StatusCode, header::CACHE_CONTROL, request::Parts},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
#[cfg(test)]
use rusqlite::Connection;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::db::{Database, ReadGuard, WriteGuard};

/// Supplied by the HTTP session middleware or by Hono's private offline replay.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerifiedIdentity {
    pub instance_id: String,
    pub user_id: String,
}

#[derive(Clone)]
struct Snapshot {
    db: Database,
    instance_id: String,
    community: bool,
}

impl Snapshot {
    fn open(path: &Path, community: bool) -> rusqlite::Result<Self> {
        let db = Database::open_read_only_snapshot(path)?;
        let instance_id = {
            let conn = db
                .read()
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            conn.query_row("SELECT id FROM instance", [], |row| row.get(0))?
        };
        Ok(Self {
            db,
            instance_id,
            community,
        })
    }

    fn writable(path: &Path, community: bool) -> rusqlite::Result<Self> {
        let db = Database::open_writable(path)?;
        let instance_id = {
            let conn = db
                .read()
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            conn.query_row("SELECT id FROM instance", [], |row| row.get(0))?
        };
        Ok(Self {
            db,
            instance_id,
            community,
        })
    }

    #[cfg(test)]
    fn from_connection(conn: Connection, community: bool) -> rusqlite::Result<Self> {
        let instance_id = conn.query_row("SELECT id FROM instance", [], |row| row.get(0))?;
        Ok(Self {
            db: Database::from_connection(conn),
            instance_id,
            community,
        })
    }

    fn read_connection(&self) -> Result<ReadGuard<'_>, ApiError> {
        self.db.read()
    }

    fn write_connection(&self) -> Result<WriteGuard<'_>, ApiError> {
        self.db.write()
    }

    #[cfg(test)]
    fn connection(&self) -> Result<WriteGuard<'_>, ApiError> {
        self.write_connection()
    }
}

#[derive(Debug)]
struct ApiError(StatusCode, &'static str);

const UNAUTHORIZED: ApiError = ApiError(StatusCode::UNAUTHORIZED, "请重新登录");
const INTERNAL_ERROR: ApiError = ApiError(
    StatusCode::INTERNAL_SERVER_ERROR,
    "服务暂时无法完成请求，请稍后重试",
);

impl From<rusqlite::Error> for ApiError {
    fn from(_: rusqlite::Error) -> Self {
        INTERNAL_ERROR
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

#[derive(Clone, Serialize)]
struct User {
    id: String,
    name: String,
    email: String,
    role: String,
}

fn check_expected(headers: &HeaderMap, user_id: &str) -> Result<(), ApiError> {
    for expected in headers.get_all("x-expected-user") {
        if !expected.is_empty() && expected.as_bytes() != user_id.as_bytes() {
            return Err(ApiError(
                StatusCode::UNAUTHORIZED,
                "当前账号已变更，请重新登录",
            ));
        }
    }
    Ok(())
}

pub(crate) fn client_address(peer: IpAddr, headers: &HeaderMap) -> IpAddr {
    // Only the bundled loopback proxy appends the trusted address to X-Forwarded-For.
    let address = peer.to_canonical();
    if (address == Ipv4Addr::LOCALHOST || address == Ipv6Addr::LOCALHOST)
        && let Some(forwarded) = headers
            .get_all("x-forwarded-for")
            .iter()
            .next_back()
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.rsplit(',').next())
            .and_then(|value| value.trim().parse::<IpAddr>().ok())
    {
        return forwarded.to_canonical();
    }
    address
}

impl FromRequestParts<Snapshot> for User {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &Snapshot) -> Result<Self, ApiError> {
        let identity = parts
            .extensions
            .get::<VerifiedIdentity>()
            .ok_or(UNAUTHORIZED)?;
        if identity.instance_id != state.instance_id {
            return Err(UNAUTHORIZED);
        }
        check_expected(&parts.headers, &identity.user_id)?;
        // The live middleware already joined the account to its current session.
        if let Some(user) = parts.extensions.get::<User>() {
            return (user.id == identity.user_id)
                .then(|| user.clone())
                .ok_or(UNAUTHORIZED);
        }

        let db = state.read_connection()?;
        db.query_row(
            "SELECT id, name, email, CASE WHEN role='admin' THEN 'admin' ELSE 'user' END
             FROM auth_user WHERE id=?",
            [&identity.user_id],
            |row| {
                Ok(User {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    email: row.get(2)?,
                    role: row.get(3)?,
                })
            },
        )
        .optional()?
        .ok_or(UNAUTHORIZED)
    }
}

async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .entry(CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    response
}

fn shared_reads() -> Router<Snapshot> {
    Router::new()
        .route("/api/me", get(|user: User| async { Json(user) }))
        .route("/api/sync", get(sync::page))
}

fn read_routes() -> Router<Snapshot> {
    shared_reads()
        .route(
            "/api/conversations/{id}/message-receipt",
            post(messaging::receipt),
        )
        .route("/api/conversations/{id}/read", post(messaging::mark_read))
}

pub fn router(snapshot: &Path, community: bool) -> rusqlite::Result<Router> {
    // Offline replay has a verified identity and a pinned read transaction, without a live session.
    Ok(shared_reads()
        .route(
            "/api/conversations/{id}/message-receipt",
            post(receipt::lookup),
        )
        .route("/api/health", get(|| async { Json(json!({ "ok": true })) }))
        .layer(middleware::from_fn(no_store))
        .with_state(Snapshot::open(snapshot, community)?))
}
