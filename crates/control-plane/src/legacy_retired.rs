//! Batch F retired plugin compatibility routes, legacy Centrifugo token, and tools status.
//! Exact parity with:
//! - `packages/light-apps/widgets/plugin-routes.ts`
//! - `packages/auth/sync.ts` (`/api/realtime/token`)
//! - `packages/files/index.ts` (`/api/tools/status`)
//!
//! Note: `/api/light-apps/functions/*` is mounted once by `crate::legacy_apps::project_sync`.
use std::env;

use axum::{
    Extension, Json, Router,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::json;
use sha2::Sha256;
use uuid::Uuid;

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};

const PLUGIN_RETIRED_MSG: &str =
    "实例已停用外部插件。请更新客户端，在「应用 → 本机插件」使用网页或重新连接 MCP。";
const CENTRIFUGO_TOKEN_LIFETIME_SECS: i64 = 60;

#[derive(Clone, Default)]
pub struct LegacyConfig {
    /// Override for `CENTRIFUGO_TOKEN_SECRET` (reads env var when `None`).
    pub centrifugo_secret: Option<String>,
}

fn require_expected_user(headers: &HeaderMap, user_id: &str) -> Result<(), ApiError> {
    let expected = headers.get("x-expected-user").and_then(|v| v.to_str().ok());
    if expected != Some(user_id) {
        return Err(UNAUTHORIZED);
    }
    Ok(())
}

// ---------- Retired Widget Plugins (410 Gone) ----------

async fn retired_plugin(user: User, headers: HeaderMap) -> Response {
    if require_expected_user(&headers, &user.id).is_err() {
        return (
            StatusCode::UNAUTHORIZED,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(json!({ "error": "请重新登录" })),
        )
            .into_response();
    }
    (
        StatusCode::GONE,
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(json!({ "error": PLUGIN_RETIRED_MSG })),
    )
        .into_response()
}

// ---------- Legacy Centrifugo Realtime Token (HS256 JWT) ----------

/// Sign an HS256 JWT for legacy Centrifugo clients matching `packages/auth/sync.ts`.
#[allow(private_interfaces)]
pub fn sign_centrifugo_token(
    secret: &str,
    user_id: &str,
    session_id: &str,
    issued_at: i64,
    expires_at: i64,
) -> Result<String, ApiError> {
    let header = json!({ "alg": "HS256", "typ": "JWT" }).to_string();
    let payload = json!({
        "info": { "device": session_id },
        "sub": user_id,
        "jti": Uuid::new_v4().to_string(),
        "iat": issued_at,
        "exp": expires_at,
    })
    .to_string();
    let signing_input = format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(header.as_bytes()),
        URL_SAFE_NO_PAD.encode(payload.as_bytes())
    );
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).map_err(|_| INTERNAL_ERROR)?;
    mac.update(signing_input.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    Ok(format!("{signing_input}.{sig}"))
}

async fn realtime_token(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(config): Extension<LegacyConfig>,
) -> Result<Response, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(UNAUTHORIZED);
    }
    let secret = config
        .centrifugo_secret
        .or_else(|| env::var("CENTRIFUGO_TOKEN_SECRET").ok())
        .filter(|s| !s.is_empty());
    let Some(secret) = secret else {
        return Ok((
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(json!({ "error": "实时通知尚未配置" })),
        )
            .into_response());
    };
    let now = Utc::now().timestamp();
    let session_exp = DateTime::parse_from_rfc3339(&session.expires_at)
        .map(|dt| dt.timestamp())
        .map_err(|_| UNAUTHORIZED)?;
    let expires = (now + CENTRIFUGO_TOKEN_LIFETIME_SECS).min(session_exp);
    if expires <= now {
        return Err(UNAUTHORIZED);
    }
    let token = sign_centrifugo_token(&secret, &user.id, &session.session_id, now, expires)?;
    Ok((
        StatusCode::OK,
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(json!({ "token": token })),
    )
        .into_response())
}

// ---------- Tools Status (ADR 0023 Device Execution Mode) ----------

async fn tools_status(_user: User) -> Response {
    (
        StatusCode::OK,
        [(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        )],
        Json(json!({
            "execution": "device",
            "searchProviders": [],
            "mcpTools": [],
            "mcpStatus": "disabled",
        })),
    )
        .into_response()
}

/// Build the Batch F retired / legacy compatibility router using env defaults.
#[allow(private_interfaces)]
pub fn router() -> Router<Snapshot> {
    router_with_config(LegacyConfig::default())
}

/// Build the Batch F router with explicit configuration (for testing Centrifugo secret).
#[allow(private_interfaces)]
pub fn router_with_config(config: LegacyConfig) -> Router<Snapshot> {
    Router::new()
        .route("/api/light-apps/plugins/mcp", get(retired_plugin))
        .route("/api/light-apps/plugins/approve", post(retired_plugin))
        .route("/api/light-apps/plugins/run", post(retired_plugin))
        .route("/api/realtime/token", get(realtime_token))
        .route("/api/tools/status", get(tools_status))
        .layer(Extension(config))
}

