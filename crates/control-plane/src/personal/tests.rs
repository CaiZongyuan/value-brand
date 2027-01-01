use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request},
};
use rusqlite::params;
use serde_json::{Value, json};
use tower::ServiceExt;

use super::*;
use crate::{
    AuthSession, Snapshot, User, VerifiedIdentity,
    migrations::{InitOptions, initialize_with_options},
    social::ensure_main_room,
};

struct Harness {
    _dir: tempfile::TempDir,
    state: Snapshot,
    app: Router,
    alice: (User, AuthSession),
    bob: (User, AuthSession),
    admin: (User, AuthSession),
}

impl Harness {
    fn new(community: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.sqlite");
        let instance_id = initialize_with_options(
            &path,
            InitOptions {
                production: false,
                seed_demo: false,
                bootstrap_file: None,
            },
        )
        .unwrap();
        let state = Snapshot::writable(&path, community).unwrap();
        let make_user = |id: &str, name: &str, email: &str, role: &str, sid: &str| {
            let db = state.write_connection().unwrap();
            db.execute(
                "INSERT INTO auth_user(id,name,email,emailVerified,createdAt,updatedAt,role)
                 VALUES (?1,?2,?3,0,'2027-01-01T00:00:00.000Z','2027-01-01T00:00:00.000Z',?4)",
                params![id, name, email, role],
            )
            .unwrap();
            db.execute(
                "INSERT INTO auth_session(id,expiresAt,token,createdAt,updatedAt,userId)
                 VALUES (?1,'2099-01-01T00:00:00.000Z',?2,'2027-01-01T00:00:00.000Z','2027-01-01T00:00:00.000Z',?3)",
                params![sid, format!("tok-{sid}"), id],
            )
            .unwrap();
            (
                User {
                    id: id.into(),
                    name: name.into(),
                    email: email.into(),
                    role: role.into(),
                },
                AuthSession {
                    instance_id: instance_id.clone(),
                    user_id: id.into(),
                    session_id: sid.into(),
                    expires_at: "2099-01-01T00:00:00.000Z".into(),
                    role: role.into(),
                },
            )
        };
        let alice = make_user("alice", "安然", "alice@example.test", "user", "sess-alice");
        let bob = make_user("bob", "小夏", "bob@example.test", "user", "sess-bob");
        let admin = make_user(
            "admin",
            "林顾问",
            "admin@example.test",
            "admin",
            "sess-admin",
        );
        let app = router().with_state(state.clone());
        Self {
            _dir: dir,
            state,
            app,
            alice,
            bob,
            admin,
        }
    }

    async fn call(
        &self,
        who: &(User, AuthSession),
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut req = Request::builder().method(method).uri(uri);
        if body.is_some() {
            req = req.header("content-type", "application/json");
        }
        let body_bytes = body.map(|v| v.to_string()).unwrap_or_default();
        let mut request = req.body(Body::from(body_bytes)).unwrap();
        request.extensions_mut().insert(VerifiedIdentity {
            instance_id: self.state.instance_id.clone(),
            user_id: who.0.id.clone(),
        });
        request.extensions_mut().insert(who.0.clone());
        request.extensions_mut().insert(who.1.clone());
        let resp = self.app.clone().oneshot(request).await.unwrap();
        let status = resp.status().as_u16();
        let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let json_val = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, json_val)
    }

    async fn get(&self, who: &(User, AuthSession), uri: &str) -> (u16, Value) {
        self.call(who, Method::GET, uri, None).await
    }

    async fn post(&self, who: &(User, AuthSession), uri: &str, body: Value) -> (u16, Value) {
        self.call(who, Method::POST, uri, Some(body)).await
    }
}

