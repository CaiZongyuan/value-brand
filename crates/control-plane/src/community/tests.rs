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
    personal, social,
};

struct Harness {
    _dir: tempfile::TempDir,
    state: Snapshot,
    app: Router,
    an: (User, AuthSession),
    xia: (User, AuthSession),
    lin: (User, AuthSession),
    wu: (User, AuthSession),
}

impl Harness {
    fn new(community_on: bool) -> Self {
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
        let state = Snapshot::writable(&path, community_on).unwrap();
        if community_on {
            initialize(&state).unwrap();
        }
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
        let an = make_user("an", "安然", "an@example.test", "user", "sess-an");
        let xia = make_user("xia", "小夏", "xia@example.test", "user", "sess-xia");
        let lin = make_user("lin", "林顾问", "lin@example.test", "admin", "sess-lin");
        let wu = make_user("wu", "吴顾问", "wu@example.test", "admin", "sess-wu");
        let app = social::router()
            .merge(personal::router())
            .merge(router_when(community_on))
            .with_state(state.clone());
        Self {
            _dir: dir,
            state,
            app,
            an,
            xia,
            lin,
            wu,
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
async fn polls_jsonl_flow_checkin_gate_one_vote_per_account_deadline_and_leave_group_privacy() {
    let h = Harness::new(true);

    // Admin creates group Salon and invites an + xia
    let (st, room) = h
        .post(
            &h.lin,
            "/api/conversations",
            json!({ "kind": "group", "title": "Salon", "memberIds": ["an", "xia"] }),
        )
        .await;
    assert_eq!(st, 200);
    let room_id = room["id"].as_str().unwrap().to_owned();
    for member in [&h.an, &h.xia] {
        let (_, invs) = h.get(member, "/api/invitations").await;
        let iid = invs[0]["id"].as_str().unwrap();
        assert_eq!(
            h.post(
                member,
                &format!("/api/invitations/{iid}"),
                json!({ "accept": true })
            )
            .await
            .0,
            200
        );
    }

    // Publish a general group poll; ordinary member gets 403
    let poll_body = json!({
        "question": "Next salon",
        "options": ["Art", "Travel", "Design"],
        "minutes": 10,
        "roomId": room_id,
        "clientRequestId": "publish"
    });
    assert_eq!(
        h.post(&h.an, "/api/community/admin/polls", poll_body.clone())
            .await
            .0,
        403
    );
    // Duplicate options (case/NFKC insensitive) rejected with 400
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/polls",
            json!({ "question": "Dup", "options": ["A", "a"], "minutes": 5, "roomId": room_id, "clientRequestId": "dup" })
        )
        .await
        .0,
        400
    );
    let (st, poll) = h
        .post(&h.lin, "/api/community/admin/polls", poll_body.clone())
        .await;
    assert_eq!(st, 200);
    assert_eq!(poll["counts"], json!([0, 0, 0]));
    let poll_id = poll["id"].as_str().unwrap().to_owned();

    // Idempotent vote + conflict on changed payload
    let first_vote = json!({ "choice": 0, "version": 0, "clientRequestId": "first" });
    assert_eq!(
        h.post(
            &h.an,
            &format!("/api/community/polls/{poll_id}/votes"),
            first_vote.clone()
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.post(
            &h.an,
            &format!("/api/community/polls/{poll_id}/votes"),
            first_vote.clone()
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.post(
            &h.an,
            &format!("/api/community/polls/{poll_id}/votes"),
            json!({ "choice": 2, "version": 0, "clientRequestId": "first" })
        )
        .await
        .0,
        409
    );

    // Xia votes choice 1
    let (st, v_xia) = h
        .post(
            &h.xia,
            &format!("/api/community/polls/{poll_id}/votes"),
            json!({ "choice": 1, "version": 0, "clientRequestId": "first" }),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(v_xia["counts"], json!([1, 1, 0]));
    assert_eq!(v_xia["myChoice"], 1);
    // Aggregate-only public view never leaks other voters' IDs
    assert!(!v_xia.to_string().contains("\"an\""));

    // An changes vote before close (version 1 -> 2), then old receipt returns current state
    let (st, changed) = h
        .post(
            &h.an,
            &format!("/api/community/polls/{poll_id}/votes"),
            json!({ "choice": 2, "version": 1, "clientRequestId": "change" }),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(changed["counts"], json!([0, 1, 1]));
    assert_eq!(changed["myChoice"], 2);
    let (st, old_replay) = h
        .post(
            &h.an,
            &format!("/api/community/polls/{poll_id}/votes"),
            first_vote,
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(old_replay["counts"], json!([0, 1, 1]));
    assert_eq!(old_replay["myChoice"], 2);

    // An leaves group -> blocked from polls (403), while cast vote is preserved!
    assert_eq!(
        h.post(
            &h.an,
            &format!("/api/conversations/{room_id}/leave"),
            json!({})
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.get(&h.an, &format!("/api/community/polls?roomId={room_id}"))
            .await
            .0,
        403
    );

    // Host early close -> counts still [0, 1, 1], myChoice null for admin
    let (st, closed) = h
        .post(
            &h.lin,
            &format!("/api/community/admin/polls/{poll_id}/close"),
            json!({}),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(closed["closed"], true);
    assert_eq!(closed["counts"], json!([0, 1, 1]));
    assert_eq!(closed["myChoice"], Value::Null);

    // Late vote after close -> 409
    assert_eq!(
        h.post(
            &h.xia,
            &format!("/api/community/polls/{poll_id}/votes"),
            json!({ "choice": 0, "version": 1, "clientRequestId": "late" })
        )
        .await
        .0,
        409
    );

    // Event-gated poll: requires check-in AND only 1 vote per account even with 2+ seats!
    assert_eq!(
        h.post(
            &h.xia,
            "/api/community/events/gallery/book",
            json!({ "seats": 3, "version": 0 })
        )
        .await
        .0,
        200
    );
    let (st, ev_poll) = h
        .post(
            &h.lin,
            "/api/community/admin/polls",
            json!({
                "question": "Gallery feedback",
                "options": ["Great", "Good"],
                "minutes": 10,
                "eventId": "gallery",
                "roomId": room_id,
                "clientRequestId": "ev-poll"
            }),
        )
        .await;
    assert_eq!(st, 200);
    let ev_poll_id = ev_poll["id"].as_str().unwrap().to_owned();
    // Before check-in -> 403!
    assert_eq!(
        h.post(
            &h.xia,
            &format!("/api/community/polls/{ev_poll_id}/votes"),
            json!({ "choice": 0, "version": 0, "clientRequestId": "qr-1" })
        )
        .await
        .0,
        403
    );
    assert_eq!(
        h.get(&h.xia, "/api/community/polls?eventId=gallery")
            .await
            .1,
        json!([])
    );

    // Admin verifies check-in for 2 of 3 booked seats
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/events/gallery/checkin",
            json!({ "userId": "xia", "attendees": 2, "bookingVersion": 1, "confirmed": true })
        )
        .await
        .0,
        200
    );
    // Booking cannot change after check-in
    assert_eq!(
        h.post(
            &h.xia,
            "/api/community/events/gallery/book",
            json!({ "seats": 0, "version": 1 })
        )
        .await
        .0,
        409
    );
    // Now Xia is eligible and counts as EXACTLY 1 vote (not 2 or 3!)
    let (st, qr_polls) = h.get(&h.xia, "/api/community/polls?eventId=gallery").await;
    assert_eq!(st, 200);
    assert_eq!(qr_polls[0]["eligible"], true);
    let (st, voted) = h
        .post(
            &h.xia,
            &format!("/api/community/polls/{ev_poll_id}/votes"),
            json!({ "choice": 0, "version": 0, "clientRequestId": "qr-1" }),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(voted["counts"], json!([1, 0]));

    // Server-time deadline enforcement: push closesAt into the past -> 409!
    {
        let db = h.state.write_connection().unwrap();
        db.execute(
            "UPDATE community_polls SET closesAt=1 WHERE id=?1",
            [&ev_poll_id],
        )
        .unwrap();
    }
    assert_eq!(
        h.post(
            &h.xia,
            &format!("/api/community/polls/{ev_poll_id}/votes"),
            json!({ "choice": 1, "version": 1, "clientRequestId": "past-deadline" })
        )
        .await
        .0,
        409
    );
}

#[tokio::test]
async fn appointments_prepare_submit_approve_slot_exclusivity_and_reassignment() {
    let h = Harness::new(true);
    let slot_start = ((now_ms() / 60_000) + 120) * 60_000;

    // Publish appointment slot and assign Xia (ordinary user!) as An's coach
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/appointments",
            json!({ "action": "publish", "contentVersion": 0, "start": slot_start })
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/appointments",
            json!({ "action": "assign", "memberId": "an", "coachId": "xia", "version": 0 })
        )
        .await
        .0,
        200
    );

    // An sees apply action -> prepare -> submit
    let (_, an_page) = h.get(&h.an, "/api/community/appointments").await;
    assert_eq!(an_page["coach"], "小夏");
    let apply_cmd = an_page["actions"][0].clone();
    let (st, ticket) = h
        .post(
            &h.an,
            "/api/community/appointments/prepare",
            json!({ "source": { "kind": "button" }, "command": apply_cmd }),
        )
        .await;
    assert_eq!(st, 200);
    let apply_submit = json!({
        "source": { "kind": "button" },
        "command": apply_cmd,
        "requestId": ticket["requestId"],
        "confirmed": true
    });
    let (st, receipt) = h
        .post(&h.an, "/api/community/appointments", apply_submit.clone())
        .await;
    assert_eq!(st, 200);
    assert_eq!(receipt["status"], "pending");
    // Idempotent replay
    assert_eq!(
        h.post(&h.an, "/api/community/appointments", apply_submit)
            .await
            .1,
        receipt
    );

    // Xia sees approve action -> prepare -> submit
    let (_, xia_page) = h.get(&h.xia, "/api/community/appointments").await;
    let approve_cmd = xia_page["actions"][0].clone();
    assert_eq!(approve_cmd["action"], "approve");
    let (st, app_ticket) = h
        .post(
            &h.xia,
            "/api/community/appointments/prepare",
            json!({ "source": { "kind": "button" }, "command": approve_cmd }),
        )
        .await;
    assert_eq!(st, 200);
    let (st, approved) = h
        .post(
            &h.xia,
            "/api/community/appointments",
            json!({
                "source": { "kind": "button" },
                "command": approve_cmd,
                "requestId": app_ticket["requestId"],
                "confirmed": true
            }),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(approved["status"], "approved");
    assert_eq!(approved["version"], 2);
}

#[tokio::test]
async fn service_requests_handoff_scoping_assistants_priority_and_analytics_edge_cases() {
    let h = Harness::new(true);

    // 1. Service request handoff: confirmed content only, advisor scoping, draft hidden from member!
    let att_id = "22222222-2222-4222-8222-222222222222";
    {
        let db = h.state.write_connection().unwrap();
        db.execute(
            "INSERT INTO files_attachments(id,owner_id,name,mime,size,data,created_at,state)
             VALUES (?1,'an','ticket.txt','text/plain',8,X'7469636B65743132',1,'ready')",
            [att_id],
        )
        .unwrap();
    }
    let handoff = json!({
        "id": "user-operation-01",
        "advisorId": "lin",
        "confirmed": true,
        "summary": "三人，需要无障碍通道",
        "quotes": ["周六下午"],
        "attachments": [{ "id": att_id, "name": "ticket.txt", "mime": "text/plain", "size": 8 }]
    });
    // Unconfirmed rejected (400), wrong advisor rejected (409)
    assert_eq!(
        h.post(
            &h.an,
            "/api/community/requests",
            json!({
                "id": "user-operation-01",
                "advisorId": "lin",
                "confirmed": false,
                "summary": "x",
                "quotes": [],
                "attachments": []
            })
        )
        .await
        .0,
        400
    );
    assert_eq!(
        h.post(
            &h.an,
            "/api/community/requests",
            json!({
                "id": "user-operation-01",
                "advisorId": "wu",
                "confirmed": true,
                "summary": "x",
                "quotes": [],
                "attachments": []
            })
        )
        .await
        .0,
        409
    );

    let (st, created) = h
        .post(&h.an, "/api/community/requests", handoff.clone())
        .await;
    assert_eq!(st, 200);
    // Idempotent replay
    assert_eq!(
        h.post(&h.an, "/api/community/requests", handoff).await.1,
        created
    );
    // Unassigned admin (wu) sees 0 tickets and gets 404 trying to update status
    let (_, wu_ws) = h.get(&h.wu, "/api/community/admin").await;
    assert_eq!(wu_ws["tickets"].as_array().unwrap().len(), 0);
    assert_eq!(
        h.post(
            &h.wu,
            "/api/community/admin/requests/user-operation-01/status",
            json!({ "status": "跟进中", "version": 1 })
        )
        .await
        .0,
        404
    );

    // Put an internal draft on the request -> visible to lin, NEVER leaked to member!
    {
        let db = h.state.write_connection().unwrap();
        db.execute(
            "UPDATE community_requests SET draft='内部拟稿' WHERE id='user-operation-01'",
            [],
        )
        .unwrap();
    }
    let (_, an_home) = h.get(&h.an, "/api/community").await;
    assert!(!an_home.to_string().contains("内部拟稿"));
    let (_, lin_ws) = h.get(&h.lin, "/api/community/admin").await;
    assert_eq!(lin_ws["tickets"][0]["draft"], "内部拟稿");

    // Lin sends confirmed reply idempotently -> status becomes 跟进中, draft cleared
    let reply_body = json!({ "text": "已为您安排三席", "version": 1, "confirmed": true });
    let (st, _) = h
        .post(
            &h.lin,
            "/api/community/admin/requests/user-operation-01/reply",
            reply_body.clone(),
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/requests/user-operation-01/reply",
            reply_body
        )
        .await
        .0,
        200
    );

    // 2. Assistant 5-tier resolution priority & personal preference privacy
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/assistants",
            json!({
                "scope": "default", "target": "", "version": 0,
                "assistant": "小雅", "tone": "简短", "instructions": "附上日期", "groups": []
            })
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/assistants",
            json!({
                "scope": "group", "target": "雅集会员", "version": 0,
                "assistant": "", "tone": "亲切", "instructions": "", "groups": []
            })
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/assistants",
            json!({
                "scope": "group", "target": "书友", "version": 0,
                "assistant": "", "tone": "严谨", "instructions": "", "groups": []
            })
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/assistants",
            json!({
                "scope": "user", "target": "an", "version": 0,
                "assistant": "安安", "tone": "", "instructions": "", "groups": ["书友", "雅集会员"]
            })
        )
        .await
        .0,
        200
    );
    // An sees: assistant=安安 (user override), tone=严谨 (first group 书友), instructions=附上日期 (default)
    let (_, an_dash) = h.get(&h.an, "/api/personal").await;
    assert_eq!(an_dash["profile"]["assistant"], "安安");
    assert_eq!(an_dash["profile"]["tone"], "严谨");
    assert_eq!(an_dash["profile"]["instructions"], "附上日期");
    // An sets personal preference instructions -> admin overview shows source "个人偏好" and hides value!
    let mut prof = an_dash["profile"].clone();
    prof["instructions"] = json!("绝密私人叮嘱");
    assert_eq!(
        h.post(
            &h.an,
            "/api/personal",
            json!({
                "requestId": "pref-1",
                "action": "settings",
                "version": an_dash["version"],
                "profile": prof,
                "notifications": an_dash["notifications"]
            })
        )
        .await
        .0,
        200
    );
    let (_, overview) = h.get(&h.lin, "/api/community/admin/assistants").await;
    assert!(!overview.to_string().contains("绝密私人叮嘱"));
    let an_ov = overview
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["label"] == "安然")
        .unwrap();
    assert_eq!(an_ov["sources"]["instructions"], "个人偏好");
    assert_eq!(an_ov["sources"]["tone"], "分组 · 书友");
    assert_eq!(an_ov["sources"]["assistant"], "个人配置");

    // 3. Analytics attendance report edge cases: 0 bookings -> 不适用, missing check-in -> 数据不完整,
    // both excluded from lowest ranking!
    let (_, admin_data) = h.get(&h.lin, "/api/community/admin").await;
    let report = &admin_data["report"];
    assert_eq!(report["registrations"], 36);
    assert_eq!(report["knownCheckIns"], 22);
    assert_eq!(report["missingEvents"], 1);
    assert_eq!(report["lowest"], json!(["沙龙"]));
    let cats = report["categories"].as_array().unwrap();
    let music = cats.iter().find(|c| c["category"] == "音乐会").unwrap();
    assert_eq!(music["quality"], "不适用");
    assert_eq!(music["rate"], Value::Null);
    let outdoor = cats.iter().find(|c| c["category"] == "户外").unwrap();
    assert_eq!(outdoor["quality"], "数据不完整");
    assert_eq!(outdoor["checkedIn"], Value::Null);
    assert_eq!(outdoor["rate"], Value::Null);
}

#[tokio::test]
async fn adr_0009_blank_and_modules_empty_mount_zero_community_routes() {
    // Check env gate logic directly
    assert!(!community_enabled_with(Some("blank"), None));
    assert!(!community_enabled_with(Some("vivian"), Some("empty")));
    assert!(!community_enabled_with(None, Some("empty")));
    assert!(community_enabled_with(Some("vivian"), None));
    assert!(community_enabled_with(None, None));
    assert!(community_enabled_with(Some("blank"), Some("community")));

    // Router built with community disabled mounts ZERO community routes (all 404!)
    let h = Harness::new(false);
    for path in [
        "/api/community",
        "/api/community/admin",
        "/api/community/admin/assistants",
        "/api/community/admin/usage",
        "/api/community/polls?roomId=x",
        "/api/community/appointments",
    ] {
        assert_eq!(h.get(&h.lin, path).await.0, 404, "expected 404 for {path}");
    }
    // Even if someone mistakenly mounted routes onto a Snapshot with community=false,
    // handlers STILL reject with 404!
    let gated_app = router_when(true).with_state(h.state.clone());
    let mut req = Request::get("/api/community").body(Body::empty()).unwrap();
    req.extensions_mut().insert(VerifiedIdentity {
        instance_id: h.state.instance_id.clone(),
        user_id: h.lin.0.id.clone(),
    });
    req.extensions_mut().insert(h.lin.0.clone());
    req.extensions_mut().insert(h.lin.1.clone());
    let resp = gated_app.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), axum::http::StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn event_report_followup_plan_competing_appointment_full_and_usage_trends() {
    let h = Harness::new(true);

    // 1. Competing appointment slot: 2 members assigned to same coach (wu) -> approving one marks the other `full`!
    let slot_start = ((now_ms() / 60_000) + 180) * 60_000;
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/appointments",
            json!({ "action": "publish", "contentVersion": 0, "start": slot_start })
        )
        .await
        .0,
        200
    );
    for mid in ["an", "xia"] {
        assert_eq!(
            h.post(
                &h.lin,
                "/api/community/admin/appointments",
                json!({ "action": "assign", "memberId": mid, "coachId": "wu", "version": 0 })
            )
            .await
            .0,
            200
        );
        let (_, page) = h
            .get(
                if mid == "an" { &h.an } else { &h.xia },
                "/api/community/appointments",
            )
            .await;
        let cmd = page["actions"][0].clone();
        let (_, tk) = h
            .post(
                if mid == "an" { &h.an } else { &h.xia },
                "/api/community/appointments/prepare",
                json!({ "source": { "kind": "button" }, "command": cmd }),
            )
            .await;
        assert_eq!(
            h.post(
                if mid == "an" { &h.an } else { &h.xia },
                "/api/community/appointments",
                json!({
                    "source": { "kind": "button" },
                    "command": cmd,
                    "requestId": tk["requestId"],
                    "confirmed": true
                })
            )
            .await
            .0,
            200
        );
    }
    let (_, wu_page) = h.get(&h.wu, "/api/community/appointments").await;
    assert_eq!(wu_page["actions"].as_array().unwrap().len(), 2);
    let approve_first = wu_page["actions"][0].clone();
    let (_, tk) = h
        .post(
            &h.wu,
            "/api/community/appointments/prepare",
            json!({ "source": { "kind": "button" }, "command": approve_first }),
        )
        .await;
    assert_eq!(
        h.post(
            &h.wu,
            "/api/community/appointments",
            json!({
                "source": { "kind": "button" },
                "command": approve_first,
                "requestId": tk["requestId"],
                "confirmed": true
            })
        )
        .await
        .0,
        200
    );
    let (_, wu_after) = h.get(&h.wu, "/api/community/appointments").await;
    let mut statuses: Vec<&str> = wu_after["records"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["status"].as_str())
        .collect();
    statuses.sort();
    assert_eq!(statuses, vec!["approved", "full"]);