#[cfg(test)]
mod tests {
    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode, header},
    };
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use hmac::{Hmac, KeyInit, Mac};
    use rusqlite::Connection;
    use serde_json::{Value, json};
    use sha2::Sha256;
    use tower::ServiceExt;

    use super::{LegacyConfig, router_with_config};
    use crate::{AuthSession, Snapshot, User, VerifiedIdentity, migrations};

    fn setup() -> (Snapshot, String) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.sqlite");
        let instance_id = migrations::initialize_with_options(
            &path,
            migrations::InitOptions {
                production: false,
                seed_demo: false,
                bootstrap_file: None,
            },
        )
        .unwrap();
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "INSERT INTO auth_user VALUES
              ('u1','One','u1@test.local',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user'),
              ('u2','Two','u2@test.local',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user');
             INSERT INTO auth_session VALUES
              ('s1','2099-01-01T00:00:00Z','tok1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'u1'),
              ('s2','2099-01-01T00:00:00Z','tok2','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'u2');",
        )
        .unwrap();
        let snap = Snapshot::from_connection(conn, false).unwrap();
        (snap, instance_id)
    }

    fn with_auth(
        req: axum::http::request::Builder,
        instance_id: &str,
        user_id: &str,
        session_id: &str,
    ) -> axum::http::request::Builder {
        req.extension(VerifiedIdentity {
            instance_id: instance_id.into(),
            user_id: user_id.into(),
        })
        .extension(AuthSession {
            instance_id: instance_id.into(),
            user_id: user_id.into(),
            session_id: session_id.into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            role: "user".into(),
        })
        .extension(User {
            id: user_id.into(),
            name: user_id.into(),
            email: format!("{user_id}@test.local"),
            role: "user".into(),
        })
    }

    #[tokio::test]
    async fn retired_plugins_match_contract() {
        let (snap, instance_id) = setup();
        let app = router_with_config(LegacyConfig::default()).with_state(snap);

        // Plugin routes require X-Expected-User -> 401 without, 410 with.
        let p_no_hdr = app
            .clone()
            .oneshot(
                with_auth(
                    Request::get("/api/light-apps/plugins/mcp"),
                    &instance_id,
                    "u1",
                    "s1",
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(p_no_hdr.status(), StatusCode::UNAUTHORIZED);

        for (method, path) in [
            ("GET", "/api/light-apps/plugins/mcp"),
            ("POST", "/api/light-apps/plugins/approve"),
            ("POST", "/api/light-apps/plugins/run"),
        ] {
            let resp = app
                .clone()
                .oneshot(
                    with_auth(
                        Request::builder()
                            .method(method)
                            .uri(path)
                            .header("X-Expected-User", "u1"),
                        &instance_id,
                        "u1",
                        "s1",
                    )
                    .body(Body::empty())
                    .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::GONE);
            assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store");
            let body: Value =
                serde_json::from_slice(&to_bytes(resp.into_body(), 4096).await.unwrap()).unwrap();
            assert!(
                body["error"]
                    .as_str()
                    .unwrap()
                    .contains("实例已停用外部插件")
            );
        }
    }

    #[tokio::test]
    async fn realtime_token_and_tools_status_match_contract() {
        let (snap, instance_id) = setup();

        // Without secret configured -> 503
        let app_no_secret = router_with_config(LegacyConfig::default()).with_state(snap.clone());
        let unconf = app_no_secret
            .clone()
            .oneshot(
                with_auth(
                    Request::get("/api/realtime/token"),
                    &instance_id,
                    "u1",
                    "s1",
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unconf.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(unconf.headers()[header::CACHE_CONTROL], "no-store");

        // With secret configured -> valid HS256 JWT
        let secret = "super-secret-centrifugo-key-for-tests-1234";
        let app = router_with_config(LegacyConfig {
            centrifugo_secret: Some(secret.into()),
        })
        .with_state(snap);
        let resp = app
            .clone()
            .oneshot(
                with_auth(
                    Request::get("/api/realtime/token"),
                    &instance_id,
                    "u1",
                    "s1",
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store");
        let body: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), 4096).await.unwrap()).unwrap();
        let token = body["token"].as_str().unwrap();
        let parts: Vec<&str> = token.split('.').collect();
        assert_eq!(parts.len(), 3);
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("{}.{}", parts[0], parts[1]).as_bytes());
        assert_eq!(
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()),
            parts[2]
        );
        let claims: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
        assert_eq!(claims["sub"], "u1");
        assert_eq!(claims["info"]["device"], "s1");

        // GET /api/tools/status -> ADR 0023 device execution response
        let status = app
            .oneshot(
                with_auth(Request::get("/api/tools/status"), &instance_id, "u1", "s1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(status.status(), StatusCode::OK);
        assert_eq!(status.headers()[header::CACHE_CONTROL], "private, no-store");
        let sjson: Value =
            serde_json::from_slice(&to_bytes(status.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(
            sjson,
            json!({
                "execution": "device",
                "searchProviders": [],
                "mcpTools": [],
                "mcpStatus": "disabled"
            })
        );
    }
}
