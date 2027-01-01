use std::sync::{Arc, Mutex};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request},
};
use flate2::{Compression, write::DeflateEncoder};
use rusqlite::params;
use serde_json::{Value, json};
use std::io::Write;
use tower::ServiceExt;

use super::*;
use crate::{
    AuthSession, Snapshot, User, VerifiedIdentity,
    migrations::{InitOptions, initialize_with_options},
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
async fn group_invites_audience_version_and_rejoin_start_seq_isolation() {
    let h = Harness::new(true);

    // Delegated group creation with firstMessage, human invite + automatic agent:events
    let create_body = json!({
        "kind": "group",
        "title": "周末看展",
        "delegateId": "agent:alice",
        "firstMessage": "只分享这一句",
        "memberIds": ["bob", "agent:events", "agent:bob"],
        "clientRequestId": "grp-1",
    });
    // Bob cannot delegate Alice's assistant
    let (st, _) = h
        .post(&h.bob, "/api/conversations", create_body.clone())
        .await;
    assert_eq!(st, 403);

    let (st, group) = h
        .post(&h.alice, "/api/conversations", create_body.clone())
        .await;
    assert_eq!(st, 200);
    let gid = group["id"].as_str().unwrap().to_owned();
    let v1 = group["audienceVersion"].as_i64().unwrap();
    assert_eq!(group["ownerId"], "alice");
    // Idempotent replay with same clientRequestId
    let (st, replay) = h
        .post(&h.alice, "/api/conversations", create_body.clone())
        .await;
    assert_eq!(st, 200);
    assert_eq!(replay["id"], gid);
    // Conflicting payload with same clientRequestId -> 409
    let mut bad = create_body.clone();
    bad["firstMessage"] = json!("篡改内容");
    assert_eq!(h.post(&h.alice, "/api/conversations", bad).await.0, 409);

    // Add a file owned by alice and send a pre-join message
    let file_id = "11111111-1111-4111-8111-111111111111";
    {
        let db = h.state.write_connection().unwrap();
        db.execute(
            "INSERT INTO files_attachments(id,owner_id,name,mime,size,data,created_at,state)
             VALUES (?1,'alice','notes.txt','text/plain',12,X'68656C6C6F',1,'ready')",
            [file_id],
        )
        .unwrap();
    }
    let (st, pre_msg) = h
        .post(
            &h.alice,
            &format!("/api/conversations/{gid}/messages"),
            json!({
                "text": "入群前的秘密词",
                "clientMessageId": "pre-1",
                "attachments": [{ "id": file_id, "name": "fake", "mime": "text/plain", "size": 12 }]
            }),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(pre_msg["attachments"][0]["name"], "notes.txt");

    // Bob cannot view messages before accepting
    assert_eq!(
        h.get(&h.bob, &format!("/api/conversations/{gid}/messages"))
            .await
            .0,
        403
    );

    // Bob sees pending invitations for himself and agent:bob
    let (st, invs) = h.get(&h.bob, "/api/invitations").await;
    assert_eq!(st, 200);
    let invs = invs.as_array().unwrap();
    assert_eq!(invs.len(), 2);
    let bob_inv = invs.iter().find(|i| i["participantId"] == "bob").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let bot_inv = invs
        .iter()
        .find(|i| i["participantId"] == "agent:bob")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Admin cannot accept Bob's invitation
    assert_eq!(
        h.post(
            &h.admin,
            &format!("/api/invitations/{bob_inv}"),
            json!({ "accept": true })
        )
        .await
        .0,
        403
    );

    // Bob accepts his invite (idempotent) and declines agent:bob once
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/invitations/{bob_inv}"),
            json!({ "accept": true })
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/invitations/{bob_inv}"),
            json!({ "accept": true })
        )
        .await
        .0,
        200
    );
    // Changing accepted -> declined returns 409
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/invitations/{bob_inv}"),
            json!({ "accept": false })
        )
        .await
        .0,
        409
    );
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/invitations/{bot_inv}"),
            json!({ "accept": false })
        )
        .await
        .0,
        200
    );

    // Bob cannot see pre-join messages (startSeq isolation!)
    let (st, bob_msgs) = h
        .get(&h.bob, &format!("/api/conversations/{gid}/messages"))
        .await;
    assert_eq!(st, 200);
    assert_eq!(bob_msgs.as_array().unwrap().len(), 0);
    // Alice cannot reply to pre-join message after Bob joined (sharedFrom check)
    assert_eq!(
        h.post(
            &h.alice,
            &format!("/api/conversations/{gid}/messages"),
            json!({ "text": "引用旧消息", "clientMessageId": "bad-reply", "replyTo": pre_msg["id"] })
        )
        .await
        .0,
        403
    );

    // Bob sends a message while in group, gets receipt
    let (st, bob_first) = h
        .post(
            &h.bob,
            &format!("/api/conversations/{gid}/messages"),
            json!({ "text": "在群里发言", "clientMessageId": "bob-m1" }),
        )
        .await;
    assert_eq!(st, 200);
    let (st, receipt) = h
        .post(
            &h.bob,
            &format!("/api/conversations/{gid}/message-receipt"),
            json!({ "clientMessageId": "bob-m1" }),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(receipt["id"], bob_first["id"]);

    // Stale audienceVersion on leave -> 409!
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/conversations/{gid}/leave"),
            json!({ "audienceVersion": v1 })
        )
        .await
        .0,
        409
    );

    // Fetch current audienceVersion and leave
    let (_, rooms) = h.get(&h.bob, "/api/conversations").await;
    let cur_v = rooms
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == gid)
        .unwrap()["audienceVersion"]
        .as_i64()
        .unwrap();
    assert!(cur_v > v1);
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/conversations/{gid}/leave"),
            json!({ "audienceVersion": cur_v })
        )
        .await
        .0,
        200
    );
    // Attachment access for Bob is revoked
    {
        let db = h.state.read_connection().unwrap();
        let cnt: i64 = db
            .query_row(
                "SELECT count(*) FROM attachment_access WHERE room_id=?1 AND user_id='bob'",
                [&gid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(cnt, 0);
    }

    // Alice sends a message while Bob is away
    assert_eq!(
        h.post(
            &h.alice,
            &format!("/api/conversations/{gid}/messages"),
            json!({ "text": "离开期间的秘密", "clientMessageId": "away-1" })
        )
        .await
        .0,
        200
    );

    // Re-invite Bob and accept -> fresh startSeq!
    assert_eq!(
        h.post(
            &h.alice,
            &format!("/api/conversations/{gid}/invite"),
            json!({ "memberIds": ["bob"] })
        )
        .await
        .0,
        200
    );
    let (_, new_invs) = h.get(&h.bob, "/api/invitations").await;
    let rejoin_inv = new_invs[0]["id"].as_str().unwrap().to_owned();
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/invitations/{rejoin_inv}"),
            json!({ "accept": true })
        )
        .await
        .0,
        200
    );

    // Rejoined Bob sees empty history and 204 for old receipt, and 403 for replaying old clientMessageId
    let (_, msgs_after_rejoin) = h
        .get(&h.bob, &format!("/api/conversations/{gid}/messages"))
        .await;
    assert_eq!(msgs_after_rejoin.as_array().unwrap().len(), 0);
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/conversations/{gid}/message-receipt"),
            json!({ "clientMessageId": "bob-m1" })
        )
        .await
        .0,
        204
    );
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/conversations/{gid}/messages"),
            json!({ "text": "在群里发言", "clientMessageId": "bob-m1" })
        )
        .await
        .0,
        403
    );

    // Omitting audienceVersion after rejoin is rejected with 409!
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/conversations/{gid}/leave"),
            json!({})
        )
        .await
        .0,
        409
    );
    assert_eq!(
        h.post(
            &h.alice,
            &format!("/api/conversations/{gid}/remove"),
            json!({ "participantId": "bob" })
        )
        .await
        .0,
        409
    );
}

