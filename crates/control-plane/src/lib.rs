mod receipt;
mod spaces;
mod sync;
#[cfg(test)]
mod tests;

pub use spaces::run_space_writer;

use std::{
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
};

use axum::{
    Json, Router,
    extract::{FromRequestParts, Request},
    http::{HeaderValue, StatusCode, header::CACHE_CONTROL, request::Parts},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

/// The caller supplies this extension from Hono's authenticated context for each request.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerifiedIdentity {
    pub instance_id: String,
    pub user_id: String,
}

#[derive(Clone)]
struct Snapshot {
    db: Arc<Mutex<Connection>>,
    instance_id: String,
    community: bool,
}

impl Snapshot {
    fn open(path: &Path, community: bool) -> rusqlite::Result<Self> {
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        // Pin one read transaction for the entire offline replay, including authorization.
        db.execute_batch("PRAGMA query_only = ON; BEGIN")?;
        let instance_id = db.query_row("SELECT id FROM instance", [], |row| row.get(0))?;
        Ok(Self {
            db: Arc::new(Mutex::new(db)),
            instance_id,
            community,
        })
    }

    fn connection(&self) -> Result<MutexGuard<'_, Connection>, ApiError> {
        self.db.lock().map_err(|_| INTERNAL_ERROR)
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

#[derive(Serialize)]
struct User {
    id: String,
    name: String,
    email: String,
    role: String,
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
        if let Some(expected) = parts.headers.get("x-expected-user")
            && !expected.is_empty()
            && expected.as_bytes() != identity.user_id.as_bytes()
        {
            return Err(ApiError(
                StatusCode::UNAUTHORIZED,
                "当前账号已变更，请重新登录",
            ));
        }

        let db = state.connection()?;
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
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub fn router(snapshot: &Path, community: bool) -> rusqlite::Result<Router> {
    Ok(Router::new()
        .route("/api/health", get(|| async { Json(json!({ "ok": true })) }))
        .route("/api/me", get(|user: User| async { Json(user) }))
        .route("/api/sync", get(sync::page))
        .route(
            "/api/conversations/{id}/message-receipt",
            post(receipt::lookup),
        )
        .layer(middleware::from_fn(no_store))
        .with_state(Snapshot::open(snapshot, community)?))
}
