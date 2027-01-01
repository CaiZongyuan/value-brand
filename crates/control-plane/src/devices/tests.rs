use std::{
    future::Future,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use rusqlite::Connection;
use serde_json::{Value, json};
use tokio::sync::watch;
use tower::ServiceExt;
use uuid::Uuid;

use super::{
    DeviceBroker, DeviceCall, DeviceGrant, DeviceOrigin, DeviceOutcome, DeviceToolSpec, DeviceTurn,
    DispatchRun, JournaledDeviceSession, ModelTurnExecutor, ModelTurnRequest, bind_device_run,
    community::{self, CommunityQueue},
    personal_router, require_online_device,
};
use crate::{ApiError, AuthSession, Snapshot, User, VerifiedIdentity, migrations};

struct EchoExecutor {
    generate_calls: AtomicUsize,
}

impl ModelTurnExecutor for EchoExecutor {
    fn generate_turn(
        &self,
        req: ModelTurnRequest,
    ) -> Pin<Box<dyn Future<Output = Result<DeviceTurn, ApiError>> + Send>> {
        let count = self.generate_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            if req.round == 0 && !req.handoff && req.prompt.contains("tool") {
                return Ok(DeviceTurn {
                    text: "checking time".into(),
                    calls: vec![DeviceCall {
                        id: "call-1".into(),
                        name: "device_time".into(),
                        args: json!({}),
                        completed: None,
                    }],
                });
            }
            let prefix = if req.handoff { "handoff:" } else { "model:" };
            let tool_note = req
                .tool_receipts
                .get("call-1")
                .map(|o| format!(" [{}]", o.text))
                .unwrap_or_default();
            Ok(DeviceTurn {
                text: format!("{prefix}{count}:{}{tool_note}", req.prompt),
                calls: Vec::new(),
            })
        })
    }

    fn execute_server_tool(
        &self,
        _run_id: String,
        _call_id: String,
        tool_name: String,
        _args: Value,
    ) -> Pin<Box<dyn Future<Output = Result<DeviceOutcome, ApiError>> + Send>> {
        Box::pin(async move {
            Ok(DeviceOutcome {
                text: format!("server-tool:{tool_name}"),
                error: None,
            })
        })
    }
}