#[tokio::test]
async fn owner_withdraws_separately_invited_assistant_without_joining_group() {
    let h = Harness::new(true);
    let (_, group) = h
        .post(
            &h.alice,
            "/api/conversations",
            json!({ "kind": "group", "memberIds": ["agent:bob"] }),
        )
        .await;
    let gid = group["id"].as_str().unwrap().to_owned();
    let (_, invs) = h.get(&h.bob, "/api/invitations").await;
    let first_inv = invs[0]["id"].as_str().unwrap().to_owned();
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/invitations/{first_inv}"),
            json!({ "accept": true })
        )
        .await
        .0,
        200
    );

    // Bob is NOT a member of the group (cannot read messages)
    assert_eq!(
        h.get(&h.bob, &format!("/api/conversations/{gid}/messages"))
            .await
            .0,
        403
    );
    // History shows assistantActive = true
    let (_, all_invs) = h.get(&h.bob, "/api/invitations?all=1").await;
    assert_eq!(all_invs[0]["assistantActive"], true);

    // Alice cannot withdraw Bob's assistant via Bob's invitation
    assert_eq!(
        h.post(
            &h.alice,
            &format!("/api/invitations/{first_inv}/withdraw"),
            json!({})
        )
        .await
        .0,
        403
    );
    // Bob withdraws his personal assistant without ever joining the group!
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/invitations/{first_inv}/withdraw"),
            json!({})
        )
        .await
        .0,
        200
    );
    let (_, all_invs) = h.get(&h.bob, "/api/invitations?all=1").await;
    assert_eq!(all_invs[0]["assistantActive"], false);

    // Re-invite agent:bob and accept -> old invite cannot withdraw the rejoined seat (409)!
    assert_eq!(
        h.post(
            &h.alice,
            &format!("/api/conversations/{gid}/invite"),
            json!({ "memberIds": ["agent:bob"] })
        )
        .await
        .0,
        200
    );
    let (_, invs2) = h.get(&h.bob, "/api/invitations").await;
    let second_inv = invs2[0]["id"].as_str().unwrap().to_owned();
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/invitations/{second_inv}"),
            json!({ "accept": true })
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/invitations/{first_inv}/withdraw"),
            json!({})
        )
        .await
        .0,
        409
    );
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/invitations/{second_inv}/withdraw"),
            json!({})
        )
        .await
        .0,
        200
    );
}

