use std::net::{Ipv4Addr, SocketAddr};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::ConnectInfo,
    http::{
        Request, StatusCode,
        header::{AUTHORIZATION, CONTENT_TYPE},
    },
};
use base64::{Engine, engine::general_purpose::STANDARD};
use p256::{
    SecretKey,
    ecdsa::{Signature, SigningKey, signature::Signer},
    pkcs8::{EncodePublicKey, LineEnding},
};
use rusqlite::Connection;
use serde_json::{Value, json};
use tower::ServiceExt;

use crate::{
    migrations::{self, InitOptions},
    server,
};

fn peer() -> ConnectInfo<SocketAddr> {
    ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 54321)))
}

async fn send_json(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .extension(peer());
    if let Some(tok) = token {
        builder = builder.header(AUTHORIZATION, format!("Bearer {tok}"));
    }
    let body = match body {
        Some(v) => {
            builder = builder.header(CONTENT_TYPE, "application/json");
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
    let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    let val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, val)
}

struct TestHarness {
    _dir: tempfile::TempDir,
    db_path: std::path::PathBuf,
    app: Router,
    admin_token: String,
    user_token: String,
}

impl TestHarness {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("business.sqlite");
        migrations::initialize_with_options(
            &db_path,
            InitOptions {
                production: false,
                seed_demo: true,
                bootstrap_file: None,
            },
        )
        .unwrap();
        let app = server::router_with_options(&db_path, None, true).unwrap();

        let (st, admin_login) = send_json(
            &app,
            "POST",
            "/api/login",
            None,
            Some(json!({ "email": "admin@example.test", "password": "123qwe" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let admin_token = admin_login["token"].as_str().unwrap().to_owned();

        let (st, user_login) = send_json(
            &app,
            "POST",
            "/api/login",
            None,
            Some(json!({ "email": "user1@example.test", "password": "123qwe" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let user_token = user_login["token"].as_str().unwrap().to_owned();

        Self {
            _dir: dir,
            db_path,
            app,
            admin_token,
            user_token,
        }
    }

    async fn register_p256_key(&self, token: &str, label: &str) -> (SigningKey, String) {
        let mut scalar = [0u8; 32];
        getrandom::fill(&mut scalar).unwrap();
        let secret = SecretKey::from_slice(&scalar).unwrap();
        let signing_key = SigningKey::from(&secret);
        let pub_pem = secret
            .public_key()
            .to_public_key_pem(LineEnding::LF)
            .unwrap();
        let (st, body) = send_json(
            &self.app,
            "POST",
            "/api/approvals/keys",
            Some(token),
            Some(json!({
                "deviceLabel": label,
                "publicKey": pub_pem,
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "register_p256_key failed: {body}");
        let key_id = body["keyId"].as_str().unwrap().to_owned();
        (signing_key, key_id)
    }

    async fn mint_agent_token(
        &self,
        token: &str,
        label: &str,
        max_risk_tier: &str,
    ) -> (String, String) {
        let (st, body) = send_json(
            &self.app,
            "POST",
            "/api/auth/agent-tokens",
            Some(token),
            Some(json!({
                "label": label,
                "maxRiskTier": max_risk_tier,
                "ttlSeconds": 3600,
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "mint_agent_token failed: {body}");
        let raw_token = body["token"].as_str().unwrap().to_owned();
        let token_id = body["tokenId"].as_str().unwrap().to_owned();
        assert!(raw_token.starts_with("vba_"));
        (raw_token, token_id)
    }

    async fn confirm_with_p256(
        &self,
        human_token: &str,
        approval_id: &str,
        signing_key: &SigningKey,
        key_id: Option<&str>,
    ) -> (StatusCode, Value) {
        let (ch_st, ch) = send_json(
            &self.app,
            "GET",
            &format!("/api/approvals/{approval_id}/challenge"),
            Some(human_token),
            None,
        )
        .await;
        assert_eq!(ch_st, StatusCode::OK, "challenge failed: {ch}");
        let msg = ch["challengeMessage"].as_str().unwrap();
        let nonce = ch["serverNonce"].as_str().unwrap();
        let sig: Signature = signing_key.sign(msg.as_bytes());
        let sig_b64 = STANDARD.encode(sig.to_bytes());
        let mut payload = json!({
            "serverNonce": nonce,
            "signature": sig_b64,
            "planDigest": ch["planDigest"],
            "baseStateHash": ch["baseStateHash"],
        });
        if let Some(kid) = key_id {
            payload["keyId"] = json!(kid);
        }
        send_json(
            &self.app,
            "POST",
            &format!("/api/approvals/{approval_id}/confirm"),
            Some(human_token),
            Some(payload),
        )
        .await
    }
}

#[tokio::test]
async fn template_install_vivian_and_blank_and_full_crud_without_ai() {
    let h = TestHarness::new().await;
    let (signing_key, key_id) = h.register_p256_key(&h.admin_token, "Admin Mac").await;

    // 1. Verify catalog NEVER registers approval.confirm.
    let (st, cat) = send_json(
        &h.app,
        "GET",
        "/api/business/catalog",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cmds = cat["commands"].as_array().unwrap();
    assert!(cmds.len() >= 20);
    assert!(
        !cmds
            .iter()
            .any(|c| c["commandId"].as_str() == Some("approval.confirm")),
        "catalog must NEVER expose approval.confirm"
    );

    // 2. Preview & install Vivian Club template (R2 -> needs_confirmation -> CSCAP confirm).
    let (st, prev) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/template.install/preview",
        Some(&h.admin_token),
        Some(json!({ "input": { "templateId": "vivian_club" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(prev["needsConfirmation"], true);
    assert_eq!(
        prev["after"]["servicesToCreate"].as_array().unwrap().len(),
        5
    );
    assert_eq!(prev["after"]["fakeMembersSeeded"], 0);

    let (st, exec_tpl) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/template.install/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": { "templateId": "vivian_club" },
            "idempotencyKey": "tpl-install-1",
            "source": "web"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(exec_tpl["status"], "needs_confirmation");
    let apr_id = exec_tpl["approvalId"].as_str().unwrap().to_owned();

    // Before confirmation, services must still be empty.
    let (st, svcs_before) = send_json(
        &h.app,
        "GET",
        "/api/business/services",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(svcs_before["services"].as_array().unwrap().len(), 0);

    let (st, confirmed) = h
        .confirm_with_p256(&h.admin_token, &apr_id, &signing_key, Some(&key_id))
        .await;
    assert_eq!(st, StatusCode::OK, "template confirm failed: {confirmed}");
    assert_eq!(confirmed["status"], "executed");
    assert_eq!(confirmed["data"]["definitionRevision"], 1);
    assert_eq!(confirmed["data"]["fakeMembersSeeded"], 0);

    // Verify 5 services, 6 teams, and ZERO fake members/employees!
    let (st, desc) = send_json(
        &h.app,
        "GET",
        "/api/business/describe",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(desc["counts"]["services"], 5);
    assert_eq!(desc["counts"]["teams"], 6);
    assert_eq!(desc["counts"]["members"], 0);
    assert_eq!(desc["counts"]["employees"], 0);

    // 3. Full CRUD for unbound employees (accountId = null), unbound members (accountId = null),
    // custom services, and tasks — zero AI/model calls!
    let (st, emp_res) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/employee.create/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": {
                "employeeId": "emp_coach_1",
                "name": "周宁",
                "role": "coach",
                "teamId": "team_pilates",
                "accountId": null,
                "phone": "13900000001"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "employee.create failed: {emp_res}");
    assert_eq!(emp_res["status"], "executed");
    assert!(emp_res["data"]["employee"]["accountId"].is_null());

    let (st, emp_upd) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/employee.update/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": { "employeeId": "emp_coach_1", "role": "senior_coach" },
            "expectedRevision": 1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(emp_upd["data"]["employee"]["revision"], 2);
    assert_eq!(emp_upd["data"]["employee"]["role"], "senior_coach");

    let (st, mem_res) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.create/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": {
                "memberId": "M-101",
                "name": "苏婉",
                "accountId": null,
                "phone": "13800001001",
                "tier": "vip",
                "ownerEmployeeId": "emp_coach_1",
                "expiresOn": "2027-12-31",
                "custom": { "skinType": "sensitive" }
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "member.create failed: {mem_res}");
    assert!(mem_res["data"]["member"]["accountId"].is_null());
    assert_eq!(mem_res["data"]["member"]["custom"]["skinType"], "sensitive");

    // Verify business_members is strictly decoupled from LLM `membership_users` table!
    {
        let conn = Connection::open(&h.db_path).unwrap();
        let llm_row: i64 = conn
            .query_row(
                "SELECT count(*) FROM membership_users WHERE userId='M-101'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            llm_row, 0,
            "business_members must stay decoupled from membership_users"
        );
    }

    // Create custom service + create & complete task.
    let (st, svc_res) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/service.create/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": {
                "serviceId": "svc_spa_custom",
                "name": "芳疗 SPA",
                "unitMinutes": 90,
                "defaultCapacity": 2,
                "priceCents": 98000
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(svc_res["data"]["service"]["serviceId"], "svc_spa_custom");

    let (st, task_res) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/task.create/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": {
                "title": "回访苏婉体验反馈",
                "priority": "high",
                "assigneeEmployeeId": "emp_coach_1",
                "memberId": "M-101"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let task_id = task_res["data"]["task"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();

    let (st, done_res) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/task.complete/execute",
        Some(&h.admin_token),
        Some(json!({ "input": { "taskId": task_id } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(done_res["data"]["task"]["status"], "completed");

    // Verify audit.list works and never leaks sensitive values.
    let (st, audit) = send_json(
        &h.app,
        "GET",
        "/api/business/audit",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let audit_str = audit.to_string();
    assert!(!audit["entries"].as_array().unwrap().is_empty());
    assert!(!audit_str.contains("vba_"));
    assert!(!audit_str.contains("serverNonce"));

    // 4. Also verify Blank template on a fresh isolated database!
    let blank_h = TestHarness::new().await;
    let (st, blank_exec) = send_json(
        &blank_h.app,
        "POST",
        "/api/business/commands/template.install/execute",
        Some(&blank_h.admin_token),
        Some(json!({ "input": { "templateId": "blank" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let blank_apr = blank_exec["approvalId"].as_str().unwrap().to_owned();
    // Without registered P-256 key, R2 allows verified HumanInteractive portal confirmation with serverNonce.
    let (ch_st, ch) = send_json(
        &blank_h.app,
        "GET",
        &format!("/api/approvals/{blank_apr}/challenge"),
        Some(&blank_h.admin_token),
        None,
    )
    .await;
    assert_eq!(ch_st, StatusCode::OK);
    assert_eq!(ch["requiresSignature"], false);
    let (cf_st, cf) = send_json(
        &blank_h.app,
        "POST",
        &format!("/api/approvals/{blank_apr}/confirm"),
        Some(&blank_h.admin_token),
        Some(json!({
            "serverNonce": ch["serverNonce"],
            "confirmationMode": "portal"
        })),
    )
    .await;
    assert_eq!(cf_st, StatusCode::OK, "blank portal confirm failed: {cf}");
    let (st, blank_desc) = send_json(
        &blank_h.app,
        "GET",
        "/api/business/describe",
        Some(&blank_h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(blank_desc["counts"]["services"], 0);
    assert_eq!(blank_desc["counts"]["teams"], 1);
    assert_eq!(blank_desc["counts"]["members"], 0);
}

#[tokio::test]
async fn appointment_interval_overlap_and_capacity_limit_atomically_rejected() {
    let h = TestHarness::new().await;
    let (signing_key, key_id) = h.register_p256_key(&h.admin_token, "Studio Desk").await;

    // Seed 2 coaches, 3 members, and a capacity-2 service + capacity-1 service.
    for (eid, name) in [("coach_a", "林欣"), ("coach_b", "周宁")] {
        let (st, _) = send_json(
            &h.app,
            "POST",
            "/api/business/commands/employee.create/execute",
            Some(&h.admin_token),
            Some(json!({ "input": { "employeeId": eid, "name": name, "role": "coach" } })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    for (mid, name) in [("m1", "会员甲"), ("m2", "会员乙"), ("m3", "会员丙")] {
        let (st, _) = send_json(
            &h.app,
            "POST",
            "/api/business/commands/member.create/execute",
            Some(&h.admin_token),
            Some(json!({ "input": { "memberId": mid, "name": name } })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    let (st, _) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/service.create/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": { "serviceId": "svc_group2", "name": "普拉提双人班", "unitMinutes": 60, "defaultCapacity": 2 }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Base timestamp: 2027-02-01T10:00:00Z
    let h10_00: i64 = 1_801_476_000_000;
    let h10_30: i64 = h10_00 + 30 * 60_000;
    let h11_00: i64 = h10_00 + 60 * 60_000;
    let h11_30: i64 = h10_00 + 90 * 60_000;
    let h12_00: i64 = h10_00 + 120 * 60_000;

    // 1. Book [10:00, 11:00) for m1 with coach_a -> OK.
    let (st, b1) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/appointment.book/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": {
                "serviceId": "svc_group2",
                "memberId": "m1",
                "coachEmployeeId": "coach_a",
                "startAt": h10_00,
                "endAt": h11_00
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "booking 1 failed: {b1}");
    let appt1_id = b1["data"]["appointment"]["appointmentId"]
        .as_str()
        .unwrap()
        .to_owned();

    // 2. Overlapping [10:30, 11:30) for coach_a -> REJECTED 409 coach_time_overlap!
    let (st, overlap_resp) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/appointment.book/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": {
                "serviceId": "svc_group2",
                "memberId": "m2",
                "coachEmployeeId": "coach_a",
                "startAt": h10_30,
                "endAt": h11_30
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(overlap_resp["code"], "coach_time_overlap");

    // 3. Adjacent [11:00, 12:00) for coach_a -> OK (half-open interval [10:00, 11:00) does NOT overlap [11:00, 12:00)).
    let (st, adj) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/appointment.book/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": {
                "serviceId": "svc_group2",
                "memberId": "m2",
                "coachEmployeeId": "coach_a",
                "startAt": h11_00,
                "endAt": h12_00
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "adjacent booking failed: {adj}");

    // 4. Same slot [10:00, 11:00) seat 2/2 for m2 -> OK!
    let (st, b2) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/appointment.book/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": {
                "serviceId": "svc_group2",
                "memberId": "m2",
                "coachEmployeeId": "coach_a",
                "startAt": h10_00,
                "endAt": h11_00
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "seat 2/2 failed: {b2}");

    // 5. Same slot [10:00, 11:00) seat 3/2 for m3 -> REJECTED 409 service_capacity_exceeded!
    let (st, cap_err) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/appointment.book/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": {
                "serviceId": "svc_group2",
                "memberId": "m3",
                "coachEmployeeId": "coach_a",
                "startAt": h10_00,
                "endAt": h11_00
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(cap_err["code"], "service_capacity_exceeded");

    // 6. Member double-booking overlap: m1 tries to book coach_b at [10:30, 11:30) -> REJECTED 409 member_time_overlap!
    let (st, mem_err) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/appointment.book/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": {
                "serviceId": "svc_group2",
                "memberId": "m1",
                "coachEmployeeId": "coach_b",
                "startAt": h10_30,
                "endAt": h11_30
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(mem_err["code"], "member_time_overlap");

    // 7. Cancel appt1 via R2 CSCAP approval -> frees 1 seat -> m3 can now book [10:00, 11:00)!
    let (st, cancel_prop) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/appointment.cancel/execute",
        Some(&h.admin_token),
        Some(json!({ "input": { "appointmentId": appt1_id, "reason": "会员改期" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cancel_prop["status"], "needs_confirmation");
    let cancel_apr = cancel_prop["approvalId"].as_str().unwrap();
    let (st, _) = h
        .confirm_with_p256(&h.admin_token, cancel_apr, &signing_key, Some(&key_id))
        .await;
    assert_eq!(st, StatusCode::OK);

    let (st, b3) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/appointment.book/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": {
                "serviceId": "svc_group2",
                "memberId": "m3",
                "coachEmployeeId": "coach_a",
                "startAt": h10_00,
                "endAt": h11_00
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "booking after cancel failed: {b3}");
}

#[tokio::test]
async fn csv_import_preview_detects_duplicates_and_errors_and_commit_requires_cscap() {
    let h = TestHarness::new().await;
    let (signing_key, key_id) = h.register_p256_key(&h.admin_token, "Import Device").await;

    // Seed an existing member with phone 13800001111.
    let (st, _) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.create/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": { "memberId": "M-EXIST", "name": "旧会员", "phone": "13800001111", "tier": "gold" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let csv_payload = concat!(
        "会员号,姓名,手机号,等级,到期日\n",
        "M-CSV-1,陈悦,13800002222,vip,2027-08-15\n",
        "M-CSV-2,许岚,13800003333,black,2027-09-01\n",
        "M-CSV-DUP,重复行,13800002222,silver,2027-10-01\n",
        "M-DB-DUP,库内重复,13800001111,gold,2027-10-01\n",
        "M-ERR-1,,13800004444,silver,2027-10-01\n",
        "M-ERR-2,日期错误,13800005555,silver,2027/13/99\n"
    );

    // 1. Preview (R0 dry-run) detects 2 valid, 2 duplicates (in-file + DB), 2 invalid rows.
    let (st, preview) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.import_csv/preview",
        Some(&h.admin_token),
        Some(json!({ "input": { "csv": csv_payload } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "csv preview failed: {preview}");
    assert_eq!(preview["needsConfirmation"], true);
    assert_eq!(preview["data"]["totalRows"], 6);
    assert_eq!(preview["data"]["willCreateCount"], 2);
    assert_eq!(
        preview["data"]["duplicateRows"].as_array().unwrap().len(),
        2
    );
    assert_eq!(preview["data"]["errorRows"].as_array().unwrap().len(), 2);
    assert_eq!(preview["collisions"].as_array().unwrap().len(), 2);

    // 2. Execute proposes CSCAP ApprovalIntent without mutating DB yet.
    let (st, exec_csv) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.import_csv/execute",
        Some(&h.admin_token),
        Some(json!({ "input": { "csv": csv_payload }, "source": "web" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(exec_csv["status"], "needs_confirmation");
    let apr_id = exec_csv["approvalId"].as_str().unwrap().to_owned();

    let (st, before_list) = send_json(
        &h.app,
        "GET",
        "/api/business/members",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(before_list["members"].as_array().unwrap().len(), 1);

    // 3. Human confirms via CSCAP P-256 signature -> atomically commits exact 2 valid rows!
    let (st, confirmed) = h
        .confirm_with_p256(&h.admin_token, &apr_id, &signing_key, Some(&key_id))
        .await;
    assert_eq!(st, StatusCode::OK, "csv confirm failed: {confirmed}");
    assert_eq!(confirmed["data"]["createdCount"], 2);

    let (st, after_list) = send_json(
        &h.app,
        "GET",
        "/api/business/members",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(after_list["members"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn cscap_all_six_security_proofs() {
    let h = TestHarness::new().await;
    let (signing_key, key_id) = h.register_p256_key(&h.admin_token, "Owner Enclave").await;
    let (agent_token, agent_token_id) = h
        .mint_agent_token(&h.admin_token, "CLI Agent", "R2_PROPOSE")
        .await;

    // Seed 1 employee and 4 members as human so agent tests have clean targets.
    let (st, _) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/employee.create/execute",
        Some(&h.admin_token),
        Some(json!({ "input": { "employeeId": "emp_ops_1", "name": "沈晴", "role": "manager" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    for i in 1..=4 {
        let (st, _) = send_json(
            &h.app,
            "POST",
            "/api/business/commands/member.create/execute",
            Some(&h.admin_token),
            Some(json!({
                "input": { "memberId": format!("m_sec_{i}"), "name": format!("测试会员{i}"), "tier": "silver" }
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Agent proposes an R2 batch_assign -> returns needs_confirmation!
    let (st, prop) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.batch_assign/execute",
        Some(&agent_token),
        Some(json!({
            "input": {
                "memberIds": ["m_sec_1", "m_sec_2"],
                "ownerEmployeeId": "emp_ops_1",
                "tier": "vip"
            },
            "source": "cli"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "agent propose failed: {prop}");
    assert_eq!(prop["status"], "needs_confirmation");
    let apr_id = prop["approvalId"].as_str().unwrap().to_owned();

    // --- PROOF 1: vba_* AgentDelegated token gets HARD 403 on /challenge, /confirm, /agent-tokens, /approvals/keys! ---
    let (st, err) = send_json(
        &h.app,
        "GET",
        &format!("/api/approvals/{apr_id}/challenge"),
        Some(&agent_token),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "agent must get 403 on /challenge: {err}"
    );
    assert_eq!(err["code"], "human_interactive_required");

    let (st, err) = send_json(
        &h.app,
        "POST",
        &format!("/api/approvals/{apr_id}/confirm"),
        Some(&agent_token),
        Some(json!({ "serverNonce": "forged", "signature": "forged" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "agent must get 403 on /confirm: {err}"
    );
    assert_eq!(err["code"], "human_interactive_required");

    let (st, _) = send_json(
        &h.app,
        "POST",
        "/api/auth/agent-tokens",
        Some(&agent_token),
        Some(json!({ "label": "self-escalation" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        "GET",
        "/api/auth/agent-tokens",
        Some(&agent_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        "DELETE",
        &format!("/api/auth/agent-tokens/{agent_token_id}"),
        Some(&agent_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        "POST",
        "/api/approvals/keys",
        Some(&agent_token),
        Some(json!({ "deviceLabel": "rogue", "publicKey": "invalid" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Agent CAN read approval status & preview, NEVER receives serverNonce or serverNonceHash!
    let (st, view) = send_json(
        &h.app,
        "GET",
        &format!("/api/approvals/{apr_id}"),
        Some(&agent_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(view["status"], "pending");
    assert!(view.get("serverNonce").is_none());
    assert!(view.get("serverNonceHash").is_none());

    // Unrelated non-admin user also cannot fetch challenge or confirm admin's approval!
    let (st, _) = send_json(
        &h.app,
        "GET",
        &format!("/api/approvals/{apr_id}/challenge"),
        Some(&h.user_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // --- PROOF 3 (before consuming): Tampered plan / wrong P-256 signature FAILS (403)! ---
    let (ch_st, ch) = send_json(
        &h.app,
        "GET",
        &format!("/api/approvals/{apr_id}/challenge"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(ch_st, StatusCode::OK);
    let challenge_msg = ch["challengeMessage"].as_str().unwrap().to_owned();
    let nonce = ch["serverNonce"].as_str().unwrap().to_owned();

    // 3a. Wrong (unregistered) P-256 private key fails!
    let mut wrong_scalar = [0u8; 32];
    getrandom::fill(&mut wrong_scalar).unwrap();
    let wrong_signing_key = SigningKey::from(&SecretKey::from_slice(&wrong_scalar).unwrap());
    let wrong_sig: Signature = wrong_signing_key.sign(challenge_msg.as_bytes());
    let (st, err) = send_json(
        &h.app,
        "POST",
        &format!("/api/approvals/{apr_id}/confirm"),
        Some(&h.admin_token),
        Some(json!({
            "serverNonce": nonce,
            "signature": STANDARD.encode(wrong_sig.to_bytes()),
            "keyId": key_id,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(err["code"], "invalid_approval_signature");

    // 3b. Valid key signing a tampered message fails!
    let tampered_sig: Signature = signing_key.sign(format!("{challenge_msg}-tampered").as_bytes());
    let (st, err) = send_json(
        &h.app,
        "POST",
        &format!("/api/approvals/{apr_id}/confirm"),
        Some(&h.admin_token),
        Some(json!({
            "serverNonce": nonce,
            "signature": STANDARD.encode(tampered_sig.to_bytes()),
            "keyId": key_id,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(err["code"], "invalid_approval_signature");

    // 3c. Tampered planDigest in request fails!
    let valid_sig: Signature = signing_key.sign(challenge_msg.as_bytes());
    let valid_sig_b64 = STANDARD.encode(valid_sig.to_bytes());
    let (st, err) = send_json(
        &h.app,
        "POST",
        &format!("/api/approvals/{apr_id}/confirm"),
        Some(&h.admin_token),
        Some(json!({
            "serverNonce": nonce,
            "signature": valid_sig_b64,
            "planDigest": "0000000000000000000000000000000000000000000000000000000000000000",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(err["code"], "approval_digest_mismatch");

    // --- PROOF 2: Valid P-256 signature from HumanInteractive executes once; REPLAY returns 409! ---
    let (st, ok_resp) = send_json(
        &h.app,
        "POST",
        &format!("/api/approvals/{apr_id}/confirm"),
        Some(&h.admin_token),
        Some(json!({
            "serverNonce": nonce,
            "signature": valid_sig_b64,
            "keyId": key_id,
            "planDigest": ch["planDigest"],
            "baseStateHash": ch["baseStateHash"],
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "valid p256 confirm failed: {ok_resp}");
    assert_eq!(ok_resp["status"], "executed");
    assert_eq!(ok_resp["data"]["updatedCount"], 2);

    // Replay the exact same signed confirmation -> MUST return 409 approval_already_consumed!
    let (st, replay_err) = send_json(
        &h.app,
        "POST",
        &format!("/api/approvals/{apr_id}/confirm"),
        Some(&h.admin_token),
        Some(json!({
            "serverNonce": nonce,
            "signature": valid_sig_b64,
            "keyId": key_id,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(replay_err["code"], "approval_already_consumed");

    // --- PROOF 4: Stale target record revision after proposal returns 409 stale_approval_state! ---
    let (st, stale_prop) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.archive/execute",
        Some(&agent_token),
        Some(json!({ "input": { "memberId": "m_sec_3", "reason": "测试过期状态" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let stale_apr = stale_prop["approvalId"].as_str().unwrap().to_owned();

    // Mutate m_sec_3 AFTER proposal and BEFORE confirmation!
    let (st, _) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.update/execute",
        Some(&h.admin_token),
        Some(json!({ "input": { "memberId": "m_sec_3", "tier": "black" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Now human signs & submits -> MUST fail with 409 stale_approval_state and NOT archive m_sec_3!
    let (st, stale_err) = h
        .confirm_with_p256(&h.admin_token, &stale_apr, &signing_key, Some(&key_id))
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(stale_err["code"], "stale_approval_state");

    let (st, members_now) = send_json(
        &h.app,
        "GET",
        "/api/business/members?query=m_sec_3",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(members_now["members"][0]["status"], "active");
    assert_eq!(members_now["members"][0]["tier"], "black");

    // --- PROOF 5: Expired approval returns 410 approval_expired! ---
    let (st, exp_prop) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.archive/execute",
        Some(&agent_token),
        Some(json!({ "input": { "memberId": "m_sec_4" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let exp_apr = exp_prop["approvalId"].as_str().unwrap().to_owned();
    let (ch_st, exp_ch) = send_json(
        &h.app,
        "GET",
        &format!("/api/approvals/{exp_apr}/challenge"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(ch_st, StatusCode::OK);
    let exp_sig: Signature =
        signing_key.sign(exp_ch["challengeMessage"].as_str().unwrap().as_bytes());
    {
        let conn = Connection::open(&h.db_path).unwrap();
        conn.execute(
            "UPDATE approval_intents SET expires_at = created_at - 1000 WHERE approval_id=?1",
            [&exp_apr],
        )
        .unwrap();
    }
    let (st, exp_ch_err) = send_json(
        &h.app,
        "GET",
        &format!("/api/approvals/{exp_apr}/challenge"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::GONE);
    assert_eq!(exp_ch_err["code"], "approval_expired");

    let (st, exp_cf_err) = send_json(
        &h.app,
        "POST",
        &format!("/api/approvals/{exp_apr}/confirm"),
        Some(&h.admin_token),
        Some(json!({
            "serverNonce": exp_ch["serverNonce"],
            "signature": STANDARD.encode(exp_sig.to_bytes()),
            "keyId": key_id,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::GONE);
    assert_eq!(exp_cf_err["code"], "approval_expired");

    // --- PROOF 6: Anti-Salami attack — 4th distinct R1 member update by agent within 5m escalates to R2 needs_confirmation! ---
    for i in 1..=3 {
        let (st, upd) = send_json(
            &h.app,
            "POST",
            "/api/business/commands/member.update/execute",
            Some(&agent_token),
            Some(json!({
                "input": { "memberId": format!("m_sec_{i}"), "notes": format!("agent note {i}") },
                "source": "agent"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "agent R1 update {i} failed: {upd}");
        assert_eq!(upd["status"], "executed");
        assert_eq!(upd["escalatedBySalami"], false);
    }

    // 4th distinct member update within 5 min MUST escalate monotonically to R2 needs_confirmation!
    let (st, salami) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.update/execute",
        Some(&agent_token),
        Some(json!({
            "input": { "memberId": "m_sec_4", "notes": "salami attempt 4" },
            "source": "agent"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(salami["status"], "needs_confirmation");
    assert_eq!(salami["riskTier"], "R2");
    assert_eq!(salami["escalatedBySalami"], true);
    let salami_apr = salami["approvalId"].as_str().unwrap().to_owned();

    // Confirm m_sec_4 was NOT mutated before human confirmation!
    let (st, m4_before) = send_json(
        &h.app,
        "GET",
        "/api/business/members?query=m_sec_4",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(m4_before["members"][0]["notes"], "");

    // Human can confirm the salami-escalated approval cleanly with P-256 signature!
    let (st, salami_ok) = h
        .confirm_with_p256(&h.admin_token, &salami_apr, &signing_key, Some(&key_id))
        .await;
    assert_eq!(st, StatusCode::OK, "salami confirm failed: {salami_ok}");
    assert_eq!(salami_ok["data"]["member"]["notes"], "salami attempt 4");

    // Revoking agent token immediately returns 401 on subsequent calls!
    let (st, _) = send_json(
        &h.app,
        "DELETE",
        &format!("/api/auth/agent-tokens/{agent_token_id}"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        "GET",
        "/api/business/describe",
        Some(&agent_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Also verify R0-only agent token is blocked on R1 writes!
    let (r0_token, _) = h
        .mint_agent_token(&h.admin_token, "ReadOnly Agent", "R0")
        .await;
    let (st, _) = send_json(
        &h.app,
        "GET",
        "/api/business/describe",
        Some(&r0_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, err) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.create/execute",
        Some(&r0_token),
        Some(json!({ "input": { "name": "不可创建" } })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(err["code"], "agent_token_risk_tier_exceeded");
}

#[tokio::test]
async fn idempotency_key_replay_returns_original_receipt_without_duplicate_side_effects() {
    let h = TestHarness::new().await;

    let body = json!({
        "input": { "name": "幂等测试会员", "tier": "gold", "phone": "13700009999" },
        "idempotencyKey": "idem-member-create-001",
        "source": "web"
    });

    let (st1, r1) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.create/execute",
        Some(&h.admin_token),
        Some(body.clone()),
    )
    .await;
    assert_eq!(st1, StatusCode::OK);
    assert_eq!(r1["status"], "executed");
    assert_eq!(r1["replayed"], false);
    let rcpt1 = r1["receiptId"].as_str().unwrap().to_owned();
    let mid1 = r1["data"]["member"]["memberId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Exact replay returns original receiptId & memberId with zero duplicate rows!
    let (st2, r2) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.create/execute",
        Some(&h.admin_token),
        Some(body),
    )
    .await;
    assert_eq!(st2, StatusCode::OK);
    assert_eq!(r2["status"], "executed");
    assert_eq!(r2["replayed"], true);
    assert_eq!(r2["receiptId"], rcpt1);
    assert_eq!(r2["data"]["member"]["memberId"], mid1);

    let (st, list) = send_json(
        &h.app,
        "GET",
        "/api/business/members",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list["members"].as_array().unwrap().len(), 1);

    // Reusing the same idempotencyKey with different input returns 409 idempotency_key_conflict!
    let (st3, conflict) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.create/execute",
        Some(&h.admin_token),
        Some(json!({
            "input": { "name": "不同的会员", "tier": "vip" },
            "idempotencyKey": "idem-member-create-001",
            "source": "web"
        })),
    )
    .await;
    assert_eq!(st3, StatusCode::CONFLICT);
    assert_eq!(conflict["code"], "idempotency_key_conflict");
}

#[tokio::test]
async fn cscap_db_plan_tamper_cancel_sec1_der_and_r2_idempotency() {
    let h = TestHarness::new().await;

    // 1. Register P-256 key in SEC1 hex format and verify ASN.1 DER signature works!
    let mut scalar = [0u8; 32];
    getrandom::fill(&mut scalar).unwrap();
    let secret = SecretKey::from_slice(&scalar).unwrap();
    let signing_key = SigningKey::from(&secret);
    let sec1_hex = hex::encode(
        p256::ecdsa::VerifyingKey::from(&signing_key)
            .to_encoded_point(false)
            .as_bytes(),
    );
    let (st, reg_key) = send_json(
        &h.app,
        "POST",
        "/api/approvals/keys",
        Some(&h.admin_token),
        Some(json!({ "deviceLabel": "Android StrongBox", "publicKey": sec1_hex })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "SEC1 hex key registration failed: {reg_key}"
    );
    assert_eq!(reg_key["keyFormat"], "sec1_hex");

    // Seed a member to test cancel + tamper + R2 idempotency.
    let (st, _) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.create/execute",
        Some(&h.admin_token),
        Some(json!({ "input": { "memberId": "m_extra_1", "name": "顾清" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 2. Cancel pending approval -> subsequent /confirm returns 409 approval_cancelled.
    let (st, p_cancel) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.archive/execute",
        Some(&h.admin_token),
        Some(json!({ "input": { "memberId": "m_extra_1" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cancel_apr = p_cancel["approvalId"].as_str().unwrap().to_owned();
    let (st, _) = send_json(
        &h.app,
        "POST",
        &format!("/api/approvals/{cancel_apr}/cancel"),
        Some(&h.admin_token),
        Some(json!({ "reason": "语音取消" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, err) = send_json(
        &h.app,
        "POST",
        &format!("/api/approvals/{cancel_apr}/confirm"),
        Some(&h.admin_token),
        Some(json!({ "serverNonce": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(err["code"], "approval_cancelled");

    // 3. Direct DB tamper of canonical_plan_json rejected with 403 approval_plan_tampered!
    let (st, p_tamper) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.archive/execute",
        Some(&h.admin_token),
        Some(json!({ "input": { "memberId": "m_extra_1" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let tamper_apr = p_tamper["approvalId"].as_str().unwrap().to_owned();
    let (st, ch) = send_json(
        &h.app,
        "GET",
        &format!("/api/approvals/{tamper_apr}/challenge"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let sig_der: Signature = signing_key.sign(ch["challengeMessage"].as_str().unwrap().as_bytes());
    let sig_der_b64 = STANDARD.encode(sig_der.to_der().as_bytes());
    {
        let conn = Connection::open(&h.db_path).unwrap();
        conn.execute(
            "UPDATE approval_intents SET canonical_plan_json = '{\"commandId\":\"member.archive\",\"memberId\":\"m_TAMPERED\"}' WHERE approval_id=?1",
            [&tamper_apr],
        )
        .unwrap();
    }
    let (st, tamper_err) = send_json(
        &h.app,
        "POST",
        &format!("/api/approvals/{tamper_apr}/confirm"),
        Some(&h.admin_token),
        Some(json!({ "serverNonce": ch["serverNonce"], "signature": sig_der_b64 })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(tamper_err["code"], "approval_plan_tampered");

    // 4. Confirm R2 with DER signature + idempotencyKey -> replay returns original executed receipt!
    let r2_body = json!({
        "input": { "memberId": "m_extra_1", "reason": "正常退会" },
        "idempotencyKey": "idem-r2-archive-1"
    });
    let (st, p_r2) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.archive/execute",
        Some(&h.admin_token),
        Some(r2_body.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let r2_apr = p_r2["approvalId"].as_str().unwrap().to_owned();
    let (st, ch2) = send_json(
        &h.app,
        "GET",
        &format!("/api/approvals/{r2_apr}/challenge"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let der_sig: Signature = signing_key.sign(ch2["challengeMessage"].as_str().unwrap().as_bytes());
    let (st, cf2) = send_json(
        &h.app,
        "POST",
        &format!("/api/approvals/{r2_apr}/confirm"),
        Some(&h.admin_token),
        Some(json!({
            "serverNonce": ch2["serverNonce"],
            "signature": STANDARD.encode(der_sig.to_der().as_bytes()),
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "DER signature confirm failed: {cf2}");
    let rcpt = cf2["receiptId"].as_str().unwrap().to_owned();

    // Replay R2 execute with same idempotencyKey -> returns executed receipt without creating new approval!
    let (st, replay) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/member.archive/execute",
        Some(&h.admin_token),
        Some(r2_body),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(replay["status"], "executed");
    assert_eq!(replay["replayed"], true);
    assert_eq!(replay["receiptId"], rcpt);
}

// ============================================================================
// Golden Scenario Packs, Read-Only Analytics SQL, and Streaming Assistant Tests
// ============================================================================

async fn send_sse(
    app: &Router,
    path: &str,
    token: &str,
    body: Value,
) -> (StatusCode, Vec<(String, Value)>) {
    let req = Request::builder()
        .method("POST")
        .uri(path)
        .extension(peer())
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    let raw = String::from_utf8_lossy(&bytes);
    if status == StatusCode::OK {
        assert!(
            content_type.contains("text/event-stream"),
            "expected text/event-stream, got {content_type}: {raw}"
        );
    }

    let mut events = Vec::new();
    let mut current_event = String::new();
    let mut data_lines: Vec<String> = Vec::new();
    for line in raw.lines() {
        if line.is_empty() {
            if !data_lines.is_empty() {
                let joined = data_lines.join("\n");
                let parsed = serde_json::from_str(&joined).unwrap_or(Value::String(joined));
                let ev_name = if current_event.is_empty() {
                    "message".to_owned()
                } else {
                    std::mem::take(&mut current_event)
                };
                events.push((ev_name, parsed));
                data_lines.clear();
            } else {
                current_event.clear();
            }
        } else if let Some(ev) = line.strip_prefix("event:") {
            current_event = ev.trim().to_owned();
        } else if let Some(d) = line.strip_prefix("data:") {
            data_lines.push(d.trim().to_owned());
        }
    }
    if !data_lines.is_empty() {
        let joined = data_lines.join("\n");
        let parsed = serde_json::from_str(&joined).unwrap_or(Value::String(joined));
        let ev_name = if current_event.is_empty() {
            "message".to_owned()
        } else {
            current_event
        };
        events.push((ev_name, parsed));
    }
    (status, events)
}

#[tokio::test]
async fn scenario_flagship_day_seeds_all_10_tabs_fts5_live_cscap_and_preserves_auth() {
    let h = TestHarness::new().await;
    let (signing_key, key_id) = h.register_p256_key(&h.admin_token, "Admin Key").await;
    let (agent_token, agent_token_id) = h
        .mint_agent_token(&h.admin_token, "Ops Bot", "R2_PROPOSE")
        .await;

    let (auth_users_before, auth_sessions_before, approval_keys_before, agent_tokens_before): (
        i64,
        i64,
        i64,
        i64,
    ) = {
        let conn = Connection::open(&h.db_path).unwrap();
        (
            conn.query_row("SELECT count(*) FROM auth_user", [], |r| r.get(0))
                .unwrap(),
            conn.query_row("SELECT count(*) FROM auth_session", [], |r| r.get(0))
                .unwrap(),
            conn.query_row("SELECT count(*) FROM auth_approval_keys", [], |r| r.get(0))
                .unwrap(),
            conn.query_row("SELECT count(*) FROM auth_agent_tokens", [], |r| r.get(0))
                .unwrap(),
        )
    };
    assert!(auth_users_before >= 2);
    assert_eq!(approval_keys_before, 1);
    assert_eq!(agent_tokens_before, 1);

    // 1. GET /api/business/scenarios lists all 5 packs.
    let (st, list_res) = send_json(
        &h.app,
        "GET",
        "/api/business/scenarios",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "list scenarios failed: {list_res}");
    assert_eq!(list_res["packs"].as_array().unwrap().len(), 5);

    // 2. Non-human agent token & non-admin user are blocked from loading scenarios.
    let (st, err_agent) = send_json(
        &h.app,
        "POST",
        "/api/business/scenarios/vivian_flagship_day/load",
        Some(&agent_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(err_agent["code"], "human_interactive_required");

    let (st, _) = send_json(
        &h.app,
        "POST",
        "/api/business/scenarios/vivian_flagship_day/load",
        Some(&h.user_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 3. Load vivian_flagship_day as human admin.
    let (st, loaded) = send_json(
        &h.app,
        "POST",
        "/api/business/scenarios/vivian_flagship_day/load",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "load flagship failed: {loaded}");
    assert_eq!(loaded["ok"], true);
    assert_eq!(loaded["packId"], "vivian_flagship_day");
    assert_eq!(loaded["preservedAuthAndKeys"], true);
    assert_eq!(loaded["counts"]["teams"], 6);
    assert_eq!(loaded["counts"]["employees"], 10);
    assert_eq!(loaded["counts"]["members"], 28);
    assert_eq!(loaded["counts"]["services"], 6);
    assert_eq!(loaded["counts"]["appointments"], 24);
    assert_eq!(loaded["counts"]["tasks"], 16);
    assert_eq!(loaded["counts"]["knowledgeDocs"], 7);
    assert_eq!(loaded["counts"]["analyticsArtifacts"], 3);
    assert_eq!(loaded["counts"]["pendingApprovals"], 2);
    assert_eq!(loaded["counts"]["intakeRecords"], 10);
    assert_eq!(loaded["counts"]["rules"], 2);

    // 4. Verify activePackId + FTS5 Chinese SOP search + Analytics Artifacts + Dynamic Intakes.
    let (st, after_list) = send_json(
        &h.app,
        "GET",
        "/api/business/scenarios",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(after_list["activePackId"], "vivian_flagship_day");
    assert_eq!(after_list["liveCounts"]["members"], 28);

    let (st, kb_res) = send_json(
        &h.app,
        "POST",
        "/api/knowledge/search",
        Some(&h.admin_token),
        Some(json!({ "query": "敏感肌 过敏", "limit": 5 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "kb search failed: {kb_res}");
    let hits = kb_res["hits"].as_array().unwrap();
    assert!(!hits.is_empty(), "expected FTS5 hits for 敏感肌 过敏");
    assert!(
        hits.iter()
            .any(|hit| hit["citation"]["docId"].as_str() == Some("doc_scn_skincare_sop")),
        "expected doc_scn_skincare_sop in hits: {kb_res}"
    );

    let (st, art_res) = send_json(
        &h.app,
        "GET",
        "/api/analytics/artifacts",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(art_res["artifacts"].as_array().unwrap().len(), 3);

    let (st, intake_res) = send_json(
        &h.app,
        "POST",
        "/api/business/commands/record.query/execute",
        Some(&h.admin_token),
        Some(json!({ "input": { "objectId": "member_intake", "limit": 50 } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "record.query failed: {intake_res}");
    assert_eq!(intake_res["data"]["records"].as_array().unwrap().len(), 10);

    // 5. Seeded pending CSCAP approvals ACTUALLY confirm and execute cleanly!
    let (st, apr_list) = send_json(
        &h.app,
        "GET",
        "/api/approvals?status=pending",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let pending = apr_list["approvals"].as_array().unwrap();
    assert_eq!(pending.len(), 2);

    for item in pending {
        let apr_id = item["approvalId"].as_str().unwrap();
        let (cst, cres) = h
            .confirm_with_p256(&h.admin_token, apr_id, &signing_key, Some(&key_id))
            .await;
        assert_eq!(
            cst,
            StatusCode::OK,
            "seeded approval {apr_id} ({}) failed to confirm: {cres}",
            item["commandId"]
        );
        assert_eq!(cres["status"], "executed");
    }

    // Verify both seeded approvals mutated live state!
    {
        let conn = Connection::open(&h.db_path).unwrap();
        let owner_mem04: String = conn
            .query_row(
                "SELECT owner_employee_id FROM business_members WHERE member_id='mem_04'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(owner_mem04, "emp_lin");
        let appt_status: String = conn
            .query_row(
                "SELECT status FROM business_appointments WHERE appointment_id='appt_scn_resched'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(appt_status, "cancelled");
    }

    // 6. Switch to vivian_renewal_sprint & confirm all 3 distinct CSCAP approvals (batch_assign, member.archive, rule.enable).
    let (st, ren_loaded) = send_json(
        &h.app,
        "POST",
        "/api/business/scenarios/vivian_renewal_sprint/load",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "renewal sprint load failed: {ren_loaded}"
    );
    assert_eq!(ren_loaded["counts"]["members"], 16);
    assert_eq!(ren_loaded["counts"]["pendingApprovals"], 3);

    let (st, ren_aprs) = send_json(
        &h.app,
        "GET",
        "/api/approvals?status=pending",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    for item in ren_aprs["approvals"].as_array().unwrap() {
        let apr_id = item["approvalId"].as_str().unwrap();
        let (cst, cres) = h
            .confirm_with_p256(&h.admin_token, apr_id, &signing_key, Some(&key_id))
            .await;
        assert_eq!(
            cst,
            StatusCode::OK,
            "renewal approval {apr_id} failed: {cres}"
        );
    }

    // 7. Switch to vivian_pilates_peak, then reset to vivian_clean_template and blank.
    let (st, pil_loaded) = send_json(
        &h.app,
        "POST",
        "/api/business/scenarios/vivian_pilates_peak/load",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "pilates peak load failed: {pil_loaded}");
    assert_eq!(pil_loaded["counts"]["appointments"], 32);
    assert_eq!(pil_loaded["counts"]["pendingApprovals"], 1);

    let (st, clean_res) = send_json(
        &h.app,
        "POST",
        "/api/business/scenarios/reset",
        Some(&h.admin_token),
        Some(json!({ "mode": "vivian_clean_template" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "reset clean failed: {clean_res}");
    assert_eq!(clean_res["counts"]["teams"], 6);
    assert_eq!(clean_res["counts"]["services"], 5);
    assert_eq!(clean_res["counts"]["members"], 0);
    assert_eq!(clean_res["counts"]["knowledgeDocs"], 0);

    let (st, blank_res) = send_json(
        &h.app,
        "POST",
        "/api/business/scenarios/reset",
        Some(&h.admin_token),
        Some(json!({ "mode": "blank" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(blank_res["counts"]["teams"], 1);
    assert_eq!(blank_res["counts"]["services"], 0);
    assert_eq!(blank_res["counts"]["members"], 0);

    // 8. Verify 100% preservation of auth_user, auth_session, auth_approval_keys, auth_agent_tokens!
    {
        let conn = Connection::open(&h.db_path).unwrap();
        assert_eq!(
            conn.query_row("SELECT count(*) FROM auth_user", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            auth_users_before
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM auth_session", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            auth_sessions_before
        );
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM auth_approval_keys WHERE key_id=?1",
                [&key_id],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            approval_keys_before
        );
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM auth_agent_tokens WHERE token_id=?1",
                [&agent_token_id],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            agent_tokens_before
        );
    }
}

#[tokio::test]
async fn scenario_analytics_density_and_readonly_sql_security() {
    let h = TestHarness::new().await;
    let started = std::time::Instant::now();
    let (st, loaded) = send_json(
        &h.app,
        "POST",
        "/api/business/scenarios/vivian_analytics_density/load",
        Some(&h.admin_token),
        None,
    )
    .await;
    let elapsed = started.elapsed();
    assert_eq!(st, StatusCode::OK, "density load failed: {loaded}");
    assert!(elapsed.as_secs() < 10, "density load too slow: {elapsed:?}");
    assert_eq!(loaded["counts"]["employees"], 20);
    assert_eq!(loaded["counts"]["members"], 300);
    assert_eq!(loaded["counts"]["appointments"], 640);
    assert_eq!(loaded["counts"]["tasks"], 120);
    assert_eq!(loaded["counts"]["intakeRecords"], 80);
    assert_eq!(loaded["counts"]["knowledgeDocs"], 10);
    assert_eq!(loaded["counts"]["analyticsArtifacts"], 4);
    assert_eq!(loaded["counts"]["pendingApprovals"], 2);

    let state = crate::Snapshot::writable(&h.db_path, true).unwrap();
    let admin_actor = super::VerifiedActor {
        instance_id: state.instance_id.clone(),
        user_id: "admin-test".into(),
        session_id: "pi:test".into(),
        auth_role: "admin".into(),
        business_roles: std::collections::HashSet::new(),
        principal: crate::PrincipalKind::PiServerRun {
            run_id: "test".into(),
        },
    };
    let staff_actor = super::VerifiedActor {
        instance_id: state.instance_id.clone(),
        user_id: "staff-test".into(),
        session_id: "pi:test-staff".into(),
        auth_role: "user".into(),
        business_roles: ["consultant".to_owned()].into_iter().collect(),
        principal: crate::PrincipalKind::PiServerRun {
            run_id: "test-staff".into(),
        },
    };

    // 1. Valid aggregation SQL over 300 members & 640 appointments.
    let tier_res = crate::analytics::dataset::run_readonly_sql_sync(
        &state,
        &admin_actor,
        "SELECT tier, COUNT(*) AS cnt FROM business_members GROUP BY tier ORDER BY cnt DESC;",
        50,
    )
    .unwrap();
    let total_members: i64 = tier_res["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["cnt"].as_i64().unwrap())
        .sum();
    assert_eq!(total_members, 300);
    assert_eq!(tier_res["truncated"], false);

    let appt_res = crate::analytics::dataset::run_readonly_sql_sync(
        &state,
        &admin_actor,
        "SELECT COUNT(*) AS cnt FROM business_appointments",
        10,
    )
    .unwrap();
    assert_eq!(appt_res["rows"][0]["cnt"], 640);

    // 2. Truncation & StaffMasked PII masking on phone/email.
    let masked_res = crate::analytics::dataset::run_readonly_sql_sync(
        &state,
        &staff_actor,
        "SELECT member_id, phone, email FROM business_members ORDER BY member_id ASC",
        25,
    )
    .unwrap();
    assert_eq!(masked_res["rowCount"], 25);
    assert_eq!(masked_res["truncated"], true);
    let phone = masked_res["rows"][0]["phone"].as_str().unwrap();
    let email = masked_res["rows"][0]["email"].as_str().unwrap();
    assert!(
        phone.starts_with("***"),
        "staff phone must be masked: {phone}"
    );
    assert!(
        email.contains("***@"),
        "staff email must be masked: {email}"
    );

    // 3. Reject forbidden tables, PRAGMA, DML, multi-statement, and system metadata!
    for bad_sql in [
        "SELECT * FROM auth_user",
        "SELECT * FROM \"auth_session\"",
        "SELECT * FROM approval_intents",
        "SELECT * FROM business_assistant_messages",
        "SELECT * FROM sqlite_master",
        "PRAGMA table_info(business_members)",
        "DELETE FROM business_members",
        "UPDATE business_members SET tier='black'",
        "SELECT 1; DROP TABLE business_members",
        "SELECT load_extension('evil')",
    ] {
        let err =
            crate::analytics::dataset::run_readonly_sql_sync(&state, &admin_actor, bad_sql, 10)
                .expect_err(&format!("expected SQL rejection for: {bad_sql}"));
        assert!(
            matches!(err.status, StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN),
            "unexpected status for {bad_sql}: {:?}",
            err
        );
    }
}

#[tokio::test]
async fn business_assistant_sse_stream_sessions_cscap_kb_analytics_and_r1_writes() {
    let h = TestHarness::new().await;
    let (signing_key, key_id) = h.register_p256_key(&h.admin_token, "Assistant Key").await;

    // Load rich flagship scenario so all tools have authentic live data.
    let (st, _) = send_json(
        &h.app,
        "POST",
        "/api/business/scenarios/vivian_flagship_day/load",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 1. Overview brief turn via SSE -> verifies all SSE event types + session persistence!
    let (st, evs) = send_sse(
        &h.app,
        "/api/business/assistant/stream",
        &h.admin_token,
        json!({
            "message": "请给我生成今天 Vivian 旗舰店的经营简报",
            "activeSection": "overview"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let event_names: Vec<&str> = evs.iter().map(|(n, _)| n.as_str()).collect();
    for required in [
        "meta",
        "thinking",
        "tool_call",
        "tool_result",
        "proposal",
        "delta",
        "done",
    ] {
        assert!(
            event_names.contains(&required),
            "missing SSE event `{required}` in {event_names:?}"
        );
    }
    let done_ev = &evs.iter().find(|(n, _)| n == "done").unwrap().1;
    let session_id = done_ev["sessionId"].as_str().unwrap().to_owned();
    assert_eq!(session_id, "main");
    assert_eq!(done_ev["mode"], "fallback");
    assert_eq!(done_ev["model"], "vivian-local-agent");
    assert!(done_ev["content"].as_str().unwrap().contains("经营简报"));

    // Verify session & message persistence + strict actor scoping.
    let (st, sess_list) = send_json(
        &h.app,
        "GET",
        "/api/business/assistant/sessions",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sess_list["runtimeMode"], "fallback");
    let listed = sess_list["sessions"].as_array().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["sessionId"], "main");
    assert_eq!(listed[0]["isMain"], true);
    assert!(
        listed[0]["mainRoomId"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert_eq!(listed[0]["messageCount"], 2);

    let (st, sess_detail) = send_json(
        &h.app,
        "GET",
        &format!("/api/business/assistant/sessions/{session_id}"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let msgs = sess_detail["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 2);
    assert_eq!(msgs[0]["role"], "user");
    assert_eq!(msgs[1]["role"], "assistant");
    assert!(!msgs[1]["toolCalls"].as_array().unwrap().is_empty());

    // Another user cannot read or delete admin's session.
    let (st, _) = send_json(
        &h.app,
        "GET",
        &format!("/api/business/assistant/sessions/{session_id}"),
        Some(&h.user_token),
        None,
    )
    .await;
    assert!(matches!(st, StatusCode::FORBIDDEN | StatusCode::NOT_FOUND));

    // 2. CSCAP Non-Bypassability: R2 batch_assign creates pending approvalId instead of mutating!
    let owner_before: String = {
        let conn = Connection::open(&h.db_path).unwrap();
        conn.query_row(
            "SELECT owner_employee_id FROM business_members WHERE member_id='mem_04'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!(owner_before, "emp_su");

    let (st, r2_evs) = send_sse(
        &h.app,
        "/api/business/assistant/stream",
        &h.admin_token,
        json!({
            "sessionId": session_id,
            "message": "把 14 天内即将到期的 VIP 会员批量分配给林婉清跟进续费",
            "activeSection": "members"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let approval_prop = r2_evs
        .iter()
        .find(|(n, v)| n == "proposal" && v["kind"] == "approval")
        .map(|(_, v)| v.clone())
        .expect("expected CSCAP approval proposal event");
    assert_eq!(approval_prop["riskTier"], "R2");
    assert_eq!(approval_prop["commandId"], "member.batch_assign");
    let assistant_apr_id = approval_prop["approvalId"].as_str().unwrap().to_owned();
    assert!(assistant_apr_id.starts_with("apr_"));

    // Confirm member was NOT mutated by assistant AND proposer_principal == pi_server_run!
    {
        let conn = Connection::open(&h.db_path).unwrap();
        let owner_after_propose: String = conn
            .query_row(
                "SELECT owner_employee_id FROM business_members WHERE member_id='mem_04'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            owner_after_propose, "emp_su",
            "R2 proposal must NEVER mutate DB before human confirmation!"
        );
        let proposer_principal: String = conn
            .query_row(
                "SELECT proposer_principal FROM approval_intents WHERE approval_id=?1",
                [&assistant_apr_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(proposer_principal, "pi_server_run");
    }

    // Confirm the assistant-created CSCAP approval with human P-256 key -> succeeds cleanly!
    let (cst, cres) = h
        .confirm_with_p256(
            &h.admin_token,
            &assistant_apr_id,
            &signing_key,
            Some(&key_id),
        )
        .await;
    assert_eq!(
        cst,
        StatusCode::OK,
        "assistant approval confirm failed: {cres}"
    );
    assert_eq!(cres["status"], "executed");

    // 3. Real KB Citations turn!
    let (st, kb_evs) = send_sse(
        &h.app,
        "/api/business/assistant/stream",
        &h.admin_token,
        json!({
            "sessionId": session_id,
            "message": "检索知识库：敏感肌过敏应急 SOP 怎么处理？",
            "activeSection": "knowledge"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cit_prop = kb_evs
        .iter()
        .find(|(n, v)| n == "proposal" && v["kind"] == "citation")
        .map(|(_, v)| v.clone())
        .expect("expected KB citation proposal event");
    assert_eq!(cit_prop["docId"], "doc_scn_skincare_sop");
    assert_eq!(cit_prop["relPath"], "sop/敏感肌护理与过敏应急处理SOP.md");
    assert!(cit_prop["lineStart"].as_i64().unwrap() >= 1);

    // 4. Executable Analytics SQL proposal turn!
    let (st, ana_evs) = send_sse(
        &h.app,
        "/api/business/assistant/stream",
        &h.admin_token,
        json!({
            "sessionId": session_id,
            "message": "用 SQL 分析各服务项目的营收排名，生成柱状图",
            "activeSection": "analytics"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ana_prop = ana_evs
        .iter()
        .find(|(n, v)| n == "proposal" && v["kind"] == "analytics")
        .map(|(_, v)| v.clone())
        .expect("expected analytics SQL proposal event");
    assert_eq!(ana_prop["chartKind"], "bar");
    assert!(
        ana_prop["sql"]
            .as_str()
            .unwrap()
            .contains("business_appointments")
    );
    assert!(ana_prop["rowCount"].as_u64().unwrap() > 0);

    // 5. Real R1 write (task.create) via assistant!
    let (st, task_evs) = send_sse(
        &h.app,
        "/api/business/assistant/stream",
        &h.admin_token,
        json!({
            "sessionId": session_id,
            "message": "创建一个高优先级跟进任务：致电黑卡会员沈知微确认春季香氛沙龙",
            "activeSection": "tasks"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        task_evs
            .iter()
            .any(|(n, v)| n == "proposal" && v["kind"] == "refresh" && v["section"] == "tasks"),
        "expected refresh proposal for tasks"
    );
    {
        let conn = Connection::open(&h.db_path).unwrap();
        let created_cnt: i64 = conn
            .query_row(
                "SELECT count(*) FROM business_tasks WHERE title LIKE '%致电黑卡会员沈知微%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(created_cnt, 1);
    }

    // 6. Cancel endpoint + Main session delete guard + Custom topic session delete.
    let (st, cancel_res) = send_json(
        &h.app,
        "POST",
        "/api/business/assistant/cancel",
        Some(&h.admin_token),
        Some(json!({ "runId": "bizrun_nonexistent" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cancel_res["ok"], true);

    // Unified main conversation cannot be deleted from the sidebar.
    let (st, del_main_res) = send_json(
        &h.app,
        "DELETE",
        "/api/business/assistant/sessions/main",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(del_main_res["code"], "cannot_delete_main_chat");

    // Explicit custom topic session (`sessionId: "new"`) still gets a `bas_...` ID and can be deleted.
    let (st, custom_evs) = send_sse(
        &h.app,
        "/api/business/assistant/stream",
        &h.admin_token,
        json!({
            "sessionId": "new",
            "message": "给我一份简短的经营概览",
            "activeSection": "overview"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let custom_sid = custom_evs.iter().find(|(n, _)| n == "done").unwrap().1["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(custom_sid.starts_with("bas_"));

    let (st, del_res) = send_json(
        &h.app,
        "DELETE",
        &format!("/api/business/assistant/sessions/{custom_sid}"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(del_res["ok"], true);

    let (st, _) = send_json(
        &h.app,
        "GET",
        &format!("/api/business/assistant/sessions/{custom_sid}"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn business_assistant_unifies_with_main_chat_room_and_main_agent_tools() {
    let h = TestHarness::new().await;

    // 1. Brand-new user with no `main` room yet: GET /sessions/main returns 200 with empty messages (never 404).
    let (st, empty_main) = send_json(
        &h.app,
        "GET",
        "/api/business/assistant/sessions/main",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(empty_main["session"]["sessionId"], "main");
    assert_eq!(empty_main["session"]["isMain"], true);
    assert!(empty_main["session"]["mainRoomId"].is_null());
    assert_eq!(empty_main["messages"].as_array().unwrap().len(), 0);

    // 2. Load flagship scenario so live business & KB data exist.
    let (st, _) = send_json(
        &h.app,
        "POST",
        "/api/business/scenarios/vivian_flagship_day/load",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 3. Open Main Chat inbox -> creates the user's canonical `kind = 'main'` room.
    let (st, convs) = send_json(
        &h.app,
        "GET",
        "/api/conversations",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let main_room = convs
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["kind"] == "main")
        .expect("expected canonical main chat room");
    let main_room_id = main_room["id"].as_str().unwrap().to_owned();
    let admin_id = main_room["ownerId"].as_str().unwrap().to_owned();

    // Seed prior Main Chat messages (seq 1 & 2) + a personal memory entry.
    let now = crate::business::now_ms().unwrap();
    {
        let conn = Connection::open(&h.db_path).unwrap();
        let human_sender = json!({ "id": &admin_id, "kind": "human", "name": "Admin" }).to_string();
        let agent_sender = json!({
            "id": format!("agent:{admin_id}"),
            "kind": "agent",
            "name": "Vivian",
            "ownerId": &admin_id
        })
        .to_string();
        conn.execute(
            "INSERT INTO chat_messages(id, conversationId, seq, senderId, sender, createdAt, text, status, mentions, attachments)
             VALUES (?1, ?2, 1, ?3, ?4, ?5, '主对话历史：我每周三下午都在旗舰店巡店', 'sent', '[]', '[]')",
            rusqlite::params!["main_msg_1", &main_room_id, &admin_id, &human_sender, now - 20_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages(id, conversationId, seq, senderId, sender, createdAt, text, status, mentions, attachments)
             VALUES (?1, ?2, 2, ?3, ?4, ?5, '好的，已记住您每周三下午在旗舰店巡店。', 'sent', '[]', '[]')",
            rusqlite::params!["main_msg_2", &main_room_id, format!("agent:{admin_id}"), &agent_sender, now - 10_000],
        )
        .unwrap();
        conn.execute(
            "UPDATE chat_rooms SET lastSeq=2, updatedAt=?1 WHERE id=?2",
            rusqlite::params![now - 10_000, &main_room_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO personal_entries(owner, kind, id, data)
             VALUES (?1, 'memory', 'mem_u1_pref', ?2)",
            rusqlite::params![
                &admin_id,
                json!({
                    "id": "mem_u1_pref",
                    "version": 1,
                    "updated": now,
                    "topic": "偏好",
                    "text": "与黑卡会员沟通保持温和克制，优先推荐普拉提私教"
                })
                .to_string()
            ],
        )
        .unwrap();

        // Confirm unified history loader & memory prompt injection directly read Main Chat + personal_entries.
        let history = crate::business::assistant::load_main_room_history_turns(
            &conn,
            &main_room_id,
            &admin_id,
            12,
        )
        .unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0]["role"], "user");
        assert!(history[0]["content"].as_str().unwrap().contains("巡店"));
        assert_eq!(history[1]["role"], "assistant");

        let memories = crate::business::assistant::load_user_personal_memories(
            &conn,
            &admin_id,
            Some(&main_room_id),
        );
        assert!(
            memories.iter().any(|m| m.contains("普拉提私教")),
            "expected personal memory to be loaded: {memories:?}"
        );
        let prompt = crate::business::assistant::build_copilot_system_prompt(
            "members",
            None,
            &[],
            &memories,
        );
        assert!(prompt.contains("与黑卡会员沟通保持温和克制"));
    }

    // 4. Right-sidebar stream targeting `sessionId: "main"` mirrors both user & assistant messages into `chat_messages`!
    let (st, evs) = send_sse(
        &h.app,
        "/api/business/assistant/stream",
        &h.admin_token,
        json!({
            "sessionId": "main",
            "message": "把 14 天内即将到期的 VIP 会员批量分配给林婉清跟进续费",
            "activeSection": "members"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let meta_ev = &evs.iter().find(|(n, _)| n == "meta").unwrap().1;
    let done_ev = &evs.iter().find(|(n, _)| n == "done").unwrap().1;
    assert_eq!(meta_ev["sessionId"], "main");
    assert_eq!(done_ev["sessionId"], "main");
    let assistant_msg_id = done_ev["messageId"].as_str().unwrap().to_owned();

    // 5. Verify `chat_messages` & `auth_changes` were updated in real time for Main Chat!
    {
        let conn = Connection::open(&h.db_path).unwrap();
        let rows: Vec<(String, i64, String, String, String)> = conn
            .prepare(
                "SELECT id, seq, senderId, status, text
                 FROM chat_messages
                 WHERE conversationId=?1
                 ORDER BY seq ASC",
            )
            .unwrap()
            .query_map([&main_room_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(rows.len(), 4, "expected 2 prior + 2 mirrored messages");
        assert_eq!(rows[2].1, 3);
        assert_eq!(rows[2].2, admin_id);
        assert_eq!(rows[2].3, "sent");
        assert!(rows[2].4.contains("林婉清"));
        assert_eq!(rows[3].0, assistant_msg_id);
        assert_eq!(rows[3].1, 4);
        assert_eq!(rows[3].2, format!("agent:{admin_id}"));
        assert_eq!(rows[3].3, "sent");
        assert!(rows[3].4.contains("CSCAP"));

        let last_seq: i64 = conn
            .query_row(
                "SELECT lastSeq FROM chat_rooms WHERE id=?1",
                [&main_room_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(last_seq, 4);

        let change_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM auth_changes WHERE user_id=?1 AND kind='conversation' AND key=?2",
                rusqlite::params![&admin_id, &main_room_id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            change_cnt >= 2,
            "expected auth_changes notifications for mirrored turns, got {change_cnt}"
        );
    }

    // 6. Main Chat HTTP endpoint (`GET /api/conversations/{main_room_id}/messages`) sees all 4 unified messages!
    let (st, main_chat_msgs) = send_json(
        &h.app,
        "GET",
        &format!("/api/conversations/{main_room_id}/messages"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(main_chat_msgs.as_array().unwrap().len(), 4);

    // 7. `GET /api/business/assistant/sessions/main` returns unified timeline with merged toolCalls & proposals!
    let (st, detail) = send_json(
        &h.app,
        "GET",
        "/api/business/assistant/sessions/main",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(detail["session"]["sessionId"], "main");
    assert_eq!(detail["session"]["isMain"], true);
    assert_eq!(detail["session"]["mainRoomId"], main_room_id);
    assert_eq!(detail["session"]["messageCount"], 4);

    let timeline = detail["messages"].as_array().unwrap();
    assert_eq!(timeline.len(), 4);
    assert_eq!(timeline[0]["role"], "user");
    assert!(timeline[0]["content"].as_str().unwrap().contains("巡店"));
    assert_eq!(timeline[1]["role"], "assistant");
    assert_eq!(timeline[2]["role"], "user");
    assert_eq!(timeline[3]["messageId"], assistant_msg_id);
    assert_eq!(timeline[3]["role"], "assistant");
    assert!(
        !timeline[3]["toolCalls"].as_array().unwrap().is_empty(),
        "expected merged toolCalls metadata on mirrored assistant message"
    );
    assert!(
        timeline[3]["proposals"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["kind"] == "approval" && p["approvalId"].as_str().is_some()),
        "expected merged CSCAP approval proposal on mirrored assistant message"
    );

    // 8. `GET /api/business/assistant/sessions` pins ONE unified `"main"` entry (no internal `main:<room_id>` leak).
    let (st, list_res) = send_json(
        &h.app,
        "GET",
        "/api/business/assistant/sessions",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let sessions = list_res["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["sessionId"], "main");
    assert_eq!(sessions[0]["title"], "主对话（同步）");
    assert_eq!(sessions[0]["messageCount"], 4);
    assert_eq!(sessions[0]["isMain"], true);
    assert_eq!(sessions[0]["mainRoomId"], main_room_id);

    // 9. Deleting `"main"` is safely blocked (400) and preserves chat history.
    let (st, del_err) = send_json(
        &h.app,
        "DELETE",
        "/api/business/assistant/sessions/main",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(del_err["code"], "cannot_delete_main_chat");

    // 10. Main Agent (`pi_supervisor::runner::execute_domain_tool`) executes `biz_overview`, `kb_search`,
    //     and `biz_propose_high_risk` under `PiServerRun` (NEVER bypassing CSCAP approval!).
    let snapshot = crate::Snapshot::writable(&h.db_path, true).unwrap();
    let main_scope = crate::pi_supervisor::runner::ToolRunScope {
        run_id: "mainrun_u1_proof".into(),
        room_id: main_room_id.clone(),
        room_kind: "main".into(),
        requester_id: admin_id.clone(),
        requester_role: "admin".into(),
        agent_id: format!("agent:{admin_id}"),
        audience_version: 1,
        allowed_tools: vec![
            "biz_overview".into(),
            "kb_search".into(),
            "biz_propose_high_risk".into(),
        ],
        supports_image: false,
    };

    let ov = crate::pi_supervisor::runner::execute_domain_tool(
        &snapshot,
        &main_scope,
        "biz_overview",
        &json!({}),
    );
    assert!(ov.ok, "biz_overview failed: {:?}", ov.error);
    let ov_val: Value = serde_json::from_str(ov.content.as_deref().unwrap()).unwrap();
    assert!(ov_val["counts"]["members"].as_i64().unwrap() > 0);

    let kb = crate::pi_supervisor::runner::execute_domain_tool(
        &snapshot,
        &main_scope,
        "kb_search",
        &json!({ "query": "敏感肌", "limit": 3 }),
    );
    assert!(kb.ok, "kb_search failed: {:?}", kb.error);
    let kb_val: Value = serde_json::from_str(kb.content.as_deref().unwrap()).unwrap();
    assert!(kb_val["totalReturned"].as_u64().unwrap() >= 1);

    let r2 = crate::pi_supervisor::runner::execute_domain_tool(
        &snapshot,
        &main_scope,
        "biz_propose_high_risk",
        &json!({
            "commandId": "member.batch_assign",
            "input": {
                "memberIds": ["mem_04"],
                "ownerEmployeeId": "emp_lin"
            }
        }),
    );
    assert!(r2.ok, "biz_propose_high_risk failed: {:?}", r2.error);
    let r2_val: Value = serde_json::from_str(r2.content.as_deref().unwrap()).unwrap();
    assert_eq!(r2_val["status"], "needs_confirmation");
    let main_apr_id = r2_val["approvalId"].as_str().unwrap();
    assert!(main_apr_id.starts_with("apr_"));
    assert!(
        r2_val["approvalGuidance"]
            .as_str()
            .unwrap_or_default()
            .contains("业务控制台 -> 待审批"),
        "expected Chinese guidance directing user to Business Console -> 待审批, got: {r2_val}"
    );
    {
        let conn = Connection::open(&h.db_path).unwrap();
        let owner_after: String = conn
            .query_row(
                "SELECT owner_employee_id FROM business_members WHERE member_id='mem_04'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            owner_after, "emp_su",
            "Main Agent biz_propose_high_risk must NEVER mutate business_members!"
        );
        let proposer_principal: String = conn
            .query_row(
                "SELECT proposer_principal FROM approval_intents WHERE approval_id=?1",
                [main_apr_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(proposer_principal, "pi_server_run");
    }
}