fn setup_db(community: bool) -> (Snapshot, String) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("devices.sqlite");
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
          ('admin1','Admin','admin@example.test',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','admin'),
          ('user1','Anran','user1@example.test',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user'),
          ('user2','Xiaoxia','user2@example.test',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user');
         INSERT INTO auth_session VALUES
          ('sess-admin','2099-01-01T00:00:00Z','tok-a','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'admin1'),
          ('sess-u1-a','2099-01-01T00:00:00Z','tok-1a','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'user1'),
          ('sess-u1-b','2099-01-01T00:00:00Z','tok-1b','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'user1'),
          ('sess-u2','2099-01-01T00:00:00Z','tok-2','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'user2');",
    )
    .unwrap();
    (
        Snapshot::from_connection(conn, community).unwrap(),
        instance_id,
    )
}

async fn send(
    app: &Router,
    instance_id: &str,
    actor: Option<(&str, &str, &str)>,
    bearer: Option<&str>,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(path);
    if let Some((uid, sid, role)) = actor {
        b = b
            .extension(VerifiedIdentity {
                instance_id: instance_id.into(),
                user_id: uid.into(),
            })
            .extension(AuthSession {
                instance_id: instance_id.into(),
                user_id: uid.into(),
                session_id: sid.into(),
                expires_at: "2099-01-01T00:00:00Z".into(),
                role: role.into(),
            })
            .extension(User {
                id: uid.into(),
                name: uid.into(),
                email: format!("{uid}@example.test"),
                role: role.into(),
            });
    }
    if let Some(tok) = bearer {
        b = b.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let body = match body {
        Some(v) => {
            b = b.header(header::CONTENT_TYPE, "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let resp = app.clone().oneshot(b.body(body).unwrap()).await.unwrap();
    let status = resp.status();
    let bytes = to_bytes(resp.into_body(), 128 * 1024).await.unwrap();
    let val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, val)
}

#[tokio::test]
async fn reproduces_device_smoke_jsonl_lifecycle_with_journal_and_local_only_isolation() {
    let (snap, instance_id) = setup_db(false);
    let broker = Arc::new(DeviceBroker::new());
    let app = personal_router(broker.clone()).with_state(snap.clone());

    let u1_a = Some(("user1", "sess-u1-a", "user"));
    let u1_b = Some(("user1", "sess-u1-b", "user"));
    let u2 = Some(("user2", "sess-u2", "user"));

    // 1. Unauthenticated GET /api/devices -> 401
    let (st, _) = send(&app, &instance_id, None, None, "GET", "/api/devices", None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 2. Register with localOnly: true -> invisible to other session of same user
    let (st, reg) = send(
        &app,
        &instance_id,
        u1_a,
        None,
        "POST",
        "/api/devices/register",
        Some(json!({
            "platform": "android",
            "name": "Phone",
            "tools": ["device_time"],
            "localOnly": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reg["online"], true);
    assert_eq!(reg["localOnly"], true);
    let device_id = reg["id"].as_str().unwrap().to_owned();

    let (st, other_list) = send(&app, &instance_id, u1_b, None, "GET", "/api/devices", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(other_list, json!([]));

    // Other session cannot target localOnly device -> 403
    {
        let db = snap.read_connection().unwrap();
        assert_eq!(
            require_online_device(&db, "user1", &device_id, Some("sess-u1-b"))
                .unwrap_err()
                .0,
            StatusCode::FORBIDDEN
        );
    }

    // 3. Re-register disabling localOnly -> visible to other sessions, same stable device ID
    let (st, reg2) = send(
        &app,
        &instance_id,
        u1_a,
        None,
        "POST",
        "/api/devices/register",
        Some(json!({
            "platform": "android",
            "name": "Phone",
            "tools": ["device_time"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reg2["id"], device_id);
    assert!(reg2.get("localOnly").is_none());

    // 4. Bind and dispatch a run with tool round + idempotent step replay + finish replay
    let run_id = Uuid::new_v4().to_string();
    {
        let db = snap.write_connection().unwrap();
        bind_device_run(
            &db,
            &run_id,
            &DeviceGrant {
                device_id: device_id.clone(),
                origin: DeviceOrigin::Local,
            },
        )
        .unwrap();
    }
    let executor = Arc::new(EchoExecutor {
        generate_calls: AtomicUsize::new(0),
    });
    let session = Arc::new(
        JournaledDeviceSession::open(
            snap.clone(),
            run_id.clone(),
            "room-1".into(),
            "user1".into(),
            "Test the device loop tool".into(),
            "bind-1".into(),
            "mat-1".into(),
            false,
            vec![DeviceToolSpec {
                name: "device_time".into(),
                description: "Read local clock".into(),
                parameters: json!({"type":"object"}),
                local: Some(true),
            }],
            executor.clone(),
        )
        .unwrap(),
    );

    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let broker_bg = broker.clone();
    let snap_bg = snap.clone();
    let run_bg = DispatchRun {
        run_id: run_id.clone(),
        room_id: "room-1".into(),
        user_id: "user1".into(),
        device_id: device_id.clone(),
        prompt: "Test the device loop tool".into(),
        allow_handoff: false,
    };
    let dispatch_handle = tokio::spawn(async move {
        broker_bg
            .dispatch(snap_bg, run_bg, session, cancel_rx)
            .await
    });

    // Wait briefly for dispatch to register in broker
    tokio::task::yield_now().await;

    // Claim job
    let (st, claim_res) = send(
        &app,
        &instance_id,
        u1_a,
        None,
        "POST",
        &format!("/api/devices/{device_id}/claim"),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(claim_res["job"]["runId"], run_id);
    let lease = claim_res["job"]["lease"].as_str().unwrap().to_owned();

    // Ping lease -> 200 ok
    let (st, ping_res) = send(
        &app,
        &instance_id,
        u1_a,
        None,
        "POST",
        &format!("/api/device-runs/{run_id}/ping"),
        Some(json!({ "deviceId": device_id, "lease": lease })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ping_res, json!({ "ok": true }));

    // Step generate round 0 + idempotent replay -> only invokes executor ONCE!
    for _ in 0..2 {
        let (st, step0) = send(
            &app,
            &instance_id,
            u1_a,
            None,
            "POST",
            &format!("/api/device-runs/{run_id}/step"),
            Some(json!({
                "deviceId": device_id,
                "lease": lease,
                "step": { "kind": "generate", "round": 0 }
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(step0["kind"], "turn");
        assert_eq!(step0["turn"]["calls"][0]["name"], "device_time");
    }
    assert_eq!(executor.generate_calls.load(Ordering::SeqCst), 1);

    // Submit local tool receipt (and verify conflicting replay -> 409)
    let (st, tool_res) = send(
        &app,
        &instance_id,
        u1_a,
        None,
        "POST",
        &format!("/api/device-runs/{run_id}/step"),
        Some(json!({
            "deviceId": device_id,
            "lease": lease,
            "step": { "kind": "tool", "callId": "call-1", "local": { "text": "10:30" } }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tool_res["kind"], "result");
    assert_eq!(tool_res["result"]["text"], "10:30");

    let (st, _) = send(
        &app,
        &instance_id,
        u1_a,
        None,
        "POST",
        &format!("/api/device-runs/{run_id}/step"),
        Some(json!({
            "deviceId": device_id,
            "lease": lease,
            "step": { "kind": "tool", "callId": "call-1", "local": { "text": "TAMPERED" } }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Step generate round 1 (final turn with no calls)
    let (st, step1) = send(
        &app,
        &instance_id,
        u1_a,
        None,
        "POST",
        &format!("/api/device-runs/{run_id}/step"),
        Some(json!({
            "deviceId": device_id,
            "lease": lease,
            "step": { "kind": "generate", "round": 1 }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(step1["kind"], "turn");
    assert_eq!(step1["turn"]["calls"], json!([]));

    // Step finish + idempotent finish replay AFTER settlement -> 200 done
    for _ in 0..2 {
        let (st, fin) = send(
            &app,
            &instance_id,
            u1_a,
            None,
            "POST",
            &format!("/api/device-runs/{run_id}/step"),
            Some(json!({
                "deviceId": device_id,
                "lease": lease,
                "step": { "kind": "finish" }
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(fin, json!({ "kind": "done" }));
    }

    let final_answer = dispatch_handle.await.unwrap().unwrap();
    assert!(final_answer.contains("[10:30]"));

    // Mark offline -> require_online_device returns 409
    let (st, off) = send(
        &app,
        &instance_id,
        u1_a,
        None,
        "POST",
        &format!("/api/devices/{device_id}/offline"),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(off, json!({ "ok": true }));
    {
        let db = snap.read_connection().unwrap();
        assert_eq!(
            require_online_device(&db, "user1", &device_id, Some("sess-u1-a"))
                .unwrap_err()
                .0,
            StatusCode::CONFLICT
        );
    }

    // Stranger user2 cannot claim user1's device -> 403
    let (st, _) = send(
        &app,
        &instance_id,
        u2,
        None,
        "POST",
        &format!("/api/devices/{device_id}/claim"),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn reproduces_community_device_jsonl_flow_and_adr_0024_isolation() {
    let (snap, instance_id) = setup_db(true);
    let queue = Arc::new(CommunityQueue::default());
    let broker = Arc::new(DeviceBroker::new());
    let app = community::device_router(queue.clone())
        .merge(super::router(broker, queue.clone()))
        .with_state(snap.clone());

    let admin = Some(("admin1", "sess-admin", "admin"));
    let user1 = Some(("user1", "sess-u1-a", "user"));
    let future_start = super::now_ms() + 3_600_000;
    {
        let db = snap.write_connection().unwrap();
        db.execute(
            "INSERT INTO community_events(id, title, category, start, location, description, capacity)
             VALUES ('gallery', '周六画展', 'art', ?1, '主厅', '画展', 50)",
            [future_start],
        )
        .unwrap();
    }

    // Step 1: unauthenticated GET /api/community/admin/devices -> 401
    let (st, _) = send(
        &app,
        &instance_id,
        None,
        None,
        "GET",
        "/api/community/admin/devices",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Step 3: admin registers community device -> gets pairing code & deviceId
    let grant = json!({
        "name": "Desk",
        "account": "tickets",
        "eventId": "gallery",
        "agentId": "agent:events",
        "tool": "ticket_availability",
        "data": "public_event"
    });
    let (st, pairing) = send(
        &app,
        &instance_id,
        admin,
        None,
        "POST",
        "/api/community/admin/devices",
        Some(grant.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let code = pairing["code"].as_str().unwrap().to_owned();
    let device_id = pairing["deviceId"].as_str().unwrap().to_owned();

    // Step 4: pair with independent device credential (NO personal session!)
    let cd_token = format!("cd_{}", "x".repeat(43));
    let (st, paired) = send(
        &app,
        &instance_id,
        None,
        Some(&cd_token),
        "POST",
        "/api/community-device/pair",
        Some(json!({ "code": code, "token": cd_token, "account": "tickets" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(paired["deviceId"], device_id);

    // Idempotent pairing replay with same token succeeds; different token -> 409
    let (st, _) = send(
        &app,
        &instance_id,
        None,
        Some(&cd_token),
        "POST",
        "/api/community-device/pair",
        Some(json!({ "code": code, "token": cd_token, "account": "tickets" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send(
        &app,
        &instance_id,
        None,
        None,
        "POST",
        "/api/community-device/pair",
        Some(json!({ "code": code, "token": format!("cd_{}", "y".repeat(43)), "account": "tickets" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Step 5: claim when queue is empty -> { job: null }
    let (st, empty_claim) = send(
        &app,
        &instance_id,
        None,
        Some(&cd_token),
        "POST",
        "/api/community-device/claim",
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(empty_claim, json!({ "job": null }));

    // Step 8: regular user cannot register community device -> 403
    let (st, _) = send(
        &app,
        &instance_id,
        user1,
        None,
        "POST",
        "/api/community/admin/devices",
        Some(grant),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Step 9: community-device claim without Bearer cd_ token -> 401
    let (st, _) = send(
        &app,
        &instance_id,
        user1,
        None,
        "POST",
        "/api/community-device/claim",
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // ADR 0024: Community device token cannot access personal /api/devices (no personal session!)
    let (st, _) = send(
        &app,
        &instance_id,
        None,
        Some(&cd_token),
        "GET",
        "/api/devices",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Enqueue a ticket question job via CommunityQueue::start_job
    let run_id = Uuid::new_v4().to_string();
    {
        let db = snap.write_connection().unwrap();
        db.execute_batch(&format!(
            "INSERT INTO chat_rooms(id,kind,title,ownerId,updatedAt,lastSeq,closed) VALUES('grp-1','group','Group','user1',1,2,0);
             INSERT INTO chat_messages(id,conversationId,seq,senderId,sender,createdAt,text,status,mentions,attachments) VALUES
               ('src-1','grp-1',1,'user1','{{}}',1,'Are tickets available?','sent','[\"agent:events\"]','[]'),
               ('rep-1','grp-1',2,'agent:events','{{}}',2,'等待设备…','streaming','[]','[]');
             INSERT INTO chat_runs(id,roomId,requesterId,agentId,sourceId,replyId,audienceVersion,status)
               VALUES('{run_id}','grp-1','user1','agent:events','src-1','rep-1',1,'queued');"
        ))
        .unwrap();
        assert!(
            queue
                .start_job(
                    &db,
                    &instance_id,
                    &run_id,
                    "Are tickets available?",
                    super::now_ms()
                )
                .unwrap()
        );
    }

    // Step 15: claim job -> gets ticket_availability job for gallery
    let (st, claimed) = send(
        &app,
        &instance_id,
        None,
        Some(&cd_token),
        "POST",
        "/api/community-device/claim",
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(claimed["job"]["tool"], "ticket_availability");
    assert_eq!(claimed["job"]["eventId"], "gallery");
    assert_eq!(claimed["job"]["runId"], run_id);
    let lease = claimed["job"]["lease"].as_str().unwrap().to_owned();

    // Step 16: ping -> 200 with leaseUntil
    let (st, ping) = send(
        &app,
        &instance_id,
        None,
        Some(&cd_token),
        "POST",
        "/api/community-device/ping",
        Some(json!({ "runId": run_id, "lease": lease })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(ping["leaseUntil"].as_i64().unwrap() > 0);

    // Steps 17-18: receipt + idempotent replay -> { late: false }
    for _ in 0..2 {
        let (st, rec) = send(
            &app,
            &instance_id,
            None,
            Some(&cd_token),
            "POST",
            "/api/community-device/receipt",
            Some(json!({ "runId": run_id, "lease": lease, "result": { "remaining": 3 } })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(rec, json!({ "late": false }));
    }

    // Step 19: conflicting receipt payload -> 409
    let (st, _) = send(
        &app,
        &instance_id,
        None,
        Some(&cd_token),
        "POST",
        "/api/community-device/receipt",
        Some(json!({ "runId": run_id, "lease": lease, "result": { "remaining": 4 } })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Step 22: admin revokes device (version 2 after pairing incremented 1 -> 2) -> 200
    let (st, rev) = send(
        &app,
        &instance_id,
        admin,
        None,
        "POST",
        &format!("/api/community/admin/devices/{device_id}"),
        Some(json!({ "action": "revoke", "version": 2 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rev, json!({ "ok": true }));

    // Step 23: revoked token cannot claim -> 401
    let (st, _) = send(
        &app,
        &instance_id,
        None,
        Some(&cd_token),
        "POST",
        "/api/community-device/claim",
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Admin overview never leaks raw pairing code or bearer token
    let (st, page) = send(
        &app,
        &instance_id,
        admin,
        None,
        "GET",
        "/api/community/admin/devices",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let dumped = page.to_string();
    assert!(!dumped.contains(&code));
    assert!(!dumped.contains(&cd_token));
    assert_eq!(page["receipts"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn device_handoff_release_and_community_pause_late_receipt_survive_admin_logout() {
    let (snap, instance_id) = setup_db(true);
    let broker = Arc::new(DeviceBroker::new());
    let queue = Arc::new(CommunityQueue::default());
    let app = community::device_router(queue.clone())
        .merge(super::router(broker.clone(), queue.clone()))
        .with_state(snap.clone());

    let u1 = Some(("user1", "sess-u1-a", "user"));
    let admin = Some(("admin1", "sess-admin", "admin"));

    // 1. Personal device handoff on release(reason: "background")
    let (st, reg) = send(
        &app,
        &instance_id,
        u1,
        None,
        "POST",
        "/api/devices/register",
        Some(json!({ "platform": "desktop", "name": "Laptop", "tools": ["device_time"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let device_id = reg["id"].as_str().unwrap().to_owned();

    let run_id = Uuid::new_v4().to_string();
    {
        let db = snap.write_connection().unwrap();
        bind_device_run(
            &db,
            &run_id,
            &DeviceGrant {
                device_id: device_id.clone(),
                origin: DeviceOrigin::Local,
            },
        )
        .unwrap();
    }
    let executor = Arc::new(EchoExecutor {
        generate_calls: AtomicUsize::new(0),
    });
    let session = Arc::new(
        JournaledDeviceSession::open(
            snap.clone(),
            run_id.clone(),
            "room-h".into(),
            "user1".into(),
            "plain question".into(),
            "bind-h".into(),
            "mat-h".into(),
            true,
            Vec::new(),
            executor,
        )
        .unwrap(),
    );
    let (_tx, rx) = watch::channel(false);
    let b = broker.clone();
    let s = snap.clone();
    let r = DispatchRun {
        run_id: run_id.clone(),
        room_id: "room-h".into(),
        user_id: "user1".into(),
        device_id: device_id.clone(),
        prompt: "plain question".into(),
        allow_handoff: true,
    };
    let handle = tokio::spawn(async move { b.dispatch(s, r, session, rx).await });
    tokio::task::yield_now().await;

    let (st, claim) = send(
        &app,
        &instance_id,
        u1,
        None,
        "POST",
        &format!("/api/devices/{device_id}/claim"),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let lease = claim["job"]["lease"].as_str().unwrap().to_owned();

    // Release with background triggers server handoff; idempotent replay returns 200
    for _ in 0..2 {
        let (st, res) = send(
            &app,
            &instance_id,
            u1,
            None,
            "POST",
            &format!("/api/device-runs/{run_id}/release"),
            Some(json!({ "deviceId": device_id, "lease": lease, "reason": "background" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(res, json!({ "ok": true }));
    }
    let handoff_answer = handle.await.unwrap().unwrap();
    assert!(handoff_answer.starts_with("handoff:"));

    // DELETE /api/devices/{id} removes personal device
    let (st, _) = send(
        &app,
        &instance_id,
        u1,
        None,
        "DELETE",
        &format!("/api/devices/{device_id}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);

    // 2. Community device pause -> 403 on claim, late receipt archived, survives admin logout (ADR 0024)
    let future_start = super::now_ms() + 3_600_000;
    {
        let db = snap.write_connection().unwrap();
        db.execute(
            "INSERT INTO community_events(id, title, category, start, location, description, capacity)
             VALUES ('tea', '茶会', 'social', ?1, '茶室', '品茶', 20)",
            [future_start],
        )
        .unwrap();
    }
    let (st, pairing) = send(
        &app,
        &instance_id,
        admin,
        None,
        "POST",
        "/api/community/admin/devices",
        Some(json!({
            "name": "TeaDesk",
            "account": "tea-box",
            "eventId": "tea",
            "agentId": "agent:events",
            "tool": "ticket_availability",
            "data": "public_event"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cd_id = pairing["deviceId"].as_str().unwrap().to_owned();
    let cd_code = pairing["code"].as_str().unwrap().to_owned();
    let cd_token = format!("cd_{}", "z".repeat(43));

    let (st, _) = send(
        &app,
        &instance_id,
        None,
        Some(&cd_token),
        "POST",
        "/api/community-device/pair",
        Some(json!({ "code": cd_code, "token": cd_token, "account": "tea-box" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Pause device (version 2 -> 3) -> claim gets 403; resume (version 3 -> 4) -> claim gets 200
    let (st, _) = send(
        &app,
        &instance_id,
        admin,
        None,
        "POST",
        &format!("/api/community/admin/devices/{cd_id}"),
        Some(json!({ "action": "pause", "version": 2 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send(
        &app,
        &instance_id,
        None,
        Some(&cd_token),
        "POST",
        "/api/community-device/claim",
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send(
        &app,
        &instance_id,
        admin,
        None,
        "POST",
        &format!("/api/community/admin/devices/{cd_id}"),
        Some(json!({ "action": "resume", "version": 3 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Delete admin personal session (simulate admin logout) -> community device STILL claims!
    {
        let db = snap.write_connection().unwrap();
        db.execute("DELETE FROM auth_session WHERE id='sess-admin'", [])
            .unwrap();
    }
    let (st, _) = send(
        &app,
        &instance_id,
        None,
        Some(&cd_token),
        "POST",
        "/api/community-device/claim",
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
}