#[tokio::test]
async fn memory_crud_withdrawal_marker_blocks_reextraction_and_works_without_model() {
    let h = Harness::new(false);

    // Reject secrets in memory
    assert_eq!(
        h.post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "sec-1", "action": "memory", "text": "我的 API_KEY 是 sk-1234567890" })
        )
        .await
        .0,
        400
    );

    // Sensitive memory generates a pending confirmation card, not an immediate memory
    let (st, card_ref) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "sens-1", "action": "memory", "text": "我对花生过敏" }),
        )
        .await;
    assert_eq!(st, 200);
    let (_, dash) = h.get(&h.alice, "/api/personal").await;
    assert_eq!(dash["memories"].as_array().unwrap().len(), 0);
    assert_eq!(dash["cards"].as_array().unwrap().len(), 1);
    assert_eq!(dash["cards"][0]["state"], "pending");

    // Admin and other users get 404 when trying to approve Alice's card (strict owner-only!)
    assert_eq!(
        h.post(
            &h.admin,
            "/api/personal",
            json!({ "requestId": "steal-1", "action": "approve", "target": card_ref })
        )
        .await
        .0,
        404
    );
    assert_eq!(
        h.post(
            &h.bob,
            "/api/personal",
            json!({ "requestId": "steal-2", "action": "approve", "target": card_ref })
        )
        .await
        .0,
        404
    );

    // Alice approves idempotently
    let approve = json!({ "requestId": "app-1", "action": "approve", "target": card_ref });
    let (st, approved) = h.post(&h.alice, "/api/personal", approve.clone()).await;
    assert_eq!(st, 200);
    assert_eq!(h.post(&h.alice, "/api/personal", approve).await.1, approved);
    // Reusing same requestId with different action -> 409 conflict!
    assert_eq!(
        h.post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "app-1", "action": "reject", "target": card_ref })
        )
        .await
        .0,
        409
    );
    let (_, dash) = h.get(&h.alice, "/api/personal").await;
    assert_eq!(dash["memories"].as_array().unwrap().len(), 1);
    assert_eq!(dash["memories"][0]["text"], "我对花生过敏");
    // Approved memory card clears sensitive text
    assert_eq!(dash["cards"][0]["text"], "");

    // Create a regular preference memory and test MEM-01 + MEM-02 withdrawal markers!
    let (st, mem_ref) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "mem-1", "action": "memory", "text": "我喜欢安静的书店" }),
        )
        .await;
    assert_eq!(st, 200);
    // Cross-user forget denied (404)
    assert_eq!(
        h.post(
            &h.admin,
            "/api/personal",
            json!({ "requestId": "adm-forget", "action": "forget", "target": mem_ref })
        )
        .await
        .0,
        404
    );

    // Explicit chat forget works with zero model calls (MEM-02) even when memoryEnabled=false
    // and writes a withdrawal marker blocking late background re-extraction of an older message (MEM-01)!
    {
        let db = h.state.write_connection().unwrap();
        let room_id = ensure_main_room(&db, &h.alice.0, false).unwrap();
        let now = now_ms();
        // Insert an older chat message that hasn't been extracted yet
        db.execute(
            "INSERT INTO chat_messages(id,conversationId,seq,senderId,sender,createdAt,text,status,mentions,attachments)
             VALUES ('old-msg',?1,1,'alice','{\"id\":\"alice\",\"kind\":\"human\",\"name\":\"安然\"}',?2,'我喜欢安静的书店','sent','[]','[]')",
            params![room_id, now - 5_000],
        )
        .unwrap();
        db.execute(
            "INSERT INTO chat_messages(id,conversationId,seq,senderId,sender,createdAt,text,status,mentions,attachments)
             VALUES ('forget-msg',?1,2,'alice','{\"id\":\"alice\",\"kind\":\"human\",\"name\":\"安然\"}',?2,'请帮我忘记安静的书店','sent','[]','[]')",
            params![room_id, now],
        )
        .unwrap();
        let store = PersonalStore {
            db: &db,
            user: &h.alice.0,
            community: false,
        };
        let handled = memory::handle_explicit_forget(
            &store,
            &h.alice.0,
            &memory::SourceMessage {
                id: "forget-msg".into(),
                conversation_id: room_id.clone(),
                created_at: now,
                text: "请帮我忘记安静的书店".into(),
            },
            false, // memoryPaused = true; explicit forget STILL succeeds!
        )
        .unwrap();
        assert!(handled);

        // Late background extraction arrives for the earlier message -> BLOCKED by withdrawal marker!
        let reextracted = memory::extract_from_message(
            &store,
            &h.alice.0,
            &memory::SourceMessage {
                id: "old-msg".into(),
                conversation_id: room_id,
                created_at: now - 5_000,
                text: "我喜欢安静的书店".into(),
            },
            true,
            true,
        )
        .unwrap();
        assert!(reextracted.is_none());
        // Verify zero model calls were recorded
        let calls: i64 = db
            .query_row("SELECT count(*) FROM agent_model_calls", [], |r| r.get(0))
            .unwrap();
        assert_eq!(calls, 0);
    }

    let (_, dash) = h.get(&h.alice, "/api/personal").await;
    assert_eq!(dash["memories"].as_array().unwrap().len(), 1);
    assert_eq!(dash["memories"][0]["text"], "我对花生过敏");
    // Bob sees empty dashboard
    let (_, bob_dash) = h.get(&h.bob, "/api/personal").await;
    assert_eq!(bob_dash["memories"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn attention_counts_plans_goals_skills_and_calendar_idempotency() {
    let h = Harness::new(false);
    let now = now_ms();
    let future_start = plans::local_at(now + 3_600_000, "Asia/Shanghai").unwrap();
    let future_end = plans::local_at(now + 7_200_000, "Asia/Shanghai").unwrap();

    // Skill CRUD + Plan link + Pause/Resume/Run/Cancel
    let (st, skill_ref) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({
                "requestId": "sk-1",
                "action": "skill",
                "skill": { "name": "行程整理", "instructions": "按时间列出安排" }
            }),
        )
        .await;
    assert_eq!(st, 200);

    let (st, plan_ref) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({
                "requestId": "pl-1",
                "action": "plan",
                "plan": {
                    "text": "每周简报",
                    "mode": "report",
                    "repeat": "daily",
                    "start": future_start,
                    "zone": "Asia/Shanghai",
                    "end": future_end,
                    "skillId": skill_ref["id"]
                }
            }),
        )
        .await;
    assert_eq!(st, 200);

    // Pause -> Resume -> Run Now -> Cancel
    let (st, paused) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "c-pause", "action": "control", "target": plan_ref, "op": "pause" }),
        )
        .await;
    assert_eq!(st, 200);
    let (st, resumed) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "c-resume", "action": "control", "target": paused, "op": "resume" }),
        )
        .await;
    assert_eq!(st, 200);
    let (st, ran) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "c-run", "action": "control", "target": resumed, "op": "run" }),
        )
        .await;
    assert_eq!(st, 200);
    // Attention should count 1 running task!
    let (st, att) = h.get(&h.alice, "/api/personal/attention").await;
    assert_eq!(st, 200);
    assert_eq!(att["running"], 1);
    assert!(att["nextChange"].as_i64().unwrap() > now);

    // Cancel plan stops active runs and clears next
    let (st, _) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "c-cancel", "action": "control", "target": ran, "op": "cancel" }),
        )
        .await;
    assert_eq!(st, 200);

    // Goal creation & step completion
    let (st, goal_ref) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({
                "requestId": "g-1",
                "action": "goal",
                "goal": {
                    "text": "京都之行",
                    "steps": ["订机票", "订酒店"],
                    "start": future_start,
                    "zone": "Asia/Shanghai",
                    "repeat": "daily"
                }
            }),
        )
        .await;
    assert_eq!(st, 200);
    let (st, step1) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "gs-1", "action": "goalStep", "target": goal_ref, "op": "complete" }),
        )
        .await;
    assert_eq!(st, 200);
    let (st, step_blocked) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "gs-2", "action": "goalStep", "target": step1, "op": "block", "reason": "等同伴确认" }),
        )
        .await;
    assert_eq!(st, 200);
    // Cannot complete while blocked
    assert_eq!(
        h.post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "gs-3", "action": "goalStep", "target": step_blocked, "op": "complete" })
        )
        .await
        .0,
        409
    );

    // Calendar card approval -> claim -> receipt idempotency
    let start_iso = chrono::DateTime::from_timestamp_millis(now + 3_600_000)
        .unwrap()
        .to_rfc3339();
    let end_iso = chrono::DateTime::from_timestamp_millis(now + 7_200_000)
        .unwrap()
        .to_rfc3339();
    let (st, cal_card) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({
                "requestId": "cal-1",
                "action": "calendar",
                "event": { "title": "看展", "start": start_iso, "end": end_iso }
            }),
        )
        .await;
    assert_eq!(st, 200);
    let (_, att) = h.get(&h.alice, "/api/personal/attention").await;
    assert_eq!(att["decisions"], 1);

    let (st, waiting) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "cal-app", "action": "approve", "target": cal_card }),
        )
        .await;
    assert_eq!(st, 200);
    let (st, writing) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "cal-claim", "action": "claim", "target": waiting, "device": "phone-1" }),
        )
        .await;
    assert_eq!(st, 200);
    let (st, done) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "cal-rec", "action": "receipt", "target": writing, "device": "phone-1", "receipt": "ev-73" }),
        )
        .await;
    assert_eq!(st, 200);
    // Replay with new requestId still returns done idempotently
    let (st, replay) = h
        .post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "cal-rec-2", "action": "receipt", "target": writing, "device": "phone-1", "receipt": "ev-73" }),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(replay, done);

    // Revoking session causes 401 on personal commands!
    {
        let db = h.state.write_connection().unwrap();
        db.execute("DELETE FROM auth_session WHERE id='sess-alice'", [])
            .unwrap();
    }
    assert_eq!(
        h.post(
            &h.alice,
            "/api/personal",
            json!({ "requestId": "after-logout", "action": "memory", "text": "退出后写入" })
        )
        .await
        .0,
        401
    );
}

#[test]
fn dst_gap_and_fold_match_ts_time_semantics() {
    let zone = "America/New_York";
    let gap = plans::instant("2026-03-08T02:15", zone).unwrap();
    assert_eq!(
        gap,
        chrono::DateTime::parse_from_rfc3339("2026-03-08T07:00:00Z")
            .unwrap()
            .timestamp_millis()
    );
    let fold = plans::instant("2026-11-01T01:30", zone).unwrap();
    assert_eq!(
        fold,
        chrono::DateTime::parse_from_rfc3339("2026-11-01T05:30:00Z")
            .unwrap()
            .timestamp_millis()
    );
    let next = plans::next_after(
        "daily",
        "2026-10-31T01:30",
        zone,
        chrono::DateTime::parse_from_rfc3339("2026-11-01T06:00:00Z")
            .unwrap()
            .timestamp_millis(),
    )
    .unwrap();
    assert_eq!(
        next,
        Some(
            chrono::DateTime::parse_from_rfc3339("2026-11-02T06:30:00Z")
                .unwrap()
                .timestamp_millis()
        )
    );
}
