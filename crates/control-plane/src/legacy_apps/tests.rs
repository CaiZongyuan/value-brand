use std::time::{SystemTime, UNIX_EPOCH};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header::CONTENT_TYPE},
};
use rusqlite::params;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

use super::{router, sha256_hex};
use crate::{
    AuthSession, Snapshot, VerifiedIdentity,
    migrations::{self, InitOptions},
};

struct LegacyEnv {
    _dir: tempfile::TempDir,
    snapshot: Snapshot,
    app: Router,
    user1_id: String,
    user2_id: String,
    admin_id: String,
}

impl LegacyEnv {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.sqlite");
        migrations::initialize_with_options(
            &path,
            InitOptions {
                production: false,
                seed_demo: true,
                bootstrap_file: None,
            },
        )
        .unwrap();
        let snapshot = Snapshot::writable(&path, true).unwrap();
        let app = router().with_state(snapshot.clone());

        let (user1_id, user2_id, admin_id): (String, String, String) = {
            let db = snapshot.write_connection().unwrap();
            let u1: String = db
                .query_row(
                    "SELECT id FROM auth_user WHERE email='user1@example.test'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let u2: String = db
                .query_row(
                    "SELECT id FROM auth_user WHERE email='user2@example.test'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let adm: String = db
                .query_row(
                    "SELECT id FROM auth_user WHERE email='admin@example.test'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            for (sid, uid) in [("s1", &u1), ("s2", &u2), ("s-admin", &adm), ("s1-pc", &u1)] {
                db.execute(
                    "INSERT INTO auth_session(id, expiresAt, token, createdAt, updatedAt, userId)
                     VALUES (?1, '2035-01-01T00:00:00.000Z', ?2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?3)",
                    params![sid, format!("tok-{sid}"), uid],
                )
                .unwrap();
            }
            (u1, u2, adm)
        };

        Self {
            _dir: dir,
            snapshot,
            app,
            user1_id,
            user2_id,
            admin_id,
        }
    }

    async fn call_with_session(
        &self,
        user_id: &str,
        session_id: &str,
        method: &str,
        uri: &str,
        expected_user: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let identity = VerifiedIdentity {
            instance_id: self.snapshot.instance_id.clone(),
            user_id: user_id.to_owned(),
        };
        let session = AuthSession {
            instance_id: self.snapshot.instance_id.clone(),
            user_id: user_id.to_owned(),
            session_id: session_id.to_owned(),
            expires_at: "2035-01-01T00:00:00.000Z".into(),
            role: if user_id == self.admin_id {
                "admin"
            } else {
                "user"
            }
            .into(),
        };
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .extension(identity)
            .extension(session);
        if let Some(exp) = expected_user {
            builder = builder.header("x-expected-user", exp);
        }
        let req_body = match body {
            Some(val) => {
                builder = builder.header(CONTENT_TYPE, "application/json");
                Body::from(val.to_string())
            }
            None => Body::empty(),
        };
        let response = self
            .app
            .clone()
            .oneshot(builder.body(req_body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let json = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, json)
    }

    async fn call(
        &self,
        user_id: &str,
        method: &str,
        uri: &str,
        expected_user: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let sid = if user_id == self.user1_id {
            "s1"
        } else if user_id == self.user2_id {
            "s2"
        } else {
            "s-admin"
        };
        self.call_with_session(user_id, sid, method, uri, expected_user, body)
            .await
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

#[tokio::test]
async fn shares_crud_dedup_expiry_reclamation_and_quotas() {
    let env = LegacyEnv::new();
    let req_id = Uuid::new_v4().to_string();

    // Extra field rejected -> 400
    let (status, _) = env
        .call(
            &env.user1_id,
            "POST",
            "/api/light-apps/shares",
            None,
            Some(json!({
                "requestId": req_id,
                "kind": "template",
                "title": "Trip",
                "items": [],
                "draft": "private"
            })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Create template share -> clears checked to false
    let template_body = json!({
        "requestId": req_id,
        "kind": "template",
        "title": "Trip",
        "items": [{ "text": "Passport", "checked": true }]
    });
    let (status, share) = env
        .call(
            &env.user1_id,
            "POST",
            "/api/light-apps/shares",
            None,
            Some(template_body.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "share: {share}");
    let share_id = share["id"].as_str().unwrap().to_owned();
    assert_eq!(share_id.len(), 32);

    // Idempotent retry returns exact same summary
    let (status, retry) = env
        .call(
            &env.user1_id,
            "POST",
            "/api/light-apps/shares",
            None,
            Some(template_body),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(retry, share);

    // Mutated payload with same requestId -> 409
    let (status, _) = env
        .call(
            &env.user1_id,
            "POST",
            "/api/light-apps/shares",
            None,
            Some(json!({
                "requestId": req_id,
                "kind": "snapshot",
                "title": "Trip",
                "items": [{ "text": "Passport", "checked": true }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // User2 can read the link (sees checked=false for template), cannot DELETE (403)
    let (status, list2) = env
        .call(&env.user2_id, "GET", "/api/light-apps/shares", None, None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list2, json!([]));

    let (status, fetched) = env
        .call(
            &env.user2_id,
            "GET",
            &format!("/api/light-apps/shares/{share_id}"),
            None,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        fetched["items"],
        json!([{ "text": "Passport", "checked": false }])
    );

    let (status, _) = env
        .call(
            &env.user2_id,
            "DELETE",
            &format!("/api/light-apps/shares/{share_id}"),
            None,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // User2 creates snapshot with same requestId (separate owner namespace!) -> preserves checked=true
    let (status, snap) = env
        .call(
            &env.user2_id,
            "POST",
            "/api/light-apps/shares",
            None,
            Some(json!({
                "requestId": req_id,
                "kind": "snapshot",
                "title": "Trip",
                "items": [{ "text": "Passport", "checked": true }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let snap_id = snap["id"].as_str().unwrap().to_owned();
    let (status, fetched_snap) = env
        .call(
            &env.user1_id,
            "GET",
            &format!("/api/light-apps/shares/{snap_id}"),
            None,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        fetched_snap["items"],
        json!([{ "text": "Passport", "checked": true }])
    );

    // Owner revokes -> 204, GET -> 404, delayed retry with same requestId -> 409
    let (status, _) = env
        .call(
            &env.user1_id,
            "DELETE",
            &format!("/api/light-apps/shares/{share_id}"),
            None,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = env
        .call(
            &env.user1_id,
            "GET",
            &format!("/api/light-apps/shares/{share_id}"),
            None,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = env
        .call(
            &env.user1_id,
            "POST",
            "/api/light-apps/shares",
            None,
            Some(json!({
                "requestId": req_id,
                "kind": "template",
                "title": "Trip",
                "items": [{ "text": "Passport", "checked": true }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Expiry reclamation nulls out expired row columns and returns 404
    {
        let db = env.snapshot.write_connection().unwrap();
        db.execute(
            "UPDATE light_app_shares SET expiresAt = 1 WHERE id = ?1",
            [&snap_id],
        )
        .unwrap();
    }
    let (status, _) = env
        .call(
            &env.user2_id,
            "GET",
            &format!("/api/light-apps/shares/{snap_id}"),
            None,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    {
        let db = env.snapshot.read_connection().unwrap();
        let remaining_id: Option<String> = db
            .query_row(
                "SELECT id FROM light_app_shares WHERE ownerId = ?1 AND requestId = ?2",
                params![env.user2_id, req_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(remaining_id, None);
    }

    // Account active quota (100 shares max) -> 413 on 101st
    for i in 0..100 {
        let (status, _) = env
            .call(
                &env.user1_id,
                "POST",
                "/api/light-apps/shares",
                None,
                Some(json!({
                    "requestId": Uuid::new_v4().to_string(),
                    "kind": "snapshot",
                    "title": format!("Item {i}"),
                    "items": []
                })),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
    }
    let (status, _) = env
        .call(
            &env.user1_id,
            "POST",
            "/api/light-apps/shares",
            None,
            Some(json!({
                "requestId": Uuid::new_v4().to_string(),
                "kind": "snapshot",
                "title": "Over limit",
                "items": []
            })),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn project_sync_lifecycle_widget_prefix_secrets_cas_receipts_and_legacy_functions() {
    let env = LegacyEnv::new();
    let inst = env.snapshot.instance_id.clone();
    let u1 = env.user1_id.clone();
    let u2 = env.user2_id.clone();

    // Missing X-Expected-User -> 401
    let (status, _) = env
        .call(
            &u1,
            "GET",
            &format!("/api/light-apps/project-sync?instance={inst}"),
            None,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Wrong instance query -> 409
    let (status, _) = env
        .call(
            &u1,
            "GET",
            "/api/light-apps/project-sync?instance=wrong",
            Some(&u1),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Secret scrubbing rejections -> 400
    let data_url = format!("/api/light-apps/project-sync/trip/data?instance={inst}");
    for bad_state in [
        json!({ "apiKey": "secret-123" }),
        json!({ "pluginGrants": ["calendar"] }),
        json!({ "credentials": {} }),
        json!({ ".env.local": "x" }),
        json!({ "note": "Bearer eyJabc123" }),
        json!({ "note": "sk-abcdefghijklmno" }),
        json!({ "note": "-----BEGIN RSA PRIVATE KEY-----" }),
    ] {
        let (status, _) = env
            .call(
                &u1,
                "POST",
                &data_url,
                Some(&u1),
                Some(json!({
                    "requestId": "sync-secret-req-0001",
                    "version": 0,
                    "action": "start",
                    "value": { "kind": "web", "data": { "state": bad_state, "tables": {}, "files": {} } }
                })),
            )
            .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "expected 400 for {bad_state}"
        );
    }

    // Start + idempotent replay + mutated replay 409
    let start_body = json!({
        "requestId": "sync-request-00001",
        "version": 0,
        "action": "start",
        "value": { "kind": "web", "data": { "state": { "count": 1 }, "tables": {}, "files": {} } }
    });
    let (status, res) = env
        .call(&u1, "POST", &data_url, Some(&u1), Some(start_body.clone()))
        .await;
    assert_eq!(status, StatusCode::OK, "res: {res}");
    assert_eq!(res, json!({ "version": 1, "grant": 1 }));

    let (status, replay) = env
        .call(&u1, "POST", &data_url, Some(&u1), Some(start_body))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(replay, json!({ "version": 1, "grant": 1 }));

    let (status, _) = env
        .call(
            &u1,
            "POST",
            &data_url,
            Some(&u1),
            Some(json!({
                "requestId": "sync-request-00001",
                "version": 0,
                "action": "start",
                "value": { "kind": "plugin", "data": { "state": { "count": 1 }, "tables": {}, "files": {} } }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // GET by project path & part with version check
    let (status, by_proj) = env
        .call(
            &u1,
            "GET",
            &format!("/api/light-apps/project-sync/trip?instance={inst}"),
            Some(&u1),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(by_proj.as_array().unwrap().len(), 1);

    let (status, detail) = env
        .call(
            &u1,
            "GET",
            &format!("{data_url}&version=1"),
            Some(&u1),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["version"], 1);
    assert_eq!(detail["value"]["data"]["state"]["count"], 1);

    // Wrong version on GET -> 409; other user -> 404
    let (status, _) = env
        .call(
            &u1,
            "GET",
            &format!("{data_url}&version=99"),
            Some(&u1),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = env
        .call(
            &u2,
            "GET",
            &format!("{data_url}&version=1"),
            Some(&u2),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 8-entry rolling receipts: perform 9 updates (versions 1->10), then original requestId is evicted -> 409!
    for ver in 1..10_i64 {
        let (status, upd) = env
            .call(
                &u1,
                "POST",
                &data_url,
                Some(&u1),
                Some(json!({
                    "requestId": format!("sync-update-req-{ver:04}"),
                    "version": ver,
                    "action": "update",
                    "value": { "kind": "web", "data": { "state": { "count": ver + 1 }, "tables": {}, "files": {} } }
                })),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(upd, json!({ "version": ver + 1, "grant": 1 }));
    }
    let (status, _) = env
        .call(
            &u1,
            "POST",
            &data_url,
            Some(&u1),
            Some(json!({
                "requestId": "sync-request-00001",
                "version": 0,
                "action": "start",
                "value": { "kind": "web", "data": { "state": { "count": 1 }, "tables": {}, "files": {} } }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Pause -> grant=0, update while paused -> 409, clear -> 200, replay clear -> 200, GET -> 404
    let (status, paused) = env
        .call(
            &u1,
            "POST",
            &data_url,
            Some(&u1),
            Some(json!({ "requestId": "sync-pause-req-0001", "version": 10, "action": "pause" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(paused, json!({ "version": 11, "grant": 0 }));

    let (status, _) = env
        .call(
            &u1,
            "POST",
            &data_url,
            Some(&u1),
            Some(json!({
                "requestId": "sync-fail-upd-0001",
                "version": 11,
                "action": "update",
                "value": { "kind": "web", "data": { "state": {}, "tables": {}, "files": {} } }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let clear_body =
        json!({ "requestId": "sync-clear-req-0001", "version": 11, "action": "clear" });
    let (status, cleared) = env
        .call(&u1, "POST", &data_url, Some(&u1), Some(clear_body.clone()))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared, json!({ "version": 12, "grant": 0 }));
    let (status, cleared_replay) = env
        .call(&u1, "POST", &data_url, Some(&u1), Some(clear_body))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared_replay, json!({ "version": 12, "grant": 0 }));
    let (status, _) = env
        .call(
            &u1,
            "GET",
            &format!("{data_url}&version=12"),
            Some(&u1),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // widget: prefix validation & DELETE /api/light-apps/project-sync/{id}/{part}
    let widget_url = format!("/api/light-apps/project-sync/widget:notes/project?instance={inst}");
    // Widget project with non-empty request must be rejected (400)
    let (status, _) = env
        .call(
            &u1,
            "POST",
            &widget_url,
            Some(&u1),
            Some(json!({
                "requestId": "widget-sync-req-0001",
                "version": 0,
                "action": "start",
                "value": {
                    "versions": [{
                        "version": 1,
                        "createdAt": 100,
                        "title": "Notes",
                        "html": "<p>Hi</p>",
                        "request": "should be empty"
                    }]
                }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Valid widget project start + DELETE
    let (status, wres) = env
        .call(
            &u1,
            "POST",
            &widget_url,
            Some(&u1),
            Some(json!({
                "requestId": "widget-sync-req-0002",
                "version": 0,
                "action": "start",
                "value": {
                    "versions": [{
                        "version": 1,
                        "createdAt": 100,
                        "title": "Notes",
                        "html": "<p>Hi</p>",
                        "request": ""
                    }]
                }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(wres, json!({ "version": 1, "grant": 1 }));

    let (status, _) = env
        .call(
            &u1,
            "DELETE",
            &format!("{widget_url}&version=1"),
            Some(&u1),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = env
        .call(
            &u1,
            "GET",
            &format!("{widget_url}&version=2"),
            Some(&u1),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Legacy /api/light-apps/functions/* routes (410 on unknown, 200 replay on stored receipt, GET/DELETE)
    let fn_source = "function handle(input, db) { return 1 }";
    let fn_req_id = Uuid::new_v4().to_string();
    let (status, _) = env
        .call(
            &u1,
            "POST",
            "/api/light-apps/functions/run",
            Some(&u1),
            Some(json!({
                "projectId": "trip",
                "name": "count",
                "source": fn_source,
                "input": null,
                "requestId": fn_req_id
            })),
        )
        .await;
    assert_eq!(status, StatusCode::GONE);

    let fn_digest = sha256_hex(
        serde_json::to_string(&json!([fn_source, "{\"input\":null}"]))
            .unwrap()
            .as_bytes(),
    );
    {
        let db = env.snapshot.write_connection().unwrap();
        db.execute(
            "INSERT INTO light_project_functions VALUES (?1, 'trip', 'count', 'v1', '{\"count\":5}', ?2, 200)",
            params![
                u1,
                json!([{ "requestId": fn_req_id, "digest": fn_digest, "result": { "count": 5 } }]).to_string()
            ],
        )
        .unwrap();
    }
    let (status, fn_replay) = env
        .call(
            &u1,
            "POST",
            "/api/light-apps/functions/run",
            Some(&u1),
            Some(json!({
                "projectId": "trip",
                "name": "count",
                "source": fn_source,
                "input": null,
                "requestId": fn_req_id
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fn_replay, json!({ "result": { "count": 5 } }));

    let (status, inv) = env
        .call(
            &u1,
            "GET",
            &format!("/api/light-apps/functions/trip?instance={inst}"),
            Some(&u1),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let version = inv["version"].as_str().unwrap().to_owned();
    let (status, _) = env
        .call(
            &u1,
            "DELETE",
            &format!("/api/light-apps/functions/trip?instance={inst}&version={version}"),
            Some(&u1),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn watches_all_8_routes_device_claim_begin_result_commands_and_disable() {
    let env = LegacyEnv::new();
    let u1 = env.user1_id.clone();
    let device_id = Uuid::new_v4().to_string();
    let now = now_ms();

    // Register an online desktop device on session "s1-pc"
    {
        let db = env.snapshot.write_connection().unwrap();
        db.execute(
            "INSERT INTO device_registrations(id, userId, sessionId, name, platform, tools, lastSeen, presence, localOnly)
             VALUES (?1, ?2, 's1-pc', '书房电脑', 'desktop', '[]', ?3, 'foreground', 0)",
            params![device_id, u1, now],
        )
        .unwrap();
    }

    // 1. POST /api/light-apps/watches/device/claim advertises the device and returns { job: null }
    let (status, claimed) = env
        .call_with_session(
            &u1,
            "s1-pc",
            "POST",
            "/api/light-apps/watches/device/claim",
            None,
            Some(json!({ "deviceId": device_id, "capability": "public-json-v1" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "claimed: {claimed}");
    assert_eq!(claimed, json!({ "job": null }));

    // 2. GET /api/light-apps/watches/device returns the advertised remote device with grant
    let (status, dev_list) = env
        .call(&u1, "GET", "/api/light-apps/watches/device", None, None)
        .await;
    assert_eq!(status, StatusCode::OK, "dev_list: {dev_list}");
    let devices = dev_list["devices"].as_array().unwrap();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0]["id"], device_id);
    assert_eq!(devices[0]["local"], false);
    assert_eq!(devices[0]["online"], true);
    let grant = devices[0]["grant"].as_str().unwrap().to_owned();

    // 3. POST /api/light-apps/watches validates public URLs & creates watch
    let deadline = now + 24 * 60 * 60 * 1000;
    let create_req_id = Uuid::new_v4().to_string();
    let valid_watch_body = json!({
        "requestId": create_req_id,
        "authorize": "private-main",
        "device": { "deviceId": device_id, "grant": grant },
        "url": "https://rates.example.com/rooms/432?guests=2",
        "field": "room.total",
        "currency": "CNY",
        "target": 380.99,
        "intervalMinutes": 15,
        "deadline": deadline,
        "zone": "Asia/Shanghai",
        "locale": "zh-CN"
    });

    // Reject private/localhost/token URL -> 400
    let (status, _) = env
        .call(
            &u1,
            "POST",
            "/api/light-apps/watches",
            None,
            Some(json!({
                "requestId": Uuid::new_v4().to_string(),
                "authorize": "private-main",
                "device": { "deviceId": device_id, "grant": grant },
                "url": "https://127.0.0.1/price",
                "field": "room.total",
                "currency": "CNY",
                "target": 380.99,
                "intervalMinutes": 15,
                "deadline": deadline,
                "zone": "Asia/Shanghai",
                "locale": "zh-CN"
            })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, created) = env
        .call(
            &u1,
            "POST",
            "/api/light-apps/watches",
            None,
            Some(valid_watch_body.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "created: {created}");
    let watch_id = created["id"].as_str().unwrap().to_owned();
    assert_eq!(created["state"], "active");
    assert_eq!(created["version"], 1);

    // Idempotent replay returns exact same watch
    let (status, created_replay) = env
        .call(
            &u1,
            "POST",
            "/api/light-apps/watches",
            None,
            Some(valid_watch_body),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(created_replay["id"], watch_id);

    // 4. GET /api/light-apps/watches lists user1's watch, user2 sees []
    let (status, list1) = env
        .call(&u1, "GET", "/api/light-apps/watches", None, None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list1.as_array().unwrap().len(), 1);
    let (status, list2) = env
        .call(&env.user2_id, "GET", "/api/light-apps/watches", None, None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list2, json!([]));

    // 5. Device claims job -> gets Lease; second claim returns null
    let (status, claim_res) = env
        .call_with_session(
            &u1,
            "s1-pc",
            "POST",
            "/api/light-apps/watches/device/claim",
            None,
            Some(json!({ "deviceId": device_id, "capability": "public-json-v1" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let job = claim_res["job"].clone();
    assert_eq!(job["id"], watch_id);
    assert_eq!(job["version"], 1);

    let (status, second_claim) = env
        .call_with_session(
            &u1,
            "s1-pc",
            "POST",
            "/api/light-apps/watches/device/claim",
            None,
            Some(json!({ "deviceId": device_id, "capability": "public-json-v1" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(second_claim["job"], Value::Null);

    // Submitting result BEFORE begin -> 409
    let (status, _) = env
        .call_with_session(
            &u1,
            "s1-pc",
            "POST",
            "/api/light-apps/watches/device/result",
            None,
            Some(json!({
                "deviceId": job["deviceId"],
                "id": job["id"],
                "runId": job["runId"],
                "token": job["token"],
                "version": job["version"],
                "result": { "price": 420 }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // 6. POST /api/light-apps/watches/device/begin -> returns source & remainingMs; double begin -> 409
    let (status, begun) = env
        .call_with_session(
            &u1,
            "s1-pc",
            "POST",
            "/api/light-apps/watches/device/begin",
            None,
            Some(job.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "begun: {begun}");
    assert_eq!(begun["source"]["currency"], "CNY");
    assert!(begun["remainingMs"].as_i64().unwrap() > 0);

    let (status, _) = env
        .call_with_session(
            &u1,
            "s1-pc",
            "POST",
            "/api/light-apps/watches/device/begin",
            None,
            Some(job.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // 7. POST /api/light-apps/watches/device/result -> records price, idempotent replay -> 200, mutated -> 409
    let receipt = json!({
        "deviceId": job["deviceId"],
        "id": job["id"],
        "runId": job["runId"],
        "token": job["token"],
        "version": job["version"],
        "result": { "price": 350.5 }
    });
    let (status, fin) = env
        .call_with_session(
            &u1,
            "s1-pc",
            "POST",
            "/api/light-apps/watches/device/result",
            None,
            Some(receipt.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fin, json!({ "ok": true }));

    let (status, fin_replay) = env
        .call_with_session(
            &u1,
            "s1-pc",
            "POST",
            "/api/light-apps/watches/device/result",
            None,
            Some(receipt),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fin_replay, json!({ "ok": true }));

    let (status, _) = env
        .call_with_session(
            &u1,
            "s1-pc",
            "POST",
            "/api/light-apps/watches/device/result",
            None,
            Some(json!({
                "deviceId": job["deviceId"],
                "id": job["id"],
                "runId": job["runId"],
                "token": job["token"],
                "version": job["version"],
                "result": { "price": 999 }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (_, list_after) = env
        .call(&u1, "GET", "/api/light-apps/watches", None, None)
        .await;
    assert_eq!(list_after[0]["checks"], 1);
    assert_eq!(list_after[0]["hit"], 350.5);

    // 8. POST /api/light-apps/watches/{id} (pause, resume) + POST /device/disable
    let (status, paused) = env
        .call(
            &u1,
            "POST",
            &format!("/api/light-apps/watches/{watch_id}"),
            None,
            Some(json!({
                "requestId": Uuid::new_v4().to_string(),
                "version": 1,
                "action": "pause"
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(paused["state"], "paused");
    assert_eq!(paused["version"], 2);

    let (status, resumed) = env
        .call(
            &u1,
            "POST",
            &format!("/api/light-apps/watches/{watch_id}"),
            None,
            Some(json!({
                "requestId": Uuid::new_v4().to_string(),
                "version": 2,
                "action": "resume"
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(resumed["state"], "active");
    assert_eq!(resumed["version"], 3);

    // Disabling device pauses bound watch with reason="device"
    let (status, dis) = env
        .call_with_session(
            &u1,
            "s1-pc",
            "POST",
            "/api/light-apps/watches/device/disable",
            None,
            Some(json!({ "deviceId": device_id, "capability": "public-json-v1" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(dis, json!({ "ok": true }));

    let (_, list_disabled) = env
        .call(&u1, "GET", "/api/light-apps/watches", None, None)
        .await;
    assert_eq!(list_disabled[0]["state"], "paused");
    assert_eq!(list_disabled[0]["reason"], "device");

    // Re-advertise device -> gets a brand new grant; bind + check (429 within 1 min) + cancel
    let (status, _) = env
        .call_with_session(
            &u1,
            "s1-pc",
            "POST",
            "/api/light-apps/watches/device/claim",
            None,
            Some(json!({ "deviceId": device_id, "capability": "public-json-v1" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, dev_list2) = env
        .call(&u1, "GET", "/api/light-apps/watches/device", None, None)
        .await;
    let new_grant = dev_list2["devices"][0]["grant"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(new_grant, grant);

    let (status, bound) = env
        .call(
            &u1,
            "POST",
            &format!("/api/light-apps/watches/{watch_id}"),
            None,
            Some(json!({
                "requestId": Uuid::new_v4().to_string(),
                "version": 4,
                "action": "bind",
                "device": { "deviceId": device_id, "grant": new_grant }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "bound: {bound}");
    assert_eq!(bound["state"], "active");
    assert_eq!(bound["version"], 5);

    let (status, cancelled) = env
        .call(
            &u1,
            "POST",
            &format!("/api/light-apps/watches/{watch_id}"),
            None,
            Some(json!({
                "requestId": Uuid::new_v4().to_string(),
                "version": 5,
                "action": "cancel"
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cancelled["state"], "cancelled");
}
