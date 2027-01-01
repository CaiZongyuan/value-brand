//! Batch F retired plugin/function compatibility routes, legacy Centrifugo token, and tools status.
//! Exact parity with:
//! - `packages/light-apps/widgets/plugin-routes.ts`
//! - `packages/light-apps/projects/function-routes.ts` & `tests/project-functions.jsonl`
//! - `packages/auth/sync.ts` (`/api/realtime/token`)
//! - `packages/files/index.ts` (`/api/tools/status`)
use std::{
    env,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, RawQuery, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use hmac::{Hmac, KeyInit, Mac};
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::task::spawn_blocking;
use uuid::Uuid;

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};

const PLUGIN_RETIRED_MSG: &str =
    "实例已停用外部插件。请更新客户端，在「应用 → 本机插件」使用网页或重新连接 MCP。";
const FUNCTION_RETIRED_MSG: &str =
    "服务器函数已停用，请升级客户端并在管理应用中核对旧数据";
const FUNCTION_CONFLICT_MSG: &str = "函数数据或请求已变更，请核对后重试";
const FUNCTION_BODY_LIMIT: usize = 896 * 1024;
const MAX_SOURCE_BYTES: usize = 128 * 1024;
const CENTRIFUGO_TOKEN_LIFETIME_SECS: i64 = 60;

#[derive(Clone, Default)]
pub struct LegacyConfig {
    /// Override for `CENTRIFUGO_TOKEN_SECRET` (reads env var when `None`).
    pub centrifugo_secret: Option<String>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn valid_project_id(id: &str) -> bool {
    (1..=160).contains(&id.len())
        && id != "."
        && id != ".."
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'.' | b'-'))
}