#[tokio::test]
async fn structured_mentions_same_name_disambiguation_silent_chat_and_wakeup_hook() {
    let h = Harness::new(true);
    let captured = Arc::new(Mutex::new(Vec::<RunWakeup>::new()));
    let cap_clone = captured.clone();
    set_run_wakeup_hook(Some(Arc::new(move |w| {
        cap_clone.lock().unwrap().push(w);
    })));
    let mut rx = subscribe_run_wakeups();

    // Both Alice's and Bob's assistants share the exact same display name ("Fio")
    let (_, group) = h
        .post(
            &h.alice,
            "/api/conversations",
            json!({
                "kind": "group",
                "delegateId": "agent:alice",
                "memberIds": ["bob", "agent:bob"]
            }),
        )
        .await;
    let gid = group["id"].as_str().unwrap().to_owned();
    let (_, invs) = h.get(&h.bob, "/api/invitations").await;
    for inv in invs.as_array().unwrap() {
        let iid = inv["id"].as_str().unwrap();
        assert_eq!(
            h.post(
                &h.bob,
                &format!("/api/invitations/{iid}"),
                json!({ "accept": true })
            )
            .await
            .0,
            200
        );
    }

    // Normal human chat (even mentioning "@Fio" in plain text or mentioning human bob) -> 0 runs!
    assert_eq!(
        h.post(
            &h.alice,
            &format!("/api/conversations/{gid}/messages"),
            json!({ "text": "三点后 @Fio", "clientMessageId": "silent-1", "mentions": ["bob"] })
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/conversations/{gid}/messages"),
            json!({ "text": "共三人", "clientMessageId": "silent-2" })
        )
        .await
        .0,
        200
    );
    {
        let db = h.state.read_connection().unwrap();
        let runs: i64 = db
            .query_row("SELECT count(*) FROM chat_runs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(runs, 0);
    }
    assert!(captured.lock().unwrap().iter().all(|w| w.room_id != gid));

    // Trusted agent message (e.g. from agent:bob) does NOT trigger agent-to-agent loops
    let agent_msg = {
        let db = h.state.write_connection().unwrap();
        post_trusted(
            &db,
            true,
            &gid,
            "agent:bob",
            "agent",
            "@Fio 你好",
            "trusted-1",
        )
        .unwrap()
    };
    assert!(captured.lock().unwrap().iter().all(|w| w.room_id != gid));

    // Structured mention of agent:bob AND replyTo agent:bob -> ONLY 1 run for agent:bob (deduped!)
    let (st, src) = h
        .post(
            &h.alice,
            &format!("/api/conversations/{gid}/messages"),
            json!({
                "text": "请帮我查一下",
                "clientMessageId": "wake-bob-only",
                "mentions": ["agent:bob", "agent:bob"],
                "replyTo": agent_msg["id"]
            }),
        )
        .await;
    assert_eq!(st, 200);
    let wakeups: Vec<RunWakeup> = captured
        .lock()
        .unwrap()
        .iter()
        .filter(|w| w.room_id == gid)
        .cloned()
        .collect();
    assert_eq!(wakeups.len(), 1);
    assert_eq!(wakeups[0].agent_id, "agent:bob");
    assert_eq!(wakeups[0].source_id, src["id"].as_str().unwrap());
    // Also delivered on broadcast channel
    let mut broadcast_evt = None;
    while let Ok(evt) = rx.try_recv() {
        if evt.room_id == gid {
            broadcast_evt = Some(evt);
            break;
        }
    }
    assert_eq!(broadcast_evt.unwrap().run_id, wakeups[0].run_id);

    // Mention agent:alice + replyTo agent:bob's reply -> wakes BOTH agent:alice and agent:bob!
    let (st, _) = h
        .post(
            &h.bob,
            &format!("/api/conversations/{gid}/messages"),
            json!({
                "text": "两位都说说",
                "clientMessageId": "wake-both",
                "mentions": ["agent:alice"],
                "replyTo": wakeups[0].reply_id
            }),
        )
        .await;
    assert_eq!(st, 200);
    let all_room_wakeups: Vec<String> = captured
        .lock()
        .unwrap()
        .iter()
        .filter(|w| w.room_id == gid)
        .map(|w| w.agent_id.clone())
        .collect();
    assert_eq!(
        all_room_wakeups,
        vec!["agent:bob", "agent:alice", "agent:bob"]
    );

    // Stop run and retry
    let first_run_id = wakeups[0].run_id.clone();
    assert_eq!(
        h.post(&h.bob, &format!("/api/runs/{first_run_id}/stop"), json!({}))
            .await
            .0,
        403
    );
    let (st, stopped_reply) = h
        .post(
            &h.alice,
            &format!("/api/runs/{first_run_id}/stop"),
            json!({}),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(stopped_reply["status"], "stopped");

    let (st, retried) = h
        .post(
            &h.alice,
            &format!("/api/runs/{first_run_id}/retry"),
            json!({ "clientRequestId": "retry-1" }),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(retried["status"], "streaming");

    set_run_wakeup_hook(None);
}

#[tokio::test]
async fn context_policy_reset_restore_and_insights_privacy() {
    let h = Harness::new(true);
    let (_, main) = h
        .post(&h.alice, "/api/conversations", json!({ "kind": "main" }))
        .await;
    let main_id = main["id"].as_str().unwrap().to_owned();
    let (_, group) = h
        .post(&h.alice, "/api/conversations", json!({ "kind": "group" }))
        .await;
    let group_id = group["id"].as_str().unwrap().to_owned();

    // Non-owner and group chats cannot access context policy
    assert_eq!(
        h.get(&h.bob, &format!("/api/conversations/{main_id}/context"))
            .await
            .0,
        403
    );
    assert_eq!(
        h.get(&h.alice, &format!("/api/conversations/{group_id}/context"))
            .await
            .0,
        403
    );

    // Default context policy
    let (st, default_policy) = h
        .get(&h.alice, &format!("/api/conversations/{main_id}/context"))
        .await;
    assert_eq!(st, 200);
    assert_eq!(
        default_policy,
        json!({ "historyLimit": 48, "memoryEnabled": true, "afterSeq": 0, "version": 0 })
    );

    // Send a message so lastSeq advances (source=1, reply=2)
    let (st, _) = h
        .post(
            &h.alice,
            &format!("/api/conversations/{main_id}/messages"),
            json!({ "text": "第一轮", "clientMessageId": "m1" }),
        )
        .await;
    assert_eq!(st, 200);

    // Restart boundary sets afterSeq = lastSeq (2), pauses memory, sets historyLimit=6
    let (st, restarted) = h
        .post(
            &h.alice,
            &format!("/api/conversations/{main_id}/context"),
            json!({ "version": 0, "historyLimit": 6, "memoryEnabled": false, "boundary": "restart" }),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(
        restarted,
        json!({ "historyLimit": 6, "memoryEnabled": false, "afterSeq": 2, "version": 1 })
    );

    // Stale version returns 409
    assert_eq!(
        h.post(
            &h.alice,
            &format!("/api/conversations/{main_id}/context"),
            json!({ "version": 0, "historyLimit": 12, "memoryEnabled": true, "boundary": "keep" })
        )
        .await
        .0,
        409
    );

    // Send another message and verify frozen contextPolicy on chat_runs
    let (st, m2) = h
        .post(
            &h.alice,
            &format!("/api/conversations/{main_id}/messages"),
            json!({ "text": "第二轮", "clientMessageId": "m2" }),
        )
        .await;
    assert_eq!(st, 200);
    let (run_id, frozen_policy): (String, String) = {
        let db = h.state.read_connection().unwrap();
        db.query_row(
            "SELECT id, contextPolicy FROM chat_runs WHERE sourceId=?1",
            [m2["id"].as_str().unwrap()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap()
    };
    let frozen: Value = serde_json::from_str(&frozen_policy).unwrap();
    assert_eq!(frozen["afterSeq"], 2);
    assert_eq!(frozen["memoryEnabled"], false);

    // Restore resets afterSeq back to 0
    let (st, restored) = h
        .post(
            &h.alice,
            &format!("/api/conversations/{main_id}/context"),
            json!({ "version": 1, "historyLimit": 24, "memoryEnabled": true, "boundary": "restore" }),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(restored["afterSeq"], 0);
    assert_eq!(restored["version"], 2);

    // Insert agent_runs + compressed agent_round_content and test insights & run details
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(
        json!([{ "kind": "input", "tokens": 5, "body": "第二轮" }])
            .to_string()
            .as_bytes(),
    )
    .unwrap();
    let req_blob = enc.finish().unwrap();
    {
        let db = h.state.write_connection().unwrap();
        let progress = json!({
            "runId": run_id,
            "runtime": "server",
            "model": "faux-1",
            "reasoning": "off",
            "status": "succeeded",
            "contextWindow": 8192,
            "context": { "instructions": 10, "history": 0, "input": 5, "tools": 0 },
            "inputTokens": 15,
            "outputTokens": 8,
            "totalTokens": 23,
            "durationMs": 120,
            "firstTokenMs": 20,
            "steps": {},
            "rounds": [{
                "index": 1,
                "status": "done",
                "offsetMs": 0,
                "durationMs": 120,
                "context": { "instructions": 10, "history": 0, "input": 5, "tools": 0 },
                "toolNames": [],
                "inputTokens": 15,
                "outputTokens": 8
            }],
            "summary": "回复已完成"
        });
        db.execute(
            "INSERT INTO agent_runs(runId,requester,subject,mode,startedAt,binding,progress)
             VALUES (?1,'alice','user:alice','mock',1000,'bind',?2)",
            params![run_id, progress.to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO agent_round_content(runId,position,request,thinking)
             VALUES (?1,1,?2,?3)",
            params![
                run_id,
                req_blob,
                json!({ "thinkingText": "先想一下" }).to_string()
            ],
        )
        .unwrap();
    }

    // Alice can read insights (with thinking=1) and run content (with content=1); Admin cannot!
    let (st, insights) = h
        .get(
            &h.alice,
            &format!("/api/conversations/{main_id}/insights?thinking=1"),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(insights["runs"][0]["rounds"][0]["thinkingText"], "先想一下");
    assert_eq!(
        h.get(&h.admin, &format!("/api/conversations/{main_id}/insights"))
            .await
            .0,
        403
    );

    let (st, detail) = h
        .get(&h.alice, &format!("/api/agent/runs/{run_id}?content=1"))
        .await;
    assert_eq!(st, 200);
    assert_eq!(detail["rounds"][0]["items"][0]["body"], "第二轮");
    assert_eq!(
        h.get(&h.admin, &format!("/api/agent/runs/{run_id}?content=1"))
            .await
            .0,
        404
    );
}

#[tokio::test]
async fn blank_mode_hides_community_participants_and_blocks_ops_and_events_agent() {
    let h = Harness::new(false);
    let (st, participants) = h.get(&h.alice, "/api/participants").await;
    assert_eq!(st, 200);
    let ids: Vec<&str> = participants
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|p| p["id"].as_str())
        .collect();
    assert!(!ids.contains(&"agent:events"));
    assert_eq!(
        h.post(&h.admin, "/api/conversations", json!({ "kind": "ops" }))
            .await
            .0,
        403
    );
    assert_eq!(
        h.post(
            &h.alice,
            "/api/conversations",
            json!({ "kind": "direct", "peerId": "agent:events" })
        )
        .await
        .0,
        403
    );
}

#[tokio::test]
async fn collaborations_chain_group_proposals_and_group_close() {
    let h = Harness::new(true);
    let (_, group) = h
        .post(
            &h.alice,
            "/api/conversations",
            json!({ "kind": "group", "delegateId": "agent:alice", "memberIds": ["agent:events", "bob"] }),
        )
        .await;
    let gid = group["id"].as_str().unwrap().to_owned();

    // Same agent twice -> 400; non-member -> 403
    let bad_same = json!({
        "clientRequestId": "c-bad",
        "agentIds": ["agent:alice", "agent:alice"],
        "text": "安排看展"
    });
    assert_eq!(
        h.post(
            &h.alice,
            &format!("/api/conversations/{gid}/collaborations"),
            bad_same
        )
        .await
        .0,
        400
    );
    let task = json!({
        "clientRequestId": "c-1",
        "agentIds": ["agent:alice", "agent:events"],
        "text": "安排周末看展"
    });
    assert_eq!(
        h.post(
            &h.bob,
            &format!("/api/conversations/{gid}/collaborations"),
            task.clone()
        )
        .await
        .0,
        403
    );

    // Valid collaboration creates source + 2 chained replies + 1 chat_collaborations row
    let (st, src) = h
        .post(
            &h.alice,
            &format!("/api/conversations/{gid}/collaborations"),
            task.clone(),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(
        h.post(
            &h.alice,
            &format!("/api/conversations/{gid}/collaborations"),
            task
        )
        .await
        .1["id"],
        src["id"]
    );
    let (st, active) = h
        .get(
            &h.alice,
            &format!("/api/conversations/{gid}/collaborations"),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(active.as_array().unwrap().len(), 1);
    let root_id = active[0]["rootId"].as_str().unwrap().to_owned();

    // Retrying a collaboration run is rejected with 409
    assert_eq!(
        h.post(&h.alice, &format!("/api/runs/{root_id}/retry"), json!({}))
            .await
            .0,
        409
    );
    // Stopping root stops BOTH root and summary runs!
    assert_eq!(
        h.post(&h.alice, &format!("/api/runs/{root_id}/stop"), json!({}))
            .await
            .0,
        200
    );
    let (_, active_after) = h
        .get(
            &h.alice,
            &format!("/api/conversations/{gid}/collaborations"),
        )
        .await;
    assert_eq!(active_after, json!([]));

    // Pagination with ?after= preserves replyTo pointing to earlier visible message!
    let (_, after_msgs) = h
        .get(
            &h.alice,
            &format!("/api/conversations/{gid}/messages?after=1"),
        )
        .await;
    let first_reply = &after_msgs.as_array().unwrap()[0];
    assert_eq!(first_reply["replyTo"], src["id"]);

    // Group proposal confirm flow in Alice's main room
    let (_, main) = h
        .post(&h.alice, "/api/conversations", json!({ "kind": "main" }))
        .await;
    let main_id = main["id"].as_str().unwrap().to_owned();
    let (_, msg) = h
        .post(
            &h.alice,
            &format!("/api/conversations/{main_id}/messages"),
            json!({ "text": "建个看展群", "clientMessageId": "prop-src" }),
        )
        .await;
    let run_id: String = {
        let db = h.state.write_connection().unwrap();
        let rid: String = db
            .query_row(
                "SELECT id FROM chat_runs WHERE sourceId=?1",
                [msg["id"].as_str().unwrap()],
                |r| r.get(0),
            )
            .unwrap();
        let members = json!([
            { "id": "bob", "name": "小夏", "kind": "human" },
            { "id": "agent:events", "name": "活动助手", "kind": "agent" }
        ]);
        db.execute(
            "INSERT INTO chat_group_proposals(id,roomId,ownerId,title,members,firstMessage,expiresAt,status)
             VALUES (?1,?2,'alice','艺术看展',?3,'周六见',?4,'pending')",
            params![rid, main_id, members.to_string(), now_ms() + 86_400_000],
        )
        .unwrap();
        rid
    };
    let (st, card) = h
        .get(
            &h.alice,
            &format!("/api/conversations/{main_id}/group-proposal"),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(card["status"], "pending");
    let (st, confirmed) = h
        .post(
            &h.alice,
            &format!("/api/conversations/{main_id}/group-proposal"),
            json!({ "proposalId": run_id, "action": "confirm" }),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(confirmed["status"], "confirmed");
    assert!(confirmed["groupId"].is_string());

    // Only owner can close group; after close, messages return 404
    assert_eq!(
        h.post(
            &h.admin,
            &format!("/api/conversations/{gid}/close"),
            json!({})
        )
        .await
        .0,
        403
    );
    assert_eq!(
        h.post(
            &h.alice,
            &format!("/api/conversations/{gid}/close"),
            json!({})
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.get(&h.alice, &format!("/api/conversations/{gid}/messages"))
            .await
            .0,
        404
    );
}
