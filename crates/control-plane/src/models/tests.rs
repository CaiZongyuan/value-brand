use std::{
    collections::HashMap,
    process::Command,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    body::Body,
    extract::{Path as AxumPath, RawQuery, State as AxumState},
    http::{HeaderMap, HeaderValue, Request, StatusCode, header::CONTENT_TYPE},
    response::IntoResponse,
    routing::{delete, get, post},
};
use rusqlite::params;
use serde_json::{Value, json};
use tempfile::tempdir;
use tokio::{net::TcpListener, sync::watch};
use tower::ServiceExt;
use uuid::Uuid;

use super::{
    BillingSubject, ModelCost, ModelEnvConfig, ModelRuntime, RawUsage, billed_micros,
    charge_micros, logical_call, logical_run, now_ms, pending_calls, period_utc,
    reconcile_run_usage, reject_call, reserve_call, review_call, router_with_runtime, run_totals,
    settle_call, spawn_catalog_poller,
    vault::{
        NewApiSecrets, direct_channel_aad, load_or_create_channel_key, new_api_aad,
        open_direct_credential, open_new_api_secrets, parse_hex_key, seal_direct_credential,
        seal_new_api_secrets, seal_raw_with_iv,
    },
};
use crate::{
    AuthSession, Snapshot, VerifiedIdentity,
    membership::{self, CatalogProvider},
    migrations::{self, InitOptions},
};

fn test_db() -> (tempfile::TempDir, Snapshot) {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("app.sqlite");
    migrations::initialize_with_options(
        &db_path,
        InitOptions {
            production: false,
            seed_demo: true,
            bootstrap_file: None,
        },
    )
    .unwrap();
    let state = Snapshot::writable(&db_path, true).unwrap();
    (dir, state)
}

fn create_session(state: &Snapshot, email: &str) -> (String, AuthSession) {
    let db = state.write_connection().unwrap();
    let (user_id, role): (String, String) = db
        .query_row(
            "SELECT id, role FROM auth_user WHERE email=?1",
            [email],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    let session_id = Uuid::new_v4().to_string();
    let token = Uuid::new_v4().to_string();
    let now = "2026-01-01T00:00:00.000Z";
    let expires = "2099-01-01T00:00:00.000Z";
    db.execute(
        "INSERT INTO auth_session(id, expiresAt, token, createdAt, updatedAt, userId)
         VALUES (?1, ?2, ?3, ?4, ?4, ?5)",
        params![&session_id, expires, &token, now, &user_id],
    )
    .unwrap();
    let session = AuthSession {
        instance_id: state.instance_id.clone(),
        user_id: user_id.clone(),
        session_id,
        expires_at: expires.into(),
        role,
    };
    (user_id, session)
}

async fn send_req(
    app: &Router,
    method: &str,
    path: &str,
    session: Option<&AuthSession>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(path);
    let body_bytes = match body {
        Some(v) => {
            builder = builder.header(CONTENT_TYPE, "application/json");
            Body::from(serde_json::to_vec(&v).unwrap())
        }
        None => Body::empty(),
    };
    let mut req = builder.body(body_bytes).unwrap();
    if let Some(s) = session {
        req.extensions_mut().insert(VerifiedIdentity {
            instance_id: s.instance_id.clone(),
            user_id: s.user_id.clone(),
        });
        req.extensions_mut().insert(s.clone());
    }
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let val = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, val)
}

// ============================================================================
// 1. AES-256-GCM Vault Parity with Node.js `node:crypto`
// ============================================================================

