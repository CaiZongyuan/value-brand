use std::sync::Arc;

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use chrono::{TimeZone, Utc};
use rusqlite::Connection;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

use super::{
    CatalogModel, ModelCatalog, StaticCatalogProvider, daily_totals, day_start, router_with_catalog,
};
use crate::{AuthSession, Snapshot, User, VerifiedIdentity, migrations};

fn faux_catalog() -> Arc<StaticCatalogProvider> {
    Arc::new(StaticCatalogProvider(ModelCatalog {
        mode: "mock".into(),
        models: vec![CatalogModel {
            id: "faux-1".into(),
            label: "开发回显".into(),
            context_window: 128_000,
            levels: vec!["off".into()],
            priced: false,
        }],
    }))
}

fn setup_db() -> (Snapshot, String) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("membership.sqlite");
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
          ('admin-1','林顾问','admin@example.test',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','admin'),
          ('member-1','Vi','trial@example.test',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user');
         INSERT INTO auth_session VALUES
          ('sess-admin','2099-01-01T00:00:00Z','ta','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'admin-1'),
          ('sess-member','2099-01-01T00:00:00Z','tm','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'member-1');
         INSERT INTO membership_users(userId) VALUES ('member-1');",
    )
    .unwrap();
    (Snapshot::from_connection(conn, false).unwrap(), instance_id)
}

async fn call_api(
    app: &axum::Router,
    instance_id: &str,
    actor: Option<(&str, &str, &str)>, // (user_id, session_id, role)
    method: &str,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(path);
    if let Some((uid, sid, role)) = actor {
        builder = builder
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
    let body = match body {
        Some(v) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let resp = app
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let bytes = to_bytes(resp.into_body(), 64 * 1024).await.unwrap();
    let val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, val)
}

#[test]
fn day_start_resets_at_beijing_utc_plus_8_midnight() {
    // 2026-06-15 15:59:59.999 UTC == 2026-06-15 23:59:59.999 UTC+8
    let before_midnight = Utc
        .with_ymd_and_hms(2026, 6, 15, 15, 59, 59)
        .unwrap()
        .timestamp_millis()
        + 999;
    // 2026-06-15 16:00:00.000 UTC == 2026-06-16 00:00:00.000 UTC+8
    let at_midnight = Utc
        .with_ymd_and_hms(2026, 6, 15, 16, 0, 0)
        .unwrap()
        .timestamp_millis();
    assert_eq!(day_start(at_midnight), at_midnight);
    assert_eq!(day_start(before_midnight), at_midnight - 86_400_000);
}

#[tokio::test]
async fn reproduces_full_membership_jsonl_lifecycle_and_cancel_decline_usage() {
    let (snap, instance_id) = setup_db();
    let app = router_with_catalog(faux_catalog()).with_state(snap.clone());
    let admin = Some(("admin-1", "sess-admin", "admin"));
    let member = Some(("member-1", "sess-member", "user"));

    // Step 1: unauthenticated GET /api/membership -> 401
    let (st, _) = call_api(&app, &instance_id, None, "GET", "/api/membership", None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Step 5: admin GET /api/admin/membership -> 200
    let (st, overview) = call_api(
        &app,
        &instance_id,
        admin,
        "GET",
        "/api/admin/membership",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(overview["policy"]["version"], 0);
    assert_eq!(overview["members"].as_array().unwrap().len(), 1);

    // Steps 6-7: admin POST /api/admin/membership/policy + exact idempotent replay -> 200
    let policy_payload = json!({
        "version": 0,
        "operationId": "01d1cc00-4249-4ab4-b54a-bf02da970001",
        "enabled": false,
        "plans": [
            {"level":"free","allowedModels":["faux-1"],"dailyTokens":80000,"dailyBudgetMicros":null,"priceMicros":0},
            {"level":"vip","allowedModels":["faux-1"],"dailyTokens":350000,"dailyBudgetMicros":null,"priceMicros":6000000},
            {"level":"pro","allowedModels":["faux-1"],"dailyTokens":1200000,"dailyBudgetMicros":null,"priceMicros":20000000}
        ]
    });
    for _ in 0..2 {
        let (st, res) = call_api(
            &app,
            &instance_id,
            admin,
            "POST",
            "/api/admin/membership/policy",
            Some(policy_payload.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(res["policy"]["version"], 1);
        assert_eq!(res["policy"]["plans"][0]["dailyTokens"], 80_000);
    }

    // Step 12: member GET /api/membership -> level=free, managed=true, version=0
    let (st, me) = call_api(&app, &instance_id, member, "GET", "/api/membership", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me["level"], "free");
    assert_eq!(me["managed"], true);
    assert_eq!(me["version"], 0);
    assert_eq!(me["policyVersion"], 1);

    // Step 14: non-admin POST /api/admin/membership/policy -> 403
    let (st, _) = call_api(
        &app,
        &instance_id,
        member,
        "POST",
        "/api/admin/membership/policy",
        Some(policy_payload.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Step 15: member POST /api/membership/request -> 200
    let (st, req_res) = call_api(
        &app,
        &instance_id,
        member,
        "POST",
        "/api/membership/request",
        Some(json!({
            "level": "vip",
            "operationId": "01d1cc00-4249-4ab4-b54a-bf02da970003",
            "version": 0,
            "policyVersion": 1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(req_res["version"], 1);
    assert_eq!(req_res["pending"]["level"], "vip");

    // Step 16: member GET /api/membership -> pending.level == vip
    let (st, me) = call_api(&app, &instance_id, member, "GET", "/api/membership", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me["level"], "free");
    assert_eq!(me["version"], 1);
    assert_eq!(me["pending"]["level"], "vip");

    // Steps 19-20: admin approve + idempotent replay -> 200
    let approve_body = json!({
        "operationId": "01d1cc00-4249-4ab4-b54a-bf02da970005",
        "version": 1,
        "action": "approve",
        "level": "vip",
        "days": 30,
        "requestId": "01d1cc00-4249-4ab4-b54a-bf02da970003"
    });
    for _ in 0..2 {
        let (st, _) = call_api(
            &app,
            &instance_id,
            admin,
            "POST",
            "/api/admin/membership/members/member-1",
            Some(approve_body.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Step 21: admin extend vip +2 days -> 200
    let (st, _) = call_api(
        &app,
        &instance_id,
        admin,
        "POST",
        "/api/admin/membership/members/member-1",
        Some(json!({
            "operationId": "01d1cc00-4249-4ab4-b54a-bf02da970006",
            "version": 2,
            "action": "extend",
            "level": "vip",
            "days": 2
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Step 24: member GET /api/membership -> level=vip, managed=true, version=3
    let (st, me) = call_api(&app, &instance_id, member, "GET", "/api/membership", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me["level"], "vip");
    assert_eq!(me["managed"], true);
    assert_eq!(me["version"], 3);
    assert!(me["expiresAt"].as_i64().unwrap() > 0);

    // Step 28: admin set back to free (days: 0) -> 200
    let (st, _) = call_api(
        &app,
        &instance_id,
        admin,
        "POST",
        "/api/admin/membership/members/member-1",
        Some(json!({
            "operationId": "01d1cc00-4249-4ab4-b54a-bf02da970007",
            "version": 3,
            "action": "set",
            "level": "free",
            "days": 0
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Step 31: member GET /api/membership -> level=free, managed=true, version=4
    let (st, me) = call_api(&app, &instance_id, member, "GET", "/api/membership", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me["level"], "free");
    assert_eq!(me["managed"], true);
    assert_eq!(me["version"], 4);

    // Extra coverage: member requests pro, then cancels via /api/membership/cancel
    let req_id = Uuid::new_v4().to_string();
    let (st, _) = call_api(
        &app,
        &instance_id,
        member,
        "POST",
        "/api/membership/request",
        Some(json!({
            "level": "pro",
            "operationId": req_id,
            "version": 4,
            "policyVersion": 1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, cancelled) = call_api(
        &app,
        &instance_id,
        member,
        "POST",
        "/api/membership/cancel",
        Some(json!({
            "operationId": Uuid::new_v4().to_string(),
            "version": 5,
            "requestId": req_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cancelled["version"], 6);
    assert!(cancelled["pending"].is_null());

    // Extra coverage: Beijing UTC+8 daily usage aggregation ignores yesterday's calls
    let now_ts = Utc::now().timestamp_millis();
    let today_start = day_start(now_ts);
    {
        let db = snap.write_connection().unwrap();
        db.execute_batch(&format!(
            "INSERT INTO agent_model_calls
               (id, runId, subject, period, version, startedAt, turn, state, reserved, totalTokens, costMicros, reservedMicros)
             VALUES
               (1, 'r-old', 'member-1', '2026-06', 1, {}, 't1', 'settled', 0, 9999, 500, 0),
               (2, 'r-new', 'member-1', '2026-06', 1, {}, 't1', 'settled', 200, 1500, 300, 100);",
            today_start - 1000,
            today_start + 1000
        ))
        .unwrap();
        let totals = daily_totals(&db, "member-1", now_ts).unwrap();
        assert_eq!(totals.used_tokens, 1500);
        assert_eq!(totals.reserved_tokens, 200);
        assert_eq!(totals.used_micros, 300);
        assert_eq!(totals.reserved_micros, 100);
        assert_eq!(totals.resets_at, today_start + 86_400_000);
    }
}

#[tokio::test]
async fn policy_rejects_unpriced_budget_micros_and_non_zero_free_price() {
    let (snap, instance_id) = setup_db();
    let app = router_with_catalog(faux_catalog()).with_state(snap);
    let admin = Some(("admin-1", "sess-admin", "admin"));

    // Budget micros on unpriced model -> 400
    let (st, _) = call_api(
        &app,
        &instance_id,
        admin,
        "POST",
        "/api/admin/membership/policy",
        Some(json!({
            "version": 0,
            "operationId": Uuid::new_v4().to_string(),
            "enabled": true,
            "plans": [
                {"level":"free","allowedModels":["faux-1"],"dailyTokens":null,"dailyBudgetMicros":1000,"priceMicros":0},
                {"level":"vip","allowedModels":["faux-1"],"dailyTokens":100,"dailyBudgetMicros":null,"priceMicros":null},
                {"level":"pro","allowedModels":["faux-1"],"dailyTokens":200,"dailyBudgetMicros":null,"priceMicros":null}
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Non-zero free price -> 400
    let (st, _) = call_api(
        &app,
        &instance_id,
        admin,
        "POST",
        "/api/admin/membership/policy",
        Some(json!({
            "version": 0,
            "operationId": Uuid::new_v4().to_string(),
            "enabled": true,
            "plans": [
                {"level":"free","allowedModels":["faux-1"],"dailyTokens":100,"dailyBudgetMicros":null,"priceMicros":1},
                {"level":"vip","allowedModels":["faux-1"],"dailyTokens":100,"dailyBudgetMicros":null,"priceMicros":null},
                {"level":"pro","allowedModels":["faux-1"],"dailyTokens":200,"dailyBudgetMicros":null,"priceMicros":null}
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn admin_decline_and_expired_membership_downgrade_to_free() {
    let (snap, instance_id) = setup_db();
    let app = router_with_catalog(faux_catalog()).with_state(snap.clone());
    let admin = Some(("admin-1", "sess-admin", "admin"));
    let member = Some(("member-1", "sess-member", "user"));

    let req_id = Uuid::new_v4().to_string();
    let (st, _) = call_api(
        &app,
        &instance_id,
        member,
        "POST",
        "/api/membership/request",
        Some(json!({
            "level": "vip",
            "operationId": req_id,
            "version": 0,
            "policyVersion": 0
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = call_api(
        &app,
        &instance_id,
        admin,
        "POST",
        "/api/admin/membership/members/member-1",
        Some(json!({
            "operationId": Uuid::new_v4().to_string(),
            "version": 1,
            "action": "decline",
            "level": "vip",
            "days": 0,
            "requestId": req_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Simulate expired VIP row -> reports as free with expiresAt: null
    {
        let db = snap.write_connection().unwrap();
        db.execute(
            "UPDATE membership_users SET level='vip', expiresAt=1 WHERE userId='member-1'",
            [],
        )
        .unwrap();
    }
    let (st, me) = call_api(&app, &instance_id, member, "GET", "/api/membership", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me["level"], "free");
    assert!(me["expiresAt"].is_null());
    assert!(me["pending"].is_null());
}