fn valid_function_name(name: &str) -> bool {
    let units = name.encode_utf16().count();
    (1..=128).contains(&units) && !name.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn require_expected_user(headers: &HeaderMap, user_id: &str) -> Result<(), ApiError> {
    let expected = headers
        .get("x-expected-user")
        .and_then(|v| v.to_str().ok());
    if expected != Some(user_id) {
        return Err(UNAUTHORIZED);
    }
    Ok(())
}

fn parse_query_param(query: Option<&str>, target: &str) -> Option<String> {
    form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .find(|(k, _)| k == target)
        .map(|(_, v)| v.into_owned())
}

fn verify_function_access(
    tx: &Transaction<'_>,
    state: &Snapshot,
    session: &AuthSession,
    user: &User,
    headers: &HeaderMap,
    query: Option<&str>,
    legacy: bool,
) -> Result<(), ApiError> {
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(UNAUTHORIZED);
    }
    require_expected_user(headers, &user.id)?;
    let live = tx
        .prepare_cached(
            "SELECT 1 FROM auth_session WHERE id=? AND userId=? AND julianday(expiresAt)>julianday('now')",
        )?
        .exists([&session.session_id, &user.id])?;
    if !live {
        return Err(UNAUTHORIZED);
    }
    let q_instance = parse_query_param(query, "instance");
    if (!legacy || q_instance.is_some()) && q_instance.as_deref() != Some(state.instance_id.as_str())
    {
        return Err(ApiError(StatusCode::CONFLICT, "实例已变更，请重新登录"));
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

// ---------- Retired Project Functions ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FunctionRunInput {
    project_id: String,
    name: String,
    source: String,
    input: Value,
    request_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredReceipt {
    request_id: String,
    digest: String,
    result: Value,
}

fn read_inventory(
    tx: &Transaction<'_>,
    owner: &str,
    project_id: &str,
) -> Result<(String, Vec<Value>), ApiError> {
    let job_expires: Option<i64> = tx
        .query_row(
            "SELECT expiresAt FROM light_project_function_job WHERE ownerId=? AND projectId=?",
            params![owner, project_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(exp) = job_expires {
        if exp > now_ms() {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "旧版函数仍在执行，请稍后核对回执",
            ));
        }
        tx.execute(
            "DELETE FROM light_project_function_job WHERE ownerId=? AND projectId=?",
            params![owner, project_id],
        )?;
    }
    let mut stmt = tx.prepare(
        "SELECT name, revision, state, receipts FROM light_project_functions
         WHERE ownerId=? AND projectId=? ORDER BY name",
    )?;
    let raw_rows: Vec<(String, String, String, String)> = stmt
        .query_map(params![owner, project_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?;

    let hash_rows: Vec<Value> = raw_rows
        .iter()
        .map(|(name, revision, state, receipts)| {
            json!({
                "name": name,
                "revision": revision,
                "state": state,
                "receipts": receipts,
            })
        })
        .collect();
    let version = sha256_hex(
        serde_json::to_string(&hash_rows)
            .map_err(|_| INTERNAL_ERROR)?
            .as_bytes(),
    );
    let functions: Vec<Value> = raw_rows
        .into_iter()
        .map(|(name, _, state, receipts)| {
            Ok(json!({
                "name": name,
                "state": serde_json::from_str::<Value>(&state).unwrap_or(Value::Null),
                "receipts": serde_json::from_str::<Value>(&receipts).unwrap_or(json!([])),
            }))
        })
        .collect::<Result<_, ApiError>>()?;
    Ok((version, functions))
}

async fn run_function(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Result<Response, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    // Check access before parsing body so missing X-Expected-User returns 401 first
    // (matching `tests/project-functions.jsonl` step 6).
    let state_pre = state.clone();
    let session_pre = session.clone();
    let user_pre = user.clone();
    let headers_pre = headers.clone();
    let query_pre = query.clone();
    spawn_blocking(move || -> Result<(), ApiError> {
        let mut db = state_pre.read_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Deferred)?;
        verify_function_access(
            &tx,
            &state_pre,
            &session_pre,
            &user_pre,
            &headers_pre,
            query_pre.as_deref(),
            true,
        )?;
        Ok(())
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    const BAD: ApiError = ApiError(StatusCode::BAD_REQUEST, "请检查函数请求参数");
    let parsed: FunctionRunInput = serde_json::from_slice(&body).map_err(|_| BAD)?;
    if !valid_project_id(&parsed.project_id)
        || !valid_function_name(&parsed.name)
        || Uuid::parse_str(&parsed.request_id).is_err()
        || parsed.request_id != parsed.request_id.to_ascii_lowercase()
    {
        return Err(BAD);
    }
    if parsed.source.len() > MAX_SOURCE_BYTES {
        return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "函数源码超过 128 KiB"));
    }
    if parsed.source.trim().is_empty() || parsed.source.contains('\0') {
        return Err(ApiError(StatusCode::BAD_REQUEST, "函数源码无效"));
    }
    let input_text = serde_json::to_string(&json!({ "input": parsed.input }))
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "函数参数无效"))?;
    let digest = sha256_hex(
        serde_json::to_string(&json!([parsed.source, input_text]))
            .map_err(|_| INTERNAL_ERROR)?
            .as_bytes(),
    );

    let result = spawn_blocking(move || -> Result<Value, ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        verify_function_access(
            &tx,
            &state,
            &session,
            &user,
            &headers,
            query.as_deref(),
            true,
        )?;
        let receipts_raw: Option<String> = tx
            .query_row(
                "SELECT receipts FROM light_project_functions WHERE ownerId=? AND projectId=? AND name=?",
                params![&user.id, &parsed.project_id, &parsed.name],
                |row| row.get(0),
            )
            .optional()?;
        let receipts: Vec<StoredReceipt> = receipts_raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        let Some(prior) = receipts
            .into_iter()
            .find(|r| r.request_id == parsed.request_id)
        else {
            return Err(ApiError(StatusCode::GONE, FUNCTION_RETIRED_MSG));
        };
        if prior.digest != digest {
            return Err(ApiError(StatusCode::CONFLICT, FUNCTION_CONFLICT_MSG));
        }
        tx.commit()?;
        Ok(prior.result)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    Ok((
        StatusCode::OK,
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(json!({ "result": result })),
    )
        .into_response())
}

async fn get_function_inventory(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    RawQuery(query): RawQuery,
) -> Result<Response, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    if !valid_project_id(&project_id) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "工程编号无效"));
    }
    let (version, functions) = spawn_blocking(move || -> Result<(String, Vec<Value>), ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        verify_function_access(
            &tx,
            &state,
            &session,
            &user,
            &headers,
            query.as_deref(),
            false,
        )?;
        let inv = read_inventory(&tx, &user.id, &project_id)?;
        tx.commit()?;
        Ok(inv)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    Ok((
        StatusCode::OK,
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(json!({ "version": version, "functions": functions })),
    )
        .into_response())
}