#[test]
fn vault_aes_256_gcm_roundtrip_aad_binding_and_node_crypto_parity() {
    let dir = tempdir().unwrap();
    let key = load_or_create_channel_key(Some(dir.path()), true).unwrap();
    let reloaded = load_or_create_channel_key(Some(dir.path()), false).unwrap();
    assert_eq!(key, reloaded);

    let id = Uuid::new_v4().to_string();
    let api = "openai-completions";
    let base_url = "https://api.example.com/v1";
    let secret = "sk-live-secret-1234567890abcdef";
    let sealed = seal_direct_credential(&key, &id, api, base_url, secret).unwrap();
    assert_eq!(sealed.len(), 12 + secret.len() + 16);

    let opened = open_direct_credential(&key, &id, api, base_url, &sealed).unwrap();
    assert_eq!(opened, secret);

    // Tampering with AAD (baseUrl/api/id) MUST fail authentication!
    assert!(
        open_direct_credential(&key, &id, api, "https://evil.example.com/v1", &sealed).is_err()
    );
    assert!(open_direct_credential(&key, &id, "anthropic-messages", base_url, &sealed).is_err());

    // New API secrets vault + key rotation
    let key1 = parse_hex_key(&"a1".repeat(32)).unwrap();
    let key2 = parse_hex_key(&"b2".repeat(32)).unwrap();
    let orig_secrets = NewApiSecrets {
        password: "pw-secret-xyz".into(),
        api_key: Some("sk-gateway-key-0000111122223333".into()),
    };
    let blob = seal_new_api_secrets(
        &[key1],
        "http://127.0.0.1:3000",
        r#"["user","u1"]"#,
        "vb1234",
        &orig_secrets,
    )
    .unwrap();
    // Rotation: new primary key2, previous key1 -> decrypts cleanly!
    let opened_rot = open_new_api_secrets(
        &[key2, key1],
        "http://127.0.0.1:3000",
        r#"["user","u1"]"#,
        "vb1234",
        &blob,
    )
    .unwrap();
    assert_eq!(opened_rot, orig_secrets);
    // Wrong key only fails
    assert!(
        open_new_api_secrets(
            &[key2],
            "http://127.0.0.1:3000",
            r#"["user","u1"]"#,
            "vb1234",
            &blob
        )
        .is_err()
    );

    // Cross-verify byte-for-byte wire format with Node.js `node:crypto` (`channels.ts` & `secrets.ts`)!
    let fixed_iv = [1u8, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    let aad = direct_channel_aad(&id, api, base_url);
    let rust_blob = seal_raw_with_iv(&key, &fixed_iv, &aad, secret.as_bytes()).unwrap();
    let new_api_ctx = new_api_aad("http://127.0.0.1:3000", r#"["user","u1"]"#, "vb1234");
    let rust_new_api_blob = seal_raw_with_iv(
        &key1,
        &fixed_iv,
        &new_api_ctx,
        serde_json::to_vec(&orig_secrets).unwrap().as_slice(),
    )
    .unwrap();

    let script = r#"
      const crypto = require('node:crypto');
      const [keyHex, ivHex, id, api, baseUrl, secret, rustHex, naKeyHex, naBlobHex] = process.argv.slice(1);
      const key = Buffer.from(keyHex, 'hex');
      const iv = Buffer.from(ivHex, 'hex');
      const aad = Buffer.from(JSON.stringify([id, api, baseUrl]));
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      c.setAAD(aad);
      const nodeBlob = Buffer.concat([iv, c.update(secret, 'utf8'), c.final(), c.getAuthTag()]);
      if (nodeBlob.toString('hex') !== rustHex) {
        console.error('MISMATCH direct:', nodeBlob.toString('hex'), rustHex);
        process.exit(2);
      }
      const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(naKeyHex, 'hex'), Buffer.from(naBlobHex, 'hex').subarray(0, 12));
      d.setAAD(Buffer.from(JSON.stringify(['http://127.0.0.1:3000', '["user","u1"]', 'vb1234'])));
      const buf = Buffer.from(naBlobHex, 'hex');
      d.setAuthTag(buf.subarray(-16));
      const dec = JSON.parse(Buffer.concat([d.update(buf.subarray(12, -16)), d.final()]).toString('utf8'));
      if (dec.password !== 'pw-secret-xyz' || dec.apiKey !== 'sk-gateway-key-0000111122223333') {
        console.error('MISMATCH new-api:', dec);
        process.exit(3);
      }
      process.stdout.write('OK');
    "#;
    let out = Command::new("node")
        .args([
            "-e",
            script,
            &hex::encode(key),
            &hex::encode(fixed_iv),
            &id,
            api,
            base_url,
            secret,
            &hex::encode(&rust_blob),
            &hex::encode(key1),
            &hex::encode(&rust_new_api_blob),
        ])
        .output()
        .expect("node binary available for AES-256-GCM cross-check");
    assert!(
        out.status.success(),
        "node parity check failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&out.stdout), "OK");
}

// ============================================================================
// 2. Full `tests/agent-controls.jsonl` Flow
// ============================================================================

#[tokio::test]
async fn agent_controls_jsonl_flow_parity() {
    let (dir, state) = test_db();
    let (member_id, member_sess) = create_session(&state, "user1@example.test");
    let (_admin_id, admin_sess) = create_session(&state, "admin@example.test");

    let rt = ModelRuntime::open_with_config(
        &state,
        Some(dir.path().to_path_buf()),
        ModelEnvConfig::mock_default(),
        false,
    )
    .unwrap();
    let app = router_with_runtime(rt).with_state(state.clone());

    // 1. Unauthenticated -> 401
    let (st, _) = send_req(&app, "GET", "/api/agent/settings", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 2. Member settings -> 200 { enabled: true, mode: "mock" }
    let (st, body) = send_req(&app, "GET", "/api/agent/settings", Some(&member_sess), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["enabled"], true);
    assert_eq!(body["mode"], "mock");
    assert_eq!(body["model"], "faux-1");

    // 3. Member cannot view admin model accounts -> 403
    let (st, _) = send_req(
        &app,
        "GET",
        "/api/admin/model-accounts",
        Some(&member_sess),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 4. Member selecting unavailable model -> 403
    let (st, _) = send_req(
        &app,
        "POST",
        "/api/agent/settings",
        Some(&member_sess),
        Some(json!({ "model": "unavailable", "reasoning": "off" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 5. Member selecting faux-1 -> 200
    let (st, body) = send_req(
        &app,
        "POST",
        "/api/agent/settings",
        Some(&member_sess),
        Some(json!({ "model": "faux-1", "reasoning": "off" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["model"], "faux-1");

    // 6. Admin views model accounts -> 200
    let (st, body) = send_req(
        &app,
        "GET",
        "/api/admin/model-accounts",
        Some(&admin_sess),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["mode"], "mock");
    assert!(body["accounts"].as_array().unwrap().len() >= 3);

    // 7. Admin disables member with monthlyTokens: 0, version: 0, operationId: "policy-1" -> 200
    let update = json!({
        "enabled": false,
        "allowedModels": ["faux-1"],
        "monthlyTokens": 0,
        "version": 0,
        "operationId": "policy-1",
    });
    let (st, body) = send_req(
        &app,
        "POST",
        &format!("/api/admin/model-accounts/{member_id}"),
        Some(&admin_sess),
        Some(update.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["version"], 1);
    assert_eq!(body["enabled"], false);

    // 8. Exact replay of operationId "policy-1" -> 200 idempotent
    let (st, replay) = send_req(
        &app,
        "POST",
        &format!("/api/admin/model-accounts/{member_id}"),
        Some(&admin_sess),
        Some(update),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(replay["version"], 1);
    assert_eq!(replay["enabled"], false);

    // 9. Stale version with different operationId -> 409
    let (st, _) = send_req(
        &app,
        "POST",
        &format!("/api/admin/model-accounts/{member_id}"),
        Some(&admin_sess),
        Some(json!({
            "enabled": false,
            "allowedModels": ["faux-1"],
            "monthlyTokens": 0,
            "version": 0,
            "operationId": "stale",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // 10. Member sees disabled settings & monthlyTokens == 0; preference save rejected 403
    let (st, body) = send_req(&app, "GET", "/api/agent/settings", Some(&member_sess), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["enabled"], false);
    assert_eq!(body["monthlyTokens"], 0);

    let (st, _) = send_req(
        &app,
        "POST",
        "/api/agent/settings",
        Some(&member_sess),
        Some(json!({ "model": "faux-1", "reasoning": "off" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

// ============================================================================
// 3. Direct Multi-Channel CRUD, Key Rotation, Disable & Discovery
// ============================================================================

#[tokio::test]
async fn direct_multi_channel_crud_rotation_disable_and_discovery() {
    let (dir, state) = test_db();
    let (member_id, member_sess) = create_session(&state, "user1@example.test");
    let (_admin_id, admin_sess) = create_session(&state, "admin@example.test");

    // Local mock upstream models discovery server
    let mock_upstream = Router::new().route(
        "/v1/models",
        get(|headers: HeaderMap| async move {
            assert_eq!(
                headers.get("authorization").and_then(|v| v.to_str().ok()),
                Some("Bearer provider-secret-one")
            );
            Json(json!({
                "data": [
                    { "id": "chat-alpha" },
                    { "id": "provider-secret-one" },
                    { "id": "text-embedding-3-large" },
                    { "id": "chat-beta" }
                ]
            }))
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_upstream).await;
    });

    let env = ModelEnvConfig {
        model_gateway: Some("direct".into()),
        model_id: Some("fast".into()),
        model_catalog: Some(
            json!([{ "id": "fast", "cost": { "input": 2, "output": 5 } }]).to_string(),
        ),
        model_api_key: Some("env-key".into()),
        ..Default::default()
    };

    let rt =
        ModelRuntime::open_with_config(&state, Some(dir.path().to_path_buf()), env.clone(), false)
            .unwrap();
    let app = router_with_runtime(rt.clone()).with_state(state.clone());

    let ch1_id = Uuid::new_v4().to_string();
    let ch2_id = Uuid::new_v4().to_string();
    let ch1 = json!({
        "id": ch1_id,
        "version": 0,
        "name": "first",
        "enabled": true,
        "baseUrl": format!("http://{upstream_addr}"),
        "api": "openai-completions",
        "apiKey": "provider-secret-one",
        "models": [{ "id": "same", "cost": { "input": 1, "output": 2 } }],
    });
    let ch2 = json!({
        "id": ch2_id,
        "version": 0,
        "name": "second",
        "enabled": true,
        "baseUrl": "https://second.example.com/v1",
        "api": "openai-completions",
        "apiKey": "provider-secret-two",
        "models": [{ "id": "same", "cost": { "input": 4, "output": 8 } }],
    });

    // Member forbidden -> 403
    let (st, _) = send_req(
        &app,
        "POST",
        "/api/admin/model-channels",
        Some(&member_sess),
        Some(ch1.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Admin creates both channels
    let (st, _) = send_req(
        &app,
        "POST",
        "/api/admin/model-channels",
        Some(&admin_sess),
        Some(ch1.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_req(
        &app,
        "POST",
        "/api/admin/model-channels",
        Some(&admin_sess),
        Some(ch2.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Stale version conflict -> 409
    let (st, _) = send_req(
        &app,
        "POST",
        "/api/admin/model-channels",
        Some(&admin_sess),
        Some(ch2.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Changing baseUrl or api without apiKey -> 400
    let (st, _) = send_req(
        &app,
        "POST",
        "/api/admin/model-channels",
        Some(&admin_sess),
        Some(json!({
            "id": ch1_id,
            "version": 1,
            "name": "first",
            "enabled": true,
            "baseUrl": "https://other.example.com/v1",
            "api": "openai-completions",
            "models": [{ "id": "same" }],
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Discover upstream models using saved encrypted key (filters secret & embeddings!)
    let (st, discovered) = send_req(
        &app,
        "POST",
        "/api/admin/model-channels/models",
        Some(&admin_sess),
        Some(json!({
            "id": ch1_id,
            "version": 1,
            "api": "openai-completions",
            "baseUrl": format!("http://{upstream_addr}/v1"),
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(discovered["models"], json!(["chat-alpha", "chat-beta"]));

    // Check report has 3 distinct models & LiveCatalogProvider reflects them
    let (st, report) = send_req(
        &app,
        "GET",
        "/api/admin/model-accounts",
        Some(&admin_sess),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let models = report["models"].as_array().unwrap();
    assert_eq!(models.len(), 3);
    let model_a = models[1]["id"].as_str().unwrap().to_owned();
    let model_b = models[2]["id"].as_str().unwrap().to_owned();
    assert_ne!(model_a, model_b);
    assert_eq!(models[1]["label"], "first · same");
    assert_eq!(models[2]["label"], "second · same");
    assert!(rt.catalog_provider().catalog().unwrap().models.len() == 3);

    // Set default model to model_a
    let direct_ver = report["direct"]["version"].as_i64().unwrap();
    let (st, _) = send_req(
        &app,
        "POST",
        "/api/admin/model-channels/default",
        Some(&admin_sess),
        Some(json!({ "version": direct_ver, "model": &model_a })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Grant both models to member
    let (st, _) = send_req(
        &app,
        "POST",
        &format!("/api/admin/model-accounts/{member_id}"),
        Some(&admin_sess),
        Some(json!({
            "enabled": true,
            "version": 0,
            "operationId": "grant-both",
            "allowedModels": [&model_a, &model_b],
            "monthlyTokens": null,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Rotate key on channel 2 + update price -> reopen runtime from disk to prove persisted AES-GCM decrypts!
    let (st, _) = send_req(
        &app,
        "POST",
        "/api/admin/model-channels",
        Some(&admin_sess),
        Some(json!({
            "id": ch2_id,
            "version": 1,
            "name": "second",
            "enabled": true,
            "baseUrl": "https://second.example.com/v1",
            "api": "openai-completions",
            "apiKey": "provider-secret-rotated",
            "models": [{ "id": "same", "cost": { "input": 9, "output": 18 } }],
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let reopened =
        ModelRuntime::open_with_config(&state, Some(dir.path().to_path_buf()), env, false).unwrap();
    let reopened_cat = reopened.catalog().unwrap();
    assert_eq!(
        reopened_cat.channel_keys.get(&ch2_id).map(String::as_str),
        Some("provider-secret-rotated")
    );
    let reopened_app = router_with_runtime(reopened).with_state(state.clone());

    // Disable channel 2 -> disappears from user's models & selection returns 403
    let (st, _) = send_req(
        &reopened_app,
        "POST",
        "/api/admin/model-channels",
        Some(&admin_sess),
        Some(json!({
            "id": ch2_id,
            "version": 2,
            "name": "second",
            "enabled": false,
            "baseUrl": "https://second.example.com/v1",
            "api": "openai-completions",
            "models": [{ "id": "same", "cost": { "input": 9, "output": 18 } }],
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, settings) = send_req(
        &reopened_app,
        "GET",
        "/api/agent/settings",
        Some(&member_sess),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(settings["model"], model_a);
    assert_eq!(settings["models"].as_array().unwrap().len(), 1);

    let (st, _) = send_req(
        &reopened_app,
        "POST",
        "/api/agent/settings",
        Some(&member_sess),
        Some(json!({ "model": model_b, "reasoning": "off" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    server_task.abort();
}

// ============================================================================
// 4. New API Mock Server Sync, 7 Panel Routes, 2-Phase Op Replay & Shadow Accounts
// ============================================================================

#[derive(Default)]
struct MockNewApiState {
    next_user_id: i64,
    next_channel_id: i64,
    users: HashMap<i64, (String, String, i64)>, // id -> (username, password, quota)
    tokens: HashMap<i64, (i64, String, String)>, // user_id -> (token_id, models, key48)
    channels: HashMap<i64, Value>,
    model_prices: HashMap<String, f64>,
    adjust_logs: HashMap<String, (i64, String, i64)>, // request_id -> (user_id, action, quota)
    fail_next_adjust_after_applying: bool,
    sync_hits: usize,
}

async fn spawn_mock_new_api() -> (
    String,
    Arc<Mutex<MockNewApiState>>,
    tokio::task::JoinHandle<()>,
) {
    let mut initial = MockNewApiState {
        next_user_id: 100,
        next_channel_id: 10,
        ..Default::default()
    };
    initial.channels.insert(
        1,
        json!({
            "id": 1,
            "type": 1,
            "status": 1,
            "name": "OpenAI Main",
            "models": "gpt-4o-mini",
            "base_url": "https://api.openai.com",
            "group": "default",
            "channel_info": { "is_multi_key": false },
            "created_time": 1700000000,
        }),
    );
    initial.model_prices.insert("gpt-4o-mini".into(), 0.002);
    let shared = Arc::new(Mutex::new(initial));

    let app = Router::new()
        .route("/api/status", get(|| async { Json(json!({ "success": true, "data": { "quota_per_unit": 500_000 } })) }))
        .route("/api/pricing", get(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>| async move {
            let mut g = st.lock().unwrap();
            g.sync_hits += 1;
            let mut data = vec![json!({
                "model_name": "gpt-4o-mini",
                "enable_groups": ["default"],
                "supported_endpoint_types": ["openai"],
                "quota_type": 0,
                "model_ratio": 0.075,
                "completion_ratio": 4.0,
            })];
            for ch in g.channels.values() {
                if ch["status"] == 1 {
                    for m in ch["models"].as_str().unwrap_or("").split(',') {
                        if m != "gpt-4o-mini" && !m.is_empty() {
                            data.push(json!({
                                "model_name": m,
                                "enable_groups": ["default"],
                                "supported_endpoint_types": ["openai"],
                                "quota_type": 1,
                                "model_price": g.model_prices.get(m).copied().unwrap_or(0.01),
                            }));
                        }
                    }
                }
            }
            Json(json!({ "success": true, "group_ratio": { "default": 1.0 }, "data": data }))
        }))
        .route("/api/option/", get(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>| async move {
            let g = st.lock().unwrap();
            Json(json!({
                "success": true,
                "data": [{ "key": "ModelPrice", "value": serde_json::to_string(&g.model_prices).unwrap() }]
            }))
        }).put(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, Json(body): Json<Value>| async move {
            let mut g = st.lock().unwrap();
            let val: HashMap<String, f64> = serde_json::from_str(body["value"].as_str().unwrap()).unwrap();
            g.model_prices = val;
            Json(json!({ "success": true }))
        }))
        .route("/api/channel/", get(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>| async move {
            let g = st.lock().unwrap();
            let items: Vec<Value> = g.channels.values().cloned().collect();
            Json(json!({ "success": true, "data": { "page": 1, "total": items.len(), "items": items } }))
        }).post(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, Json(body): Json<Value>| async move {
            let mut g = st.lock().unwrap();
            let id = g.next_channel_id;
            g.next_channel_id += 1;
            let ch = &body["channel"];
            g.channels.insert(id, json!({
                "id": id,
                "type": ch["type"],
                "status": ch["status"],
                "name": ch["name"],
                "models": ch["models"],
                "base_url": ch["base_url"],
                "group": ch["group"],
                "remark": ch["remark"],
                "channel_info": { "is_multi_key": false },
                "created_time": 1700000001,
            }));
            Json(json!({ "success": true, "data": { "id": id } }))
        }))
        .route("/api/channel/fetch_models/{id}", get(|| async {
            Json(json!({ "success": true, "data": ["gpt-4o-mini", "gpt-5-mini", "text-embedding-3-small"] }))
        }))
        .route("/api/channel/{id}", get(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, AxumPath(id): AxumPath<i64>| async move {
            let g = st.lock().unwrap();
            Json(json!({ "success": true, "data": g.channels.get(&id).cloned().unwrap_or(Value::Null) }))
        }))
        .route("/api/user/search", get(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, RawQuery(q): RawQuery| async move {
            let g = st.lock().unwrap();
            let kw = form_urlencoded::parse(q.as_deref().unwrap_or_default().as_bytes())
                .find(|(k, _)| k == "keyword")
                .map(|(_, v)| v.into_owned())
                .unwrap_or_default();
            let cnt = g.users.values().filter(|(u, _, _)| u == &kw).count();
            Json(json!({ "success": true, "data": { "total": cnt } }))
        }))
        .route("/api/user/", post(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, Json(body): Json<Value>| async move {
            let mut g = st.lock().unwrap();
            let id = g.next_user_id;
            g.next_user_id += 1;
            g.users.insert(id, (body["username"].as_str().unwrap().into(), body["password"].as_str().unwrap().into(), 0));
            Json(json!({ "success": true, "data": { "id": id } }))
        }))
        .route("/api/user/login", post(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, Json(body): Json<Value>| async move {
            let g = st.lock().unwrap();
            let uname = body["username"].as_str().unwrap();
            let (id, (_, _, quota)) = g.users.iter().find(|(_, (u, _, _))| u == uname).unwrap();
            Json(json!({
                "success": true,
                "data": {
                    "access_token": format!("tok-{id}"),
                    "user": { "id": *id, "username": uname, "role": 1, "status": 1, "quota": *quota }
                }
            }))
        }))
        .route("/api/user/manage", post(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, Json(body): Json<Value>| async move {
            let mut g = st.lock().unwrap();
            let uid = body["id"].as_i64().unwrap();
            let val = body["value"].as_i64().unwrap();
            let add = body["mode"] == "add";
            if let Some(u) = g.users.get_mut(&uid) {
                u.2 += if add { val } else { -val };
            }
            let req_id = format!("{:023}ABCDEF0123456789", g.adjust_logs.len() + 1);
            let act = if add { "user.quota_add" } else { "user.quota_subtract" };
            g.adjust_logs.insert(req_id.clone(), (uid, act.into(), val));
            let fail = g.fail_next_adjust_after_applying;
            g.fail_next_adjust_after_applying = false;
            let mut resp = if fail {
                (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false }))).into_response()
            } else {
                (StatusCode::OK, Json(json!({ "success": true }))).into_response()
            };
            resp.headers_mut().insert("x-oneapi-request-id", HeaderValue::from_str(&req_id).unwrap());
            resp
        }))
        .route("/api/user/{id}", get(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, AxumPath(id): AxumPath<i64>| async move {
            let g = st.lock().unwrap();
            let (u, _, q) = g.users.get(&id).unwrap();
            Json(json!({ "success": true, "data": { "id": id, "username": u, "role": 1, "status": 1, "quota": *q } }))
        }))
        .route("/api/token/", get(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, headers: HeaderMap| async move {
            let g = st.lock().unwrap();
            let auth = headers.get("authorization").unwrap().to_str().unwrap();
            let uid: i64 = auth.strip_prefix("Bearer tok-").unwrap().parse().unwrap();
            let items: Vec<Value> = g.tokens.get(&uid).map(|(tid, models, _)| json!({
                "id": *tid, "user_id": uid, "name": "value-brand", "status": 1,
                "model_limits": models, "model_limits_enabled": true, "unlimited_quota": true, "expired_time": -1
            })).into_iter().collect();
            Json(json!({ "success": true, "data": { "total": items.len(), "items": items } }))
        }).post(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, headers: HeaderMap, Json(body): Json<Value>| async move {
            let mut g = st.lock().unwrap();
            let auth = headers.get("authorization").unwrap().to_str().unwrap();
            let uid: i64 = auth.strip_prefix("Bearer tok-").unwrap().parse().unwrap();
            let tid = uid * 10 + 1;
            let key48 = "a".repeat(48);
            g.tokens.insert(uid, (tid, body["model_limits"].as_str().unwrap().into(), key48));
            Json(json!({ "success": true }))
        }).put(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, headers: HeaderMap, Json(body): Json<Value>| async move {
            let mut g = st.lock().unwrap();
            let auth = headers.get("authorization").unwrap().to_str().unwrap();
            let uid: i64 = auth.strip_prefix("Bearer tok-").unwrap().parse().unwrap();
            if let Some(t) = g.tokens.get_mut(&uid) {
                t.1 = body["model_limits"].as_str().unwrap().into();
            }
            Json(json!({ "success": true }))
        }))
        .route("/api/token/{id}/key", post(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, headers: HeaderMap| async move {
            let g = st.lock().unwrap();
            let auth = headers.get("authorization").unwrap().to_str().unwrap();
            let uid: i64 = auth.strip_prefix("Bearer tok-").unwrap().parse().unwrap();
            let key48 = g.tokens.get(&uid).unwrap().2.clone();
            Json(json!({ "success": true, "data": { "key": key48 } }))
        }))
        .route("/api/token/{id}", delete(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, headers: HeaderMap| async move {
            let mut g = st.lock().unwrap();
            let auth = headers.get("authorization").unwrap().to_str().unwrap();
            let uid: i64 = auth.strip_prefix("Bearer tok-").unwrap().parse().unwrap();
            g.tokens.remove(&uid);
            Json(json!({ "success": true }))
        }))
        .route("/api/log/self", get(|AxumState(st): AxumState<Arc<Mutex<MockNewApiState>>>, RawQuery(q): RawQuery| async move {
            let g = st.lock().unwrap();
            let req_id = form_urlencoded::parse(q.as_deref().unwrap_or_default().as_bytes())
                .find(|(k, _)| k == "request_id")
                .map(|(_, v)| v.into_owned())
                .unwrap_or_default();
            if let Some((uid, act, quota)) = g.adjust_logs.get(&req_id) {
                let other = json!({ "op": { "action": act, "params": { "target_user_id": *uid, "quota": *quota } } }).to_string();
                Json(json!({ "success": true, "data": { "total": 1, "items": [{ "request_id": req_id, "type": 1, "user_id": *uid, "other": other }] } }))
            } else {
                Json(json!({ "success": true, "data": { "total": 0, "items": [] } }))
            }
        }))
        .with_state(shared.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), shared, handle)
}

#[tokio::test]
async fn new_api_mock_server_sync_all_7_routes_poller_and_2phase_saga_replay() {
    let (origin, mock_state, mock_handle) = spawn_mock_new_api().await;
    let (dir, state) = test_db();
    let (member_id, _member_sess) = create_session(&state, "user1@example.test");
    let (_admin_id, admin_sess) = create_session(&state, "admin@example.test");

    let env = ModelEnvConfig {
        model_gateway: Some("new-api".into()),
        new_api_url: Some(origin.clone()),
        new_api_admin_token: Some("admin-tok".into()),
        new_api_channel_token: Some("chan-tok".into()),
        new_api_pricing_token: Some("price-tok".into()),
        new_api_encryption_key: Some("11".repeat(32)),
        new_api_auto_sync: Some("1".into()),
        new_api_min_quota: Some("5".into()),
        ..Default::default()
    };

    let rt =
        ModelRuntime::open_with_config(&state, Some(dir.path().to_path_buf()), env, true).unwrap();
    let app = router_with_runtime(rt.clone()).with_state(state.clone());

    // 1. GET /api/admin/new-api -> syncs initial catalog & channels
    let (st, status) = send_req(&app, "GET", "/api/admin/new-api", Some(&admin_sess), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(status["canManage"], true);
    assert_eq!(status["canPrice"], true);
    assert_eq!(status["models"], json!(["gpt-4o-mini"]));
    assert_eq!(status["channels"].as_array().unwrap().len(), 1);
    let rev1 = status["channels"][0]["revision"]
        .as_str()
        .unwrap()
        .to_owned();

    // 2. POST /api/admin/new-api/upstream-models (by channel id & revision)
    let (st, up) = send_req(
        &app,
        "POST",
        "/api/admin/new-api/upstream-models",
        Some(&admin_sess),
        Some(json!({ "id": 1, "revision": rev1 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(up["models"], json!(["gpt-4o-mini", "gpt-5-mini"]));

    // 3. POST /api/admin/new-api/channels -> create new channel via 2-phase `new_api_channel_operations`
    let create_ch = json!({
        "operationId": "ch-op-1",
        "name": "Extra Channel",
        "provider": "openai",
        "baseUrl": "https://extra.example.com",
        "models": ["gpt-5-mini"],
        "enabled": true,
        "apiKey": "sk-upstream-key-12345678901234",
    });
    let (st, after_ch) = send_req(
        &app,
        "POST",
        "/api/admin/new-api/channels",
        Some(&admin_sess),
        Some(create_ch.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(after_ch["channels"].as_array().unwrap().len(), 2);
    assert_eq!(after_ch["models"], json!(["gpt-4o-mini", "gpt-5-mini"]));

    // Replay same operationId -> idempotent (does NOT create 3rd channel!)
    let (st, replayed_ch) = send_req(
        &app,
        "POST",
        "/api/admin/new-api/channels",
        Some(&admin_sess),
        Some(create_ch),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(replayed_ch["channels"].as_array().unwrap().len(), 2);

    // 4. GET & POST /api/admin/new-api/price (with CAS conflict check)
    let (st, price) = send_req(
        &app,
        "GET",
        "/api/admin/new-api/price?model=gpt-4o-mini",
        Some(&admin_sess),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(price["priceUsd"], 0.002);

    let (st, _) = send_req(
        &app,
        "POST",
        "/api/admin/new-api/price",
        Some(&admin_sess),
        Some(json!({ "model": "gpt-4o-mini", "previous": 0.999, "priceUsd": 0.005 })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, _) = send_req(
        &app,
        "POST",
        "/api/admin/new-api/price",
        Some(&admin_sess),
        Some(json!({ "model": "gpt-4o-mini", "previous": 0.002, "priceUsd": 0.005 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 5. POST /api/admin/new-api/settings -> set preferred defaultModel
    let (st, set_resp) = send_req(
        &app,
        "POST",
        "/api/admin/new-api/settings",
        Some(&admin_sess),
        Some(json!({ "defaultModel": "gpt-5-mini", "autoSync": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(set_resp["defaultModel"], "gpt-5-mini");

    // 6. POST /api/admin/new-api/sync
    let (st, sync_resp) = send_req(
        &app,
        "POST",
        "/api/admin/new-api/sync",
        Some(&admin_sess),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(sync_resp["lastSyncAt"].as_i64().is_some());

    // 7. Background catalog poller fires automatically & shuts down cleanly
    let hits_before = mock_state.lock().unwrap().sync_hits;
    let (shut_tx, shut_rx) = watch::channel(false);
    let poller = spawn_catalog_poller(
        rt.new_api_panel().unwrap(),
        state.clone(),
        Duration::from_millis(50),
        shut_rx,
    );
    tokio::time::sleep(Duration::from_millis(120)).await;
    let _ = shut_tx.send(true);
    let _ = poller.await;
    assert!(mock_state.lock().unwrap().sync_hits > hits_before);

    // 8. Shadow account 2-phase `new_api_operations` saga + torn quota-adjustment recovery!
    let gw = rt.new_api_gateway().unwrap();
    let subj = BillingSubject::user(&member_id, "user");
    mock_state.lock().unwrap().fail_next_adjust_after_applying = true;

    // First configure attempt: quota adjustment applies on gateway, returns 500 with X-Oneapi-Request-Id!
    let first_err = gw
        .configure(&state, &subj, "gw-op-1", true, &["gpt-4o-mini".into()], 250)
        .await;
    assert!(first_err.is_err());

    // Verify operation is stuck in `adjusting` with persisted `request_id`, NOT double-applied!
    let phase: String = state
        .read_connection()
        .unwrap()
        .query_row(
            "SELECT phase FROM new_api_operations WHERE operation_id='gw-op-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(phase, "adjusting");

    // Replaying exact same operation confirms adjustment via `/api/log/self` WITHOUT adding quota twice!
    gw.configure(&state, &subj, "gw-op-1", true, &["gpt-4o-mini".into()], 250)
        .await
        .unwrap();
    assert_eq!(gw.balance(&state, &subj).await, Some(250));

    // prepare_call decrypts shadow account API key from `new_api_accounts.secrets`!
    let creds = gw
        .prepare_call(&state, &subj, "gpt-4o-mini", 5, None)
        .await
        .unwrap()
        .expect("sufficient quota");
    assert!(creds.api_key.starts_with("sk-"));
    assert_eq!(creds.base_url, format!("{origin}/v1"));

    mock_handle.abort();
}

// ============================================================================
// 5. Metering, Settlement, Unknown-Cost Reconciliation & Daily/Monthly Caps
// ============================================================================

#[test]
fn metering_reservation_settlement_unknown_cost_reconciliation_and_daily_caps() {
    let (_dir, state) = test_db();
    let (member_id, _) = create_session(&state, "user1@example.test");
    let (admin_id, _) = create_session(&state, "admin@example.test");

    let env = ModelEnvConfig {
        model_gateway: Some("direct".into()),
        model_id: Some("chat".into()),
        model_catalog: Some(
            json!([{ "id": "chat", "cost": { "input": 1.0, "output": 4.0, "cacheRead": 0.5 } }])
                .to_string(),
        ),
        ..Default::default()
    };
    let rt = ModelRuntime::open_with_config(&state, None, env, false).unwrap();
    let subj = BillingSubject::user(&member_id, "user");

    // Verify logical_run / logical_call / billed_micros math
    assert_eq!(logical_run("plan:abc:retry:2"), "plan:abc");
    assert_eq!(logical_run("plan:abc:refresh:9"), "plan:abc");
    assert_eq!(logical_run("chat:123"), "chat:123");
    assert_eq!(
        logical_call("plan:abc:retry:1", &member_id, "t1"),
        logical_call("plan:abc:retry:2", &member_id, "t1")
    );
    assert_eq!(billed_micros(9.0, Some(500_000)), 10);

    // Configure monthlyBudgetMicros = 100
    {
        let db = state.write_connection().unwrap();
        db.execute(
            "INSERT OR REPLACE INTO agent_policies(subject, policy) VALUES (?1, ?2)",
            params![
                &member_id,
                json!({
                    "enabled": true,
                    "allowedModels": ["chat"],
                    "monthlyTokens": null,
                    "monthlyBudgetMicros": 100,
                    "version": 1,
                })
                .to_string()
            ],
        )
        .unwrap();
    }

    let now = now_ms();
    let mut cat = rt.catalog().unwrap();
    let mut db = state.write_connection().unwrap();

    // Reserve with input_bound=20, budget=100 -> base=20, remaining=80, output=4 -> max_tokens=20
    let r1 = reserve_call(
        &mut db, &cat, "run-1", &subj, "chat", "one", 20, 1000, 1, now,
    )
    .unwrap();
    assert_eq!(r1.max_tokens, 20);
    // Second concurrent call exceeds remaining 0 micros -> 429 quota_exhausted
    let err =
        reserve_call(&mut db, &cat, "run-1", &subj, "chat", "two", 2, 10, 1, now).unwrap_err();
    assert_eq!(err.code, "quota_exhausted");
    assert_eq!(err.status, StatusCode::TOO_MANY_REQUESTS);

    // Raise live catalog input price to 2.0 BEFORE settling r1: r1 MUST keep its fixed snapshot price (1.0)!
    cat.models[0].cost.as_mut().unwrap().input = 2.0;

    // Settle r1 with usage: 10*1 + 5*4 + 6*0.5 = 33 micros (idempotent double settle!)
    let counts = RawUsage {
        input: 10,
        output: 5,
        cache_read: 6,
        cache_write: 0,
        total_tokens: 21,
        provider_cost_usd: None,
        cost_from_provider: false,
    };
    assert_eq!(
        charge_micros(
            Some(r#"{"input":1.0,"output":4.0,"cacheRead":0.5}"#),
            &counts
        ),
        Some(33)
    );
    assert!(
        settle_call(&db, r1.id, "run-1", Some(&counts), None, true)
            .unwrap()
            .is_none()
    );
    assert!(
        settle_call(&db, r1.id, "run-1", Some(&counts), None, true)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        run_totals(&db, "run-1", false).unwrap().cost_micros,
        Some(33)
    );

    // Reserve & reject on HTTP 429 with new input price=2.0 -> base=40, remaining=67 -> max_tokens=6!
    let r2 = reserve_call(&mut db, &cat, "run-1", &subj, "chat", "two", 20, 10, 1, now).unwrap();
    assert_eq!(r2.max_tokens, 6);
    assert!(
        settle_call(&db, r2.id, "run-1", None, Some(429), false)
            .unwrap()
            .is_none()
    );

    // Reserve & lose response -> transitions to `unknown` (`费用待核对`)
    let r3 = reserve_call(&mut db, &cat, "run-1", &subj, "chat", "two", 20, 10, 1, now).unwrap();
    assert_eq!(
        settle_call(&db, r3.id, "run-1", None, None, false).unwrap(),
        Some("unknown")
    );

    // Retrying same logical call while `unknown` MUST fail with `settlement_unknown` (409)!
    let dup =
        reserve_call(&mut db, &cat, "run-1", &subj, "chat", "two", 20, 10, 1, now).unwrap_err();
    assert_eq!(dup.code, "settlement_unknown");
    assert_eq!(dup.status, StatusCode::CONFLICT);

    // Pending calls reports r3
    let pending = pending_calls(&db).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].attempt_id, r3.attempt_id);

    // Reconcile from cumulative Pi run usage (total input 26, output 7, total 33 -> diff input 10, output 2 -> 18? wait: known input was 16, output 5 -> diff input=10? 26-16=10, 7-5=2 -> 10*1+2*4=18; Wait: in meter.test.ts input was 10+6=16 -> 26-16=10 -> 10*1+2*4=18; wait: 33+28=61 in meter.test.ts? Let's verify exact math!)
    reconcile_run_usage(&db, "run-1", Some(26), Some(7), Some(33)).unwrap();
    let rtots = run_totals(&db, "run-1", false).unwrap();
    assert_eq!(rtots.unknown, 0);
    assert_eq!(rtots.total_tokens, Some(33));
    assert_eq!(rtots.cost_micros, Some(61));

    // Test admin review_call (`not-charged` & `charged`) on a fresh unknown call
    let r4 = reserve_call(
        &mut db,
        &cat,
        "run-review",
        &subj,
        "chat",
        "t1",
        5,
        5,
        1,
        now,
    )
    .unwrap();
    assert_eq!(
        settle_call(&db, r4.id, "run-review", None, None, false).unwrap(),
        Some("unknown")
    );
    let receipt = json!({
        "attemptId": r4.attempt_id,
        "receiptId": "vendor-rcpt-01",
        "outcome": "charged",
        "input": 4,
        "output": 2,
    });
    let res = review_call(&mut db, &admin_id, &receipt).unwrap();
    assert_eq!(res["state"], "settled");
    // Idempotent replay succeeds
    assert_eq!(review_call(&mut db, &admin_id, &receipt).unwrap(), res);
    // Conflicting receipt input -> 409
    let conflict_err = review_call(
        &mut db,
        &admin_id,
        &json!({
            "attemptId": r4.attempt_id,
            "receiptId": "vendor-rcpt-01",
            "outcome": "charged",
            "input": 99,
            "output": 2,
        }),
    )
    .unwrap_err();
    assert_eq!(conflict_err.status, StatusCode::CONFLICT);

    // Reject helper check
    let r5 = reserve_call(&mut db, &cat, "run-rej", &subj, "chat", "t1", 2, 2, 1, now).unwrap();
    reject_call(&db, r5.id, "run-rej").unwrap();

    // Beijing UTC+8 daily limit enforcement via membership policy (lift monthly budget cap first)!
    db.execute(
        "UPDATE agent_policies SET policy=?1 WHERE subject=?2",
        params![
            json!({
                "enabled": true,
                "allowedModels": ["chat"],
                "monthlyTokens": null,
                "monthlyBudgetMicros": null,
                "version": 2,
            })
            .to_string(),
            &member_id,
        ],
    )
    .unwrap();
    db.execute(
        "INSERT OR REPLACE INTO membership_policy(id, policy) VALUES (1, ?1)",
        [json!({
            "version": 1,
            "enabled": true,
            "plans": [
                { "level": "free", "allowedModels": ["chat"], "dailyTokens": 50, "dailyBudgetMicros": null, "priceMicros": 0 },
                { "level": "vip", "allowedModels": ["chat"], "dailyTokens": 500, "dailyBudgetMicros": null, "priceMicros": null },
                { "level": "pro", "allowedModels": ["chat"], "dailyTokens": 2000, "dailyBudgetMicros": null, "priceMicros": null },
            ]
        })
        .to_string()],
    )
    .unwrap();
    // Already used 33 + 6 = 39 tokens today; asking for input_bound=20 exceeds 50 daily tokens!
    let daily_err = reserve_call(
        &mut db,
        &cat,
        "run-daily",
        &subj,
        "chat",
        "t1",
        20,
        10,
        1,
        now,
    )
    .unwrap_err();
    assert_eq!(daily_err.code, "quota_exhausted");
    assert!(daily_err.message.contains("北京时间"));

    // Advancing to next Beijing UTC+8 day resets daily quota and allows reservation again!
    let tomorrow_beijing = membership::day_start(now) + 86_400_000 + 1_000;
    let r_next_day = reserve_call(
        &mut db,
        &cat,
        "run-tomorrow",
        &subj,
        "chat",
        "t1",
        20,
        10,
        1,
        tomorrow_beijing,
    )
    .unwrap();
    assert_eq!(r_next_day.max_tokens, 10);
    assert_eq!(period_utc(1_704_067_200_000), "2024-01");
    let live_cat = rt.catalog_provider().catalog().unwrap();
    assert_eq!(live_cat.mode, "direct");
    assert_eq!(live_cat.models[0].id, "chat");
    assert!(live_cat.models[0].priced);
    assert_eq!(
        ModelCost {
            input: 1.0,
            output: 2.0,
            cache_read: Some(3.0),
            cache_write: None,
            request_usd: None,
            quota_per_unit: None,
        }
        .max_input_price(),
        3.0
    );
}

#[test]
fn catalog_model_input_modalities_defaults_aliases_and_vision_detection() {
    use crate::models::{CatalogModel, ModelEnvConfig, load_catalog};

    // 1. Backward compatibility: deserializing legacy CatalogModel without `input` defaults to ["text"].
    let legacy_json = json!({
        "id": "legacy-chat",
        "label": "Legacy Chat",
        "contextWindow": 32768,
        "levels": ["off"],
        "api": "openai-completions",
        "maxTokens": 2048
    });
    let parsed_legacy: CatalogModel = serde_json::from_value(legacy_json).unwrap();
    assert_eq!(parsed_legacy.input, vec!["text".to_owned()]);
    assert!(!parsed_legacy.supports_image());

    // 2. Alias `inputModalities` deserializes cleanly into `input`.
    let alias_json = json!({
        "id": "alias-vision",
        "label": "Alias Vision",
        "contextWindow": 128000,
        "levels": ["off"],
        "api": "openai-completions",
        "inputModalities": ["text", "image"],
        "maxTokens": 4096
    });
    let parsed_alias: CatalogModel = serde_json::from_value(alias_json).unwrap();
    assert_eq!(
        parsed_alias.input,
        vec!["text".to_owned(), "image".to_owned()]
    );
    assert!(parsed_alias.supports_image());

    // 3. Mock catalog declares vision support cleanly.
    let mock_cat = load_catalog(&ModelEnvConfig::mock_default()).unwrap();
    assert_eq!(mock_cat.models[0].id, "faux-1");
    assert_eq!(
        mock_cat.models[0].input,
        vec!["text".to_owned(), "image".to_owned()]
    );

    // 4. Direct catalog supports explicit `input`, `inputModalities`, `vision` flag, known vision models, and explicit text-only override.
    let direct_env = ModelEnvConfig {
        model_gateway: Some("direct".into()),
        model_catalog: Some(
            json!([
                { "id": "plain-text-model" },
                { "id": "explicit-vision", "input": ["text", "image", "audio"] },
                { "id": "alias-vision", "inputModalities": ["text", "image"] },
                { "id": "gpt-4o" },
                { "id": "gpt-4o-text-only", "input": ["text"] },
                { "id": "glm-5.3" },
                { "id": "glm-5.4" },
                { "id": "claude-sonnet-4-5", "api": "anthropic-messages" }
            ])
            .to_string(),
        ),
        ..Default::default()
    };
    let cat = load_catalog(&direct_env).unwrap();
    assert_eq!(
        cat.find_model("plain-text-model").unwrap().input,
        vec!["text"]
    );
    assert_eq!(
        cat.find_model("explicit-vision").unwrap().input,
        vec!["text", "image"]
    );
    assert_eq!(
        cat.find_model("alias-vision").unwrap().input,
        vec!["text", "image"]
    );
    assert_eq!(
        cat.find_model("gpt-4o").unwrap().input,
        vec!["text", "image"]
    );
    assert_eq!(
        cat.find_model("gpt-4o-text-only").unwrap().input,
        vec!["text"]
    );
    assert_eq!(cat.find_model("glm-5.3").unwrap().input, vec!["text"]);
    assert_eq!(
        cat.find_model("glm-5.4").unwrap().input,
        vec!["text", "image"]
    );
    assert_eq!(
        cat.find_model("claude-sonnet-4-5").unwrap().input,
        vec!["text", "image"]
    );
}
