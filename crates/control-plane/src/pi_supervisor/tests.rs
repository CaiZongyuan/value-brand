use std::{path::PathBuf, sync::Arc, time::Duration};

use axum::{
    Router,
    body::Body,
    http::{
        Request, StatusCode,
        header::{ACCEPT, CONTENT_TYPE},
    },
};
use rusqlite::params;
use serde_json::{Value, json};
use tempfile::tempdir;
use tokio::sync::mpsc;
use tower::ServiceExt;
use uuid::Uuid;

use super::{
    PiError, PiSupervisor, PiSupervisorConfig, WorkerRuntimeKind,
    framing::{
        FrameDecoder, FramingError, MAX_FRAME_BYTES, MockScriptStep, MockToolCallSpec,
        PROTOCOL_VERSION, RunStartParams, RunStreamEvent, TurnStreamParams, WorkerModelConfig,
        WorkerToolDefinition, encode_frame, rpc_error_codes,
    },
    runner::{ChatRunPump, PiModelTurnExecutor, ToolRunScope, make_host_tool_callback},
    widget_model::{WidgetModelState, router_with_state},
};
use crate::{
    AuthSession, Snapshot, VerifiedIdentity,
    devices::{DeviceSession, DeviceStep, DeviceStepResult, JournaledDeviceSession},
    migrations::{self, InitOptions},
    models::{ModelEnvConfig, ModelRuntime},
    social,
};

fn prebuilt_worker_path() -> PathBuf {
    let primary = PathBuf::from(r"D:\Projects\Agents\value-brand\dist\pi-worker.min.mjs");
    if primary.is_file() {
        return primary;
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../dist/pi-worker.min.mjs")
}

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
    accept: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, String, Option<String>) {
    let mut builder = Request::builder().method(method).uri(path);
    if let Some(a) = accept {
        builder = builder.header(ACCEPT, a);
    }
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
    let ct = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned(), ct)
}

// ============================================================================
// 1. Framing Codec Unit Tests (Byte-for-Byte Parity with framing.ts)
// ============================================================================

#[test]
fn framing_codec_fragmentation_coalescing_utf8_and_limits() {
    let msg1 = json!({
        "jsonrpc": "2.0",
        "method": "run.delta",
        "params": { "runId": "r1", "text": "柔焦花园 🌸 café" }
    });
    let msg2 = json!({
        "jsonrpc": "2.0",
        "id": 42,
        "result": { "ok": true, "nested": [1, 2, 3] }
    });

    let f1 = encode_frame(&msg1, MAX_FRAME_BYTES).unwrap();
    let f2 = encode_frame(&msg2, MAX_FRAME_BYTES).unwrap();
    // Exact 4-byte BE length header verification
    let payload1 = serde_json::to_vec(&msg1).unwrap();
    assert_eq!(&f1[..4], &(payload1.len() as u32).to_be_bytes());
    assert_eq!(&f1[4..], payload1.as_slice());

    let mut combined = Vec::new();
    combined.extend_from_slice(&f1);
    combined.extend_from_slice(&f2);

    // 1-byte fragmented streaming decode
    let mut decoder = FrameDecoder::new(MAX_FRAME_BYTES);
    let mut decoded = Vec::new();
    for byte in &combined {
        decoded.extend(decoder.push(&[*byte]).unwrap());
    }
    assert_eq!(decoded, vec![msg1.clone(), msg2.clone()]);
    assert_eq!(decoder.pending_bytes(), 0);

    // Coalesced single push
    assert_eq!(decoder.push(&combined).unwrap(), vec![msg1, msg2]);

    // 0-byte frame rejected immediately
    let zero_hdr = 0u32.to_be_bytes();
    assert_eq!(
        decoder.push(&zero_hdr).unwrap_err(),
        FramingError::EmptyFrame
    );

    // >16 MiB frame rejected fail-fast on header read
    let huge_hdr = ((MAX_FRAME_BYTES + 1) as u32).to_be_bytes();
    assert_eq!(
        decoder.push(&huge_hdr).unwrap_err(),
        FramingError::FrameTooLarge {
            len: MAX_FRAME_BYTES + 1,
            max: MAX_FRAME_BYTES,
        }
    );

    // Oversized encode rejected
    assert!(matches!(
        encode_frame(&json!({ "data": "x".repeat(100) }), 32),
        Err(FramingError::FrameTooLarge { .. })
    ));
}