async fn delete_function_inventory(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    RawQuery(query): RawQuery,
) -> Result<Response, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    if !valid_project_id(&project_id) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "工程编号无效"));
    }
    spawn_blocking(move || -> Result<(), ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        verify_function_access(
            &tx,
            &state,
            &session,
            &user,
            &headers,
            query.as_deref(),
            true,
        )?;
        let (version, functions) = read_inventory(&tx, &user.id, &project_id)?;
        let expected = parse_query_param(query.as_deref(), "version");
        let has_instance = parse_query_param(query.as_deref(), "instance").is_some();
        if (expected.is_some() || has_instance)
            && !functions.is_empty()
            && expected.as_deref() != Some(version.as_str())
        {
            return Err(ApiError(StatusCode::CONFLICT, FUNCTION_CONFLICT_MSG));
        }
        tx.execute(
            "DELETE FROM light_project_functions WHERE ownerId=? AND projectId=?",
            params![&user.id, &project_id],
        )?;
        tx.commit()?;
        Ok(())
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    Ok((
        StatusCode::NO_CONTENT,
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
    )
        .into_response())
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
        .route(
            "/api/light-apps/functions/run",
            post(run_function).layer(DefaultBodyLimit::max(FUNCTION_BODY_LIMIT)),
        )
        .route(
            "/api/light-apps/functions/{projectId}",
            get(get_function_inventory).delete(delete_function_inventory),
        )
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
    async fn retired_plugins_and_functions_match_project_functions_jsonl_contract() {
        let (snap, instance_id) = setup();
        let app = router_with_config(LegacyConfig::default()).with_state(snap);

        // Plugin routes require X-Expected-User -> 401 without, 410 with.
        let p_no_hdr = app
            .clone()
            .oneshot(
                with_auth(Request::get("/api/light-apps/plugins/mcp"), &instance_id, "u1", "s1")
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
            assert!(body["error"].as_str().unwrap().contains("实例已停用外部插件"));
        }

        // Functions run: missing X-Expected-User -> 401 (project-functions.jsonl line 6)
        let fn_body = json!({
            "projectId": "trip",
            "name": "count",
            "source": "function handle(input, db) { return 1 }",
            "input": null,
            "requestId": "a96e0b04-f756-4ab9-a207-10c12a6d0a01"
        });
        let f_401 = app
            .clone()
            .oneshot(
                with_auth(
                    Request::post("/api/light-apps/functions/run")
                        .header(header::CONTENT_TYPE, "application/json"),
                    &instance_id,
                    "u1",
                    "s1",
                )
                .body(Body::from(fn_body.to_string()))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(f_401.status(), StatusCode::UNAUTHORIZED);

        // Functions run: extra unknown field ownerId -> 400 (project-functions.jsonl line 7)
        let mut bad_body = fn_body.clone();
        bad_body["ownerId"] = json!("other");
        let f_400 = app
            .clone()
            .oneshot(
                with_auth(
                    Request::post("/api/light-apps/functions/run")
                        .header("X-Expected-User", "u1")
                        .header(header::CONTENT_TYPE, "application/json"),
                    &instance_id,
                    "u1",
                    "s1",
                )
                .body(Body::from(bad_body.to_string()))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(f_400.status(), StatusCode::BAD_REQUEST);

        // Functions run: valid request -> 410 Gone (project-functions.jsonl line 8)
        let f_410 = app
            .clone()
            .oneshot(
                with_auth(
                    Request::post("/api/light-apps/functions/run")
                        .header("X-Expected-User", "u1")
                        .header(header::CONTENT_TYPE, "application/json"),
                    &instance_id,
                    "u1",
                    "s1",
                )
                .body(Body::from(fn_body.to_string()))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(f_410.status(), StatusCode::GONE);
        let err_json: Value =
            serde_json::from_slice(&to_bytes(f_410.into_body(), 4096).await.unwrap()).unwrap();
        assert!(err_json["error"].as_str().unwrap().contains("服务器函数已停用"));

        // GET /api/light-apps/functions/trip?instance=... -> 200 (project-functions.jsonl line 9)
        let inv = app
            .clone()
            .oneshot(
                with_auth(
                    Request::get(format!("/api/light-apps/functions/trip?instance={instance_id}"))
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
        assert_eq!(inv.status(), StatusCode::OK);
        let inv_json: Value =
            serde_json::from_slice(&to_bytes(inv.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(inv_json["functions"], json!([]));
        assert_eq!(inv_json["version"].as_str().unwrap().len(), 64);

        // DELETE /api/light-apps/functions/trip -> 204 idempotent (lines 26-27)
        for _ in 0..2 {
            let del = app
                .clone()
                .oneshot(
                    with_auth(
                        Request::delete("/api/light-apps/functions/trip")
                            .header("X-Expected-User", "u2"),
                        &instance_id,
                        "u2",
                        "s2",
                    )
                    .body(Body::empty())
                    .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(del.status(), StatusCode::NO_CONTENT);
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
                with_auth(Request::get("/api/realtime/token"), &instance_id, "u1", "s1")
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
                with_auth(Request::get("/api/realtime/token"), &instance_id, "u1", "s1")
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