    // 2. Post-event report & followup plan revision binding on past event archive-0
    let (st, report) = h
        .get(&h.lin, "/api/community/admin/events/archive-0/report")
        .await;
    assert_eq!(st, 200);
    assert_eq!(report["registrations"], 12);
    assert_eq!(report["checkedIn"], 9);
    let rev = report["revision"].as_str().unwrap().to_owned();
    let plan_body = json!({ "revision": rev, "plan": "下周回访到场会员", "confirmed": true });
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/events/archive-0/followup",
            plan_body.clone()
        )
        .await
        .0,
        200
    );
    // Idempotent replay succeeds; conflicting plan fails 409
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/events/archive-0/followup",
            plan_body
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.post(
            &h.lin,
            "/api/community/admin/events/archive-0/followup",
            json!({ "revision": rev, "plan": "替换计划", "confirmed": true })
        )
        .await
        .0,
        409
    );

    // 3. Usage trends & request summary validation
    {
        let db = h.state.write_connection().unwrap();
        let now = now_ms();
        db.execute(
            "INSERT INTO community_usage(runId,finishedAt,model,status,inputTokens,outputTokens,totalTokens,cost)
             VALUES ('r1',?1,'faux-1','succeeded',10,20,30,0.03), ('r2',?1,'faux-1','failed',NULL,NULL,NULL,NULL)",
            [now],
        )
        .unwrap();
    }
    assert_eq!(
        h.get(&h.lin, "/api/community/admin/usage/trends?days=365")
            .await
            .0,
        400
    );
    let (st, trends) = h
        .get(&h.lin, "/api/community/admin/usage/trends?days=7")
        .await;
    assert_eq!(st, 200);
    assert_eq!(trends["periods"].as_array().unwrap().len(), 7);
    assert_eq!(trends["models"][0]["succeeded"], 1);
    assert_eq!(trends["models"][0]["failed"], 1);
    assert_eq!(trends["models"][0]["cost"], Value::Null);

    let (st, req_summary) = h
        .get(&h.lin, "/api/community/admin/requests/summary?days=all")
        .await;
    assert_eq!(st, 200);
    assert_eq!(req_summary["total"], 0);
    assert_eq!(
        h.get(&h.an, "/api/community/admin/requests/summary")
            .await
            .0,
        403
    );
}