// ============================================================================
// 2. Clean Degraded Mode (`PI_WORKER_DISABLE=1`)
// ============================================================================

#[tokio::test]
async fn supervisor_disabled_degrades_cleanly_with_zero_workers() {
    let sup = PiSupervisor::new(PiSupervisorConfig {
        disabled: true,
        ..Default::default()
    });
    assert!(sup.is_disabled());
    assert_eq!(sup.active_worker_count(), 0);
    assert!(matches!(sup.ping(Some(1)).await, Err(PiError::Disabled)));
    assert_eq!(sup.active_worker_count(), 0);
}

// ============================================================================
// 3. REAL End-to-End Rust -> `node dist/pi-worker.min.mjs` IPC Integration Tests
// ============================================================================

#[tokio::test]
async fn real_pi_worker_ipc_turn_stream_bidirectional_tool_call_cancel_and_idle_scale_to_zero() {
    let worker_path = prebuilt_worker_path();
    assert!(
        worker_path.is_file(),
        "prebuilt Pi worker bundle must exist at {}",
        worker_path.display()
    );
    let (dir, state) = test_db();
    let (u1, _s1) = create_session(&state, "user1@example.test");

    // Seed a personal memory & room so real bidirectional `host.tool_call` queries SQLite in Rust!
    let room_id = Uuid::new_v4().to_string();
    {
        let db = state.write_connection().unwrap();
        let now = crate::models::metering::now_ms();
        db.execute(
            "INSERT INTO chat_rooms(id, kind, title, ownerId, updatedAt, audienceVersion, lastSeq, closed)
             VALUES (?1, 'main', '主对话', ?2, ?3, 1, 0, 0)",
            params![&room_id, &u1, now],
        )
        .unwrap();
        db.execute(
            "INSERT INTO chat_members(roomId, participantId, kind, startSeq, readSeq)
             VALUES (?1, ?2, 'human', 1, 0), (?1, ?3, 'agent', 1, 0)",
            params![&room_id, &u1, format!("agent:{u1}")],
        )
        .unwrap();
        db.execute(
            "INSERT INTO personal_entries(owner, kind, id, data) VALUES (?1, 'memory', 'mem-1', ?2)",
            params![
                &u1,
                json!({ "id": "mem-1", "text": "喜欢周末去西岸看摄影展", "updated": now }).to_string()
            ],
        )
        .unwrap();
    }

    let sup = PiSupervisor::new(PiSupervisorConfig {
        runtime: WorkerRuntimeKind::Node,
        worker_path,
        // Short 250ms idle TTL to verify real idle scale-to-zero!
        idle_ttl: Duration::from_millis(250),
        max_concurrent: 2,
        disabled: false,
        startup_timeout: Duration::from_secs(15),
        agent_dir: Some(dir.path().join("agent")),
        extra_env: Default::default(),
    });

    // Initially 0 spawned workers (lazy on-demand!)
    assert_eq!(sup.active_worker_count(), 0);

    // 1) Handshake + Ping lazily spawns 1 real Node worker process
    let hs = sup.handshake_info().await.unwrap();
    assert_eq!(hs.protocol_version, PROTOCOL_VERSION);
    assert_eq!(hs.runtime, "node");
    assert_eq!(sup.active_worker_count(), 1);
    let pid1 = sup.worker_pid().await.unwrap();
    assert!(pid1 > 0);

    let pong = sup.ping(Some(98765)).await.unwrap();
    assert!(pong.ok);
    assert_eq!(pong.echo_ts, Some(98765));

    // 2) Mode 1 `turn.stream` with mock thinking + text + tool call
    let (evt_tx, mut evt_rx) = mpsc::unbounded_channel();
    let turn_res = sup
        .turn_stream(
            TurnStreamParams {
                run_id: "rust-turn-1".into(),
                model: WorkerModelConfig {
                    mode: Some("mock".into()),
                    id: "faux-1".into(),
                    reasoning: Some(true),
                    mock_thinking: Some("分析设备工具需求".into()),
                    mock_response: Some("正在为您查看本机时间。".into()),
                    mock_tool_calls: Some(vec![MockToolCallSpec {
                        id: Some("tc-rust-1".into()),
                        name: "device_time".into(),
                        arguments: json!({}),
                    }]),
                    ..Default::default()
                },
                reasoning: Some("low".into()),
                system_prompt: None,
                messages: vec![json!({ "role": "user", "content": "现在几点？" })],
                tools: Some(vec![WorkerToolDefinition {
                    name: "device_time".into(),
                    description: "Read local time".into(),
                    parameters: json!({ "type": "object", "properties": {}, "additionalProperties": false }),
                    replay: None,
                    max_output_bytes: None,
                }]),
                purpose: Some("device".into()),
                clamp_to_context: None,
                max_output_bytes: None,
                max_tokens: None,
                timeout_ms: Some(15_000),
                request_id: None,
                headers: None,
                strip_reply_header: None,
            },
            Some(evt_tx),
        )
        .await
        .unwrap();

    assert_eq!(turn_res.text, "正在为您查看本机时间。");
    assert_eq!(turn_res.thinking.as_deref(), Some("分析设备工具需求"));
    assert_eq!(turn_res.tool_calls.len(), 1);
    assert_eq!(turn_res.tool_calls[0].name, "device_time");
    assert!(turn_res.usage.total_tokens > 0);

    let mut seen_delta = false;
    let mut seen_thinking = false;
    let mut seen_tool = false;
    let mut seen_done = false;
    while let Ok(evt) = evt_rx.try_recv() {
        match evt {
            RunStreamEvent::Delta { .. } => seen_delta = true,
            RunStreamEvent::Thinking { .. } => seen_thinking = true,
            RunStreamEvent::ToolCall { .. } => seen_tool = true,
            RunStreamEvent::Done { .. } => seen_done = true,
            _ => {}
        }
    }
    assert!(seen_delta && seen_thinking && seen_tool && seen_done);

    // 3) Mode 2 `run.start` with REAL bidirectional `host.tool_call` into Rust SQLite domain!
    let scope = ToolRunScope {
        run_id: "rust-durable-1".into(),
        room_id: room_id.clone(),
        room_kind: "main".into(),
        requester_id: u1.clone(),
        requester_role: "user".into(),
        agent_id: format!("agent:{u1}"),
        audience_version: 1,
        allowed_tools: vec!["personal_memories_list".into()],
    };
    let tool_cb = make_host_tool_callback(state.clone(), scope);
    let (run_tx, mut run_rx) = mpsc::unbounded_channel();

    let run_res = sup
        .start_run(
            RunStartParams {
                run_id: "rust-durable-1".into(),
                run_token: "tok-verified-rust-1".into(),
                agent_dir: None,
                sqlite_path: Some(
                    dir.path()
                        .join("durable-tool-run.sqlite")
                        .to_string_lossy()
                        .into_owned(),
                ),
                binding: "bind-rust-1".into(),
                context_digest: "ctx-rust-1".into(),
                model: WorkerModelConfig {
                    mode: Some("mock".into()),
                    id: "faux-1".into(),
                    mock_script: Some(vec![
                        MockScriptStep {
                            text: Some("先读取您的个人偏好。".into()),
                            tool_calls: Some(vec![MockToolCallSpec {
                                id: Some("call-mem-1".into()),
                                name: "personal_memories_list".into(),
                                arguments: json!({}),
                            }]),
                            stop_reason: Some("toolUse".into()),
                            ..Default::default()
                        },
                        MockScriptStep {
                            text: Some("已根据您的西岸摄影展偏好准备好推荐！".into()),
                            stop_reason: Some("stop".into()),
                            ..Default::default()
                        },
                    ]),
                    ..Default::default()
                },
                reasoning: Some("off".into()),
                instructions: Some("Use personal_memories_list.".into()),
                input: "周末推荐去哪？".into(),
                history: None,
                tools: Some(vec![WorkerToolDefinition {
                    name: "personal_memories_list".into(),
                    description: "List user memories".into(),
                    parameters: json!({ "type": "object", "properties": {}, "additionalProperties": false }),
                    replay: Some("safe".into()),
                    max_output_bytes: None,
                }]),
                max_turns: Some(4),
                max_tool_calls: Some(4),
                max_output_bytes: None,
                max_tool_input_bytes: None,
                max_tool_output_bytes: None,
                timeout_ms: Some(20_000),
                stream_timeout_ms: Some(15_000),
                partial_interval_ms: Some(20),
                resume_release_id: None,
                strip_reply_header: None,
                calendar_request: None,
            },
            Some(run_tx),
            Some(tool_cb),
        )
        .await
        .unwrap();

    assert_eq!(run_res.status, "done");
    assert!(!run_res.replayed);
    assert!(run_res.text.as_deref().unwrap_or("").contains("西岸摄影展"));
    let mut saw_tool_done = false;
    while let Ok(evt) = run_rx.try_recv() {
        if let RunStreamEvent::Status { status, .. } = evt
            && status == "tool_done"
        {
            saw_tool_done = true;
        }
    }
    assert!(
        saw_tool_done,
        "expected real host.tool_call round-trip to emit tool_done"
    );

    // 4) `run.cancel` cancels a slow streaming turn cleanly
    let sup_cancel = sup.clone();
    let slow_task = tokio::spawn(async move {
        sup_cancel
            .turn_stream(
                TurnStreamParams {
                    run_id: "rust-cancel-turn".into(),
                    model: WorkerModelConfig {
                        mode: Some("mock".into()),
                        id: "faux-1".into(),
                        mock_response: Some("缓慢输出的文本内容 ".repeat(60)),
                        mock_tokens_per_second: Some(5),
                        ..Default::default()
                    },
                    reasoning: None,
                    system_prompt: None,
                    messages: vec![json!({ "role": "user", "content": "slow" })],
                    tools: None,
                    purpose: Some("chat".into()),
                    clamp_to_context: None,
                    max_output_bytes: None,
                    max_tokens: None,
                    timeout_ms: Some(15_000),
                    request_id: None,
                    headers: None,
                    strip_reply_header: None,
                },
                None,
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(80)).await;
    let cancel_ack = sup
        .cancel_run("rust-cancel-turn", Some("user stop"))
        .await
        .unwrap();
    assert!(cancel_ack.ok);
    let slow_outcome = slow_task.await.unwrap();
    assert!(matches!(
        slow_outcome,
        Err(PiError::Rpc { code, .. }) if code == rpc_error_codes::RUN_CANCELLED
    ));

    // 5) Idle scale-to-zero! With idle_ttl = 250ms, waiting ~600ms MUST scale workers to 0!
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(
        sup.active_worker_count(),
        0,
        "idle supervisor MUST scale down to 0 running worker processes"
    );
    assert!(sup.worker_pid().await.is_none());

    // 6) Next RPC lazily respawns a brand-new worker process cleanly!
    let pong2 = sup.ping(Some(555)).await.unwrap();
    assert!(pong2.ok);
    assert_eq!(sup.active_worker_count(), 1);
    let pid2 = sup.worker_pid().await.unwrap();
    assert_ne!(pid1, pid2, "respawned worker must be a fresh process");

    sup.shutdown().await;
    assert_eq!(sup.active_worker_count(), 0);
}

// ============================================================================
// 4. PiModelTurnExecutor (ADR 0023) & ChatRunPump End-to-End Integration
// ============================================================================

#[tokio::test]
async fn device_turn_executor_and_chat_run_pump_via_real_pi_worker() {
    let worker_path = prebuilt_worker_path();
    let (dir, state) = test_db();
    let (u1, s1) = create_session(&state, "user1@example.test");

    let models = ModelRuntime::open_with_config(
        &state,
        Some(dir.path().to_path_buf()),
        ModelEnvConfig::mock_default(),
        false,
    )
    .unwrap();
    let sup = PiSupervisor::new(PiSupervisorConfig {
        runtime: WorkerRuntimeKind::Node,
        worker_path,
        idle_ttl: Duration::from_secs(10),
        max_concurrent: 2,
        disabled: false,
        startup_timeout: Duration::from_secs(15),
        agent_dir: Some(dir.path().join("agent")),
        extra_env: Default::default(),
    });

    // A. ADR 0023 `JournaledDeviceSession` + `PiModelTurnExecutor`
    let executor = Arc::new(PiModelTurnExecutor::new(
        state.clone(),
        models.clone(),
        sup.clone(),
    ));
    let session = JournaledDeviceSession::open(
        state.clone(),
        "dev-run-1".into(),
        "room-dev".into(),
        u1.clone(),
        "帮我看下设备日程".into(),
        "bind-dev".into(),
        "mat-dev".into(),
        true,
        Vec::new(),
        executor,
    )
    .unwrap();
    let step_res = session
        .step(DeviceStep::Generate { round: 0 })
        .await
        .unwrap();
    match step_res {
        DeviceStepResult::Turn { turn } => {
            assert!(turn.text.contains("帮我看下设备日程"));
            assert!(turn.calls.is_empty());
        }
        other => panic!("unexpected step result: {other:?}"),
    }
    assert_eq!(
        session.step(DeviceStep::Finish).await.unwrap(),
        DeviceStepResult::Done
    );
    assert!(session.answer().unwrap().contains("帮我看下设备日程"));

    // B. `ChatRunPump` draining a real `social::router()` message -> assistant reply + settled metering!
    let social_app = social::router().with_state(state.clone());
    let (st, raw, _) = send_req(
        &social_app,
        "POST",
        "/api/conversations",
        Some(&s1),
        None,
        Some(json!({ "kind": "main" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let room_id = serde_json::from_str::<Value>(&raw).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let pump = ChatRunPump::new(
        state.clone(),
        models.clone(),
        sup.clone(),
        Some(dir.path().join("agent")),
    );
    let (shut_tx, shut_rx) = tokio::sync::watch::channel(false);
    let pump_handle = pump.spawn(shut_rx);

    let (st, _, _) = send_req(
        &social_app,
        "POST",
        &format!("/api/conversations/{room_id}/messages"),
        Some(&s1),
        None,
        Some(json!({ "text": "你好 Fioly", "clientMessageId": "m-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Wait up to 8s for ChatRunPump + real Pi worker to settle the reply!
    let mut final_text = None;
    for _ in 0..80 {
        let row: Option<(String, String)> = state
            .read_connection()
            .unwrap()
            .query_row(
                "SELECT m.status, m.text FROM chat_messages m
                 JOIN chat_runs r ON r.replyId=m.id
                 WHERE r.roomId=?1 ORDER BY r.rowid DESC LIMIT 1",
                [&room_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok();
        if let Some((status, text)) = row
            && status == "sent"
        {
            final_text = Some(text);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let answer = final_text.expect("ChatRunPump should finish assistant reply");
    assert!(answer.contains("你好 Fioly"));

    // Verify metering settled cleanly in `agent_model_calls`!
    let settled_calls: i64 = state
        .read_connection()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM agent_model_calls WHERE subject=?1 AND state='settled' AND totalTokens>0",
            [&u1],
            |r| r.get(0),
        )
        .unwrap();
    assert!(settled_calls >= 2);

    let _ = shut_tx.send(true);
    let _ = pump_handle.await;
    sup.shutdown().await;
}

// ============================================================================
// 5. `POST /api/light-apps/model` JSON & NDJSON Contract Tests (`widget-flow.jsonl`)
// ============================================================================

#[tokio::test]
async fn widget_model_json_ndjson_recovery_cache_and_real_worker_turn_stream() {
    let worker_path = prebuilt_worker_path();
    let (dir, state) = test_db();
    let (_u1, s1) = create_session(&state, "user1@example.test");
    let (_u1_again, s1_other_session) = create_session(&state, "user1@example.test");

    let models = ModelRuntime::open_with_config(
        &state,
        Some(dir.path().to_path_buf()),
        ModelEnvConfig::mock_default(),
        false,
    )
    .unwrap();
    let sup = PiSupervisor::new(PiSupervisorConfig {
        runtime: WorkerRuntimeKind::Node,
        worker_path,
        idle_ttl: Duration::from_secs(10),
        max_concurrent: 2,
        disabled: false,
        startup_timeout: Duration::from_secs(15),
        agent_dir: Some(dir.path().join("agent")),
        extra_env: Default::default(),
    });

    // Enable real worker IPC even in mock mode to exercise full `POST /api/light-apps/model` -> `PiSupervisor::turn_stream`!
    let wstate = WidgetModelState::new(models, sup.clone()).with_worker_in_mock(true);
    let app = router_with_state(wstate).with_state(state.clone());

    // 1. Unauthenticated -> 401
    let (st, _, _) = send_req(
        &app,
        "POST",
        "/api/light-apps/model",
        None,
        None,
        Some(json!({ "purpose": "develop", "prompt": "chart" })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 2. Develop chart with requestId -> 200 HTML
    let (st, raw, _) = send_req(
        &app,
        "POST",
        "/api/light-apps/model?requestId=chart",
        Some(&s1),
        None,
        Some(json!({ "purpose": "develop", "prompt": "做一个图表" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "body: {raw}");
    let body: Value = serde_json::from_str(&raw).unwrap();
    let html = body["text"].as_str().unwrap().to_owned();
    assert!(html.contains("<title>进度图表</title>"));

    // 3. Same session replay -> returns cached result cleanly
    let (st, raw2, _) = send_req(
        &app,
        "POST",
        "/api/light-apps/model?requestId=chart",
        Some(&s1),
        None,
        Some(json!({ "purpose": "develop", "prompt": "做一个图表" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(serde_json::from_str::<Value>(&raw2).unwrap()["text"], html);

    // 4. Different login session for same user trying to recover cached result -> 409!
    let (st, _, _) = send_req(
        &app,
        "POST",
        "/api/light-apps/model?requestId=chart",
        Some(&s1_other_session),
        None,
        Some(json!({ "purpose": "develop", "prompt": "做一个图表" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // 5. Same requestId with different purpose -> 409
    let (st, _, _) = send_req(
        &app,
        "POST",
        "/api/light-apps/model?requestId=chart",
        Some(&s1),
        None,
        Some(json!({ "purpose": "project", "prompt": "做一个图表" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // 6. Duplicate or mismatched requestId query params -> 400
    let (st, _, _) = send_req(
        &app,
        "POST",
        "/api/light-apps/model?requestId=one&requestId=two",
        Some(&s1),
        None,
        Some(json!({ "purpose": "ask", "prompt": "怎么用" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _, _) = send_req(
        &app,
        "POST",
        "/api/light-apps/model?requestId=one",
        Some(&s1),
        None,
        Some(json!({ "requestId": "two", "purpose": "ask", "prompt": "怎么用" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // 7. Purpose `ask` returns exact mock echo
    let (st, ask_raw, _) = send_req(
        &app,
        "POST",
        "/api/light-apps/model?requestId=help",
        Some(&s1),
        None,
        Some(json!({ "purpose": "ask", "prompt": "怎么用" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        serde_json::from_str::<Value>(&ask_raw).unwrap()["text"],
        "【开发示例 · 回显】怎么用"
    );

    // 8. NDJSON streaming with `Accept: application/x-ndjson`!
    let (st, ndjson_raw, ct) = send_req(
        &app,
        "POST",
        "/api/light-apps/model?requestId=stream-ledger",
        Some(&s1),
        Some("application/x-ndjson, application/json"),
        Some(json!({ "purpose": "develop", "prompt": "做个旅行记账本" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(ct.as_deref().unwrap_or("").contains("application/x-ndjson"));
    let lines: Vec<Value> = ndjson_raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(
        lines.len() >= 2,
        "expected progress + final text NDJSON frames: {ndjson_raw}"
    );
    assert!(lines.first().unwrap().get("characters").is_some());
    assert!(
        lines
            .last()
            .unwrap()
            .get("text")
            .and_then(Value::as_str)
            .unwrap()
            .contains(r#"data-bind="ledgerTotal""#)
    );

    sup.shutdown().await;
}

#[tokio::test]
async fn chat_run_pump_aborts_commit_when_group_audience_changes_and_rejects_unauthorized_tool_scope()
 {
    let (dir, state) = test_db();
    let (u1, _s1) = create_session(&state, "user1@example.test");

    // Seed a group room where audienceVersion will change before commit.
    let room_id = Uuid::new_v4().to_string();
    let src_id = Uuid::new_v4().to_string();
    let rep_id = Uuid::new_v4().to_string();
    let run_id = Uuid::new_v4().to_string();
    let now = crate::models::metering::now_ms();
    {
        let db = state.write_connection().unwrap();
        db.execute(
            "INSERT INTO chat_rooms(id, kind, title, ownerId, updatedAt, audienceVersion, lastSeq, closed)
             VALUES (?1, 'group', '测试群', ?2, ?3, 2, 2, 0)",
            params![&room_id, &u1, now],
        )
        .unwrap();
        db.execute(
            "INSERT INTO chat_members(roomId, participantId, kind, startSeq, readSeq)
             VALUES (?1, ?2, 'human', 1, 0), (?1, ?3, 'agent', 1, 0)",
            params![&room_id, &u1, format!("agent:{u1}")],
        )
        .unwrap();
        let sender_h = json!({ "id": &u1, "kind": "human", "name": "安然" }).to_string();
        let sender_a =
            json!({ "id": format!("agent:{u1}"), "kind": "agent", "name": "Fio" }).to_string();
        db.execute(
            "INSERT INTO chat_messages(id, conversationId, seq, senderId, sender, createdAt, text, status, mentions, attachments)
             VALUES (?1, ?2, 1, ?3, ?4, ?5, '群里讨论', 'sent', '[]', '[]')",
            params![&src_id, &room_id, &u1, &sender_h, now],
        )
        .unwrap();
        db.execute(
            "INSERT INTO chat_messages(id, conversationId, seq, senderId, sender, createdAt, text, status, mentions, attachments, runId)
             VALUES (?1, ?2, 2, ?3, ?4, ?5, '', 'streaming', '[]', '[]', ?6)",
            params![&rep_id, &room_id, format!("agent:{u1}"), &sender_a, now, &run_id],
        )
        .unwrap();
        // Run was queued at audienceVersion=1, while room is now at audienceVersion=2!
        db.execute(
            "INSERT INTO chat_runs(id, roomId, requesterId, agentId, sourceId, replyId, audienceVersion, status)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, 'queued')",
            params![&run_id, &room_id, &u1, format!("agent:{u1}"), &src_id, &rep_id],
        )
        .unwrap();
    }

    // Personal memory tool MUST be refused inside a group room (private-room isolation)!
    let group_scope = ToolRunScope {
        run_id: run_id.clone(),
        room_id: room_id.clone(),
        room_kind: "group".into(),
        requester_id: u1.clone(),
        requester_role: "user".into(),
        agent_id: format!("agent:{u1}"),
        audience_version: 2,
        allowed_tools: vec!["personal_memories_list".into()],
    };
    let tool_res = super::runner::execute_domain_tool(
        &state,
        &group_scope,
        "personal_memories_list",
        &json!({}),
    );
    assert!(!tool_res.ok);

    // ChatRunPump MUST refuse to run/commit when audienceVersion mismatched -> marks run & reply stopped!
    let models = ModelRuntime::open_with_config(
        &state,
        Some(dir.path().to_path_buf()),
        ModelEnvConfig::mock_default(),
        false,
    )
    .unwrap();
    let sup = PiSupervisor::new(PiSupervisorConfig {
        disabled: true,
        ..Default::default()
    });
    let pump = ChatRunPump::new(state.clone(), models, sup, None);
    pump.process_run_by_id(&run_id).await;

    let (run_status, msg_status): (String, String) = state
        .read_connection()
        .unwrap()
        .query_row(
            "SELECT r.status, m.status FROM chat_runs r JOIN chat_messages m ON m.id=r.replyId WHERE r.id=?1",
            [&run_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(run_status, "stopped");
    assert_eq!(msg_status, "stopped");
}

#[tokio::test]
async fn dataspace_records_upsert_tool_enforces_receipts_cas_unique_key_and_notifier() {
    use crate::dataspace::SpaceNotifier;

    let (dir, state) = test_db();
    let _keep = dir;
    let u1: String = state
        .read_connection()
        .unwrap()
        .query_row(
            "SELECT id FROM auth_user WHERE email='user1@example.test'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let room_id = format!("room-ds-{}", Uuid::new_v4().simple());
    let space_id = format!("sp-tool-{}", Uuid::new_v4().simple());
    let now = 1_770_000_000_000i64;
    {
        let db = state.write_connection().unwrap();
        db.execute(
            "INSERT INTO chat_rooms(id, kind, title, ownerId, updatedAt, audienceVersion, lastSeq, closed)
             VALUES (?1, 'main', '主对话', ?2, ?3, 1, 0, 0)",
            params![&room_id, &u1, now],
        )
        .unwrap();
        db.execute(
            "INSERT INTO chat_members(roomId, participantId, kind, startSeq, readSeq)
             VALUES (?1, ?2, 'human', 0, 0), (?1, ?3, 'agent', 0, 0)",
            params![&room_id, &u1, format!("agent:{u1}")],
        )
        .unwrap();
        db.execute(
            "INSERT INTO data_spaces(space_id, app_id, owner_id, mode, title, created_at, updated_at)
             VALUES (?1, 'pilates', ?2, 'shared', 'Tool Space', ?3, ?3)",
            params![&space_id, &u1, now],
        )
        .unwrap();
        db.execute(
            "INSERT INTO data_space_members(space_id, user_id, role, grant_id, created_at)
             VALUES (?1, ?2, 'owner', 'grant-u1', ?3)",
            params![&space_id, &u1, now],
        )
        .unwrap();
    }

    let scope = ToolRunScope {
        run_id: "run-tool-ds".into(),
        room_id,
        room_kind: "main".into(),
        requester_id: u1.clone(),
        requester_role: "user".into(),
        agent_id: format!("agent:{u1}"),
        audience_version: 1,
        allowed_tools: vec!["dataspace_records_upsert".into()],
    };

    let mut rx = SpaceNotifier::shared().subscribe();

    // 1. Insert with opId + uniqueKey succeeds, writes app_op_receipts, and emits SpaceHint.
    let insert_args = json!({
        "spaceId": &space_id,
        "collection": "slots",
        "recordId": "slot-1",
        "opId": "op-insert-1",
        "uniqueKey": "coach-lin-2027-01-02T10:00",
        "body": { "coach": "Lin Xin", "member": "M-101" }
    });
    let res1 = super::runner::execute_domain_tool(
        &state,
        &scope,
        "dataspace_records_upsert",
        &insert_args,
    );
    assert!(res1.ok, "unexpected error: {:?}", res1.error);
    let parsed1: Value = serde_json::from_str(res1.content.as_deref().unwrap()).unwrap();
    assert_eq!(parsed1["result"]["revision"], 1);
    assert_eq!(parsed1["result"]["replayed"], false);

    // Confirm SpaceHint was emitted for our space
    let mut saw_hint = false;
    while let Ok(h) = rx.try_recv() {
        if h.space_id == space_id && h.head_seq == 1 {
            saw_hint = true;
            break;
        }
    }
    assert!(saw_hint, "expected SpaceNotifier broadcast from tool_dataspace_upsert");

    // 2. Idempotent replay with identical opId + payload returns replayed=true without advancing revision.
    let replay = super::runner::execute_domain_tool(
        &state,
        &scope,
        "dataspace_records_upsert",
        &insert_args,
    );
    assert!(replay.ok, "replay failed: {:?}", replay.error);
    let parsed_replay: Value = serde_json::from_str(replay.content.as_deref().unwrap()).unwrap();
    assert_eq!(parsed_replay["result"]["revision"], 1);
    assert_eq!(parsed_replay["result"]["replayed"], true);

    // 3. Duplicate uniqueKey on a second record MUST fail with unique_key_conflict.
    let dup_uk = super::runner::execute_domain_tool(
        &state,
        &scope,
        "dataspace_records_upsert",
        &json!({
            "spaceId": &space_id,
            "collection": "slots",
            "recordId": "slot-2",
            "opId": "op-insert-2",
            "uniqueKey": "coach-lin-2027-01-02T10:00",
            "body": { "coach": "Lin Xin", "member": "M-102" }
        }),
    );
    assert!(!dup_uk.ok);
    assert!(
        dup_uk.error.as_deref().unwrap_or("").contains("unique_key_conflict"),
        "expected unique_key_conflict, got {:?}",
        dup_uk.error
    );

    // 4. Stale baseRevision CAS update MUST fail with revision_conflict; valid baseRevision=1 succeeds.
    let stale_upd = super::runner::execute_domain_tool(
        &state,
        &scope,
        "dataspace_records_upsert",
        &json!({
            "spaceId": &space_id,
            "collection": "slots",
            "recordId": "slot-1",
            "opId": "op-upd-stale",
            "baseRevision": 99,
            "body": { "coach": "Lin Xin", "member": "M-101", "note": "stale" }
        }),
    );
    assert!(!stale_upd.ok);
    assert!(
        stale_upd.error.as_deref().unwrap_or("").contains("version_conflict"),
        "expected version_conflict, got {:?}",
        stale_upd.error
    );

    let ok_upd = super::runner::execute_domain_tool(
        &state,
        &scope,
        "dataspace_records_upsert",
        &json!({
            "spaceId": &space_id,
            "collection": "slots",
            "recordId": "slot-1",
            "opId": "op-upd-ok",
            "baseRevision": 1,
            "body": { "coach": "Lin Xin", "member": "M-101", "note": "confirmed" }
        }),
    );
    assert!(ok_upd.ok, "valid CAS update failed: {:?}", ok_upd.error);
    let parsed_upd: Value = serde_json::from_str(ok_upd.content.as_deref().unwrap()).unwrap();
    assert_eq!(parsed_upd["result"]["revision"], 2);
}
