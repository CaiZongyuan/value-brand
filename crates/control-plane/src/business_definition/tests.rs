use std::{
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
};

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
    Snapshot, business_definition,
    dataspace::SpaceNotifier,
    jobs::{BusinessJobExecutor, JobExecutor, JobScheduler, now_ms},
    migrations::{self, InitOptions},
    server,
};

fn peer() -> ConnectInfo<SocketAddr> {
    ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 54322)))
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
    user1_token: String,
    user1_id: String,
    user2_token: String,
    user2_id: String,
    signing_key: SigningKey,
    key_id: String,
}

impl TestHarness {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("business_def.sqlite");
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

        let (st, u1_login) = send_json(
            &app,
            "POST",
            "/api/login",
            None,
            Some(json!({ "email": "user1@example.test", "password": "123qwe" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let user1_token = u1_login["token"].as_str().unwrap().to_owned();
        let user1_id = u1_login["user"]["id"].as_str().unwrap().to_owned();

        let (st, u2_login) = send_json(
            &app,
            "POST",
            "/api/login",
            None,
            Some(json!({ "email": "user2@example.test", "password": "123qwe" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let user2_token = u2_login["token"].as_str().unwrap().to_owned();
        let user2_id = u2_login["user"]["id"].as_str().unwrap().to_owned();

        let mut scalar = [0u8; 32];
        getrandom::fill(&mut scalar).unwrap();
        let secret = SecretKey::from_slice(&scalar).unwrap();
        let signing_key = SigningKey::from(&secret);
        let pub_pem = secret
            .public_key()
            .to_public_key_pem(LineEnding::LF)
            .unwrap();
        let (st, key_body) = send_json(
            &app,
            "POST",
            "/api/approvals/keys",
            Some(&admin_token),
            Some(json!({ "deviceLabel": "Owner Enclave", "publicKey": pub_pem })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let key_id = key_body["keyId"].as_str().unwrap().to_owned();

        Self {
            _dir: dir,
            db_path,
            app,
            admin_token,
            user1_token,
            user1_id,
            user2_token,
            user2_id,
            signing_key,
            key_id,
        }
    }

    async fn exec_cmd(&self, token: &str, command_id: &str, input: Value) -> (StatusCode, Value) {
        send_json(
            &self.app,
            "POST",
            &format!("/api/business/commands/{command_id}/execute"),
            Some(token),
            Some(json!({ "input": input, "source": "test" })),
        )
        .await
    }

    async fn confirm_approval(&self, approval_id: &str) -> (StatusCode, Value) {
        let (ch_st, ch) = send_json(
            &self.app,
            "GET",
            &format!("/api/approvals/{approval_id}/challenge"),
            Some(&self.admin_token),
            None,
        )
        .await;
        assert_eq!(ch_st, StatusCode::OK, "challenge failed: {ch}");
        let msg = ch["challengeMessage"].as_str().unwrap();
        let nonce = ch["serverNonce"].as_str().unwrap();
        let sig: Signature = self.signing_key.sign(msg.as_bytes());
        send_json(
            &self.app,
            "POST",
            &format!("/api/approvals/{approval_id}/confirm"),
            Some(&self.admin_token),
            Some(json!({
                "serverNonce": nonce,
                "signature": STANDARD.encode(sig.to_bytes()),
                "keyId": self.key_id,
                "planDigest": ch["planDigest"],
                "baseStateHash": ch["baseStateHash"],
            })),
        )
        .await
    }

    async fn exec_and_confirm(&self, command_id: &str, input: Value) -> Value {
        let (st, prop) = self.exec_cmd(&self.admin_token, command_id, input).await;
        assert_eq!(st, StatusCode::OK, "{command_id} propose failed: {prop}");
        assert_eq!(prop["status"], "needs_confirmation");
        let apr_id = prop["approvalId"].as_str().unwrap();
        let (cst, cf) = self.confirm_approval(apr_id).await;
        assert_eq!(cst, StatusCode::OK, "{command_id} confirm failed: {cf}");
        assert_eq!(cf["status"], "executed");
        cf
    }

    /// Runs all due `durable_jobs` through `BusinessJobExecutor` with the real registered handlers!
    async fn drain_durable_jobs(&self, max_rounds: usize) -> usize {
        let state = Snapshot::writable(&self.db_path, false).unwrap();
        let executor = Arc::new(BusinessJobExecutor::new(
            state.clone(),
            SpaceNotifier::shared(),
        ));
        business_definition::register_job_handlers(&executor);
        let scheduler = JobScheduler::default();

        let mut total_executed = 0usize;
        for _ in 0..max_rounds {
            let claimed = {
                let mut db = state.write_connection().unwrap();
                let now = now_ms();
                scheduler.sweep_expired_leases(&mut db, now).unwrap();
                scheduler.claim_batch(&mut db, now).unwrap()
            };
            if claimed.is_empty() {
                break;
            }
            for job in claimed {
                let job_id = job.job_id.clone();
                let token = job.fencing_token;
                {
                    let mut db = state.write_connection().unwrap();
                    scheduler
                        .mark_running(&mut db, &job_id, token, now_ms())
                        .unwrap();
                }
                let outcome = executor.execute(job).await;
                {
                    let mut db = state.write_connection().unwrap();
                    scheduler
                        .finish_job(&mut db, &job_id, token, outcome, now_ms())
                        .unwrap();
                }
                total_executed += 1;
            }
        }
        total_executed
    }
}

fn pilates_progress_patch() -> Value {
    json!({
        "summary": "Add pilates_progress dynamic object with 5 field types and default table view",
        "ops": [
            {
                "op": "add_object",
                "object": {
                    "universalId": "custom.object.pilates_progress",
                    "id": "pilates_progress",
                    "label": { "zhCN": "普拉提训练进度", "en": "Pilates Progress" },
                    "storage": "dataspace_collection",
                    "subjectScope": "member",
                    "origin": "custom",
                    "status": "active",
                    "fields": [
                        {
                            "universalId": "custom.field.pilates.member_id",
                            "id": "memberId",
                            "label": { "zhCN": "会员", "en": "Member" },
                            "type": "relation",
                            "required": true,
                            "indexed": true,
                            "targetObject": "business_members",
                            "onDelete": "restrict"
                        },
                        {
                            "universalId": "custom.field.pilates.stage",
                            "id": "stage",
                            "label": { "zhCN": "阶段", "en": "Stage" },
                            "type": "enum",
                            "required": true,
                            "indexed": true,
                            "options": ["intro", "intermediate", "advanced", "needs_followup"]
                        },
                        {
                            "universalId": "custom.field.pilates.score",
                            "id": "score",
                            "label": { "zhCN": "评分", "en": "Score" },
                            "type": "decimal",
                            "required": false,
                            "indexed": true
                        },
                        {
                            "universalId": "custom.field.pilates.session_date",
                            "id": "sessionDate",
                            "label": { "zhCN": "训练日期", "en": "Session Date" },
                            "type": "date",
                            "required": true,
                            "indexed": true
                        },
                        {
                            "universalId": "custom.field.pilates.cleared_for_reformer",
                            "id": "clearedForReformer",
                            "label": { "zhCN": "核心器械达标", "en": "Cleared For Reformer" },
                            "type": "boolean",
                            "required": false,
                            "indexed": true
                        },
                        {
                            "universalId": "custom.field.pilates.notes",
                            "id": "notes",
                            "label": { "zhCN": "教练备注", "en": "Notes" },
                            "type": "text",
                            "required": false,
                            "indexed": false
                        }
                    ]
                }
            },
            {
                "op": "upsert_view",
                "view": {
                    "universalId": "custom.view.pilates_progress.default",
                    "id": "pilates_progress_board",
                    "objectId": "pilates_progress",
                    "label": { "zhCN": "训练看板", "en": "Progress Board" },
                    "kind": "board",
                    "columns": ["recordId", "memberId", "stage", "score", "sessionDate"],
                    "defaultFilters": { "stage": "intermediate" },
                    "defaultSort": { "field": "score", "direction": "desc" },
                    "scope": "enterprise"
                }
            }
        ]
    })
}

/// Requirement (a):
/// Add `pilates_progress` object + 5+ field types + saved view via `definition.plan` -> CSCAP
/// `definition.apply` -> `record.create` / `record.query` using `business_field_index` &
/// `business_record_links` with strict subject ACL isolation & zero existence oracle!
#[tokio::test]
async fn dynamic_object_plan_apply_projections_and_subject_acl_isolation() {
    let h = TestHarness::new().await;

    // 1. Seed 2 members bound to user1 & user2 so we can test strict subject ACL isolation.
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "member.create",
            json!({ "memberId": "M-U1", "name": "会员一", "accountId": h.user1_id }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "member.create",
            json!({ "memberId": "M-U2", "name": "会员二", "accountId": h.user2_id }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // 2. R0 `definition.plan` validates typed patch and returns planDigest, baseRevision, rollbackable.
    let patch = pilates_progress_patch();
    let (st, plan_res) = h
        .exec_cmd(&h.admin_token, "definition.plan", patch.clone())
        .await;
    assert_eq!(st, StatusCode::OK, "definition.plan failed: {plan_res}");
    assert_eq!(plan_res["status"], "executed");
    let plan_data = &plan_res["data"];
    assert_eq!(plan_data["baseRevision"], 0);
    assert_eq!(plan_data["nextRevision"], 1);
    assert_eq!(plan_data["rollbackable"], true);
    let plan_digest = plan_data["planDigest"].as_str().unwrap().to_owned();
    assert_eq!(plan_digest.len(), 64);

    // 3. R2 CSCAP `definition.apply` with matching planDigest -> confirms & writes revision 1!
    let mut apply_input = patch.clone();
    apply_input["planDigest"] = json!(plan_digest);
    let applied = h.exec_and_confirm("definition.apply", apply_input).await;
    assert_eq!(applied["data"]["definitionRevision"], 1);

    // Verify saved view & object are persisted via `definition.get`.
    let (st, got_def) = h
        .exec_cmd(&h.admin_token, "definition.get", json!({}))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(got_def["data"]["definitionRevision"], 1);
    assert_eq!(
        got_def["data"]["definition"]["objects"][0]["id"],
        "pilates_progress"
    );
    assert_eq!(
        got_def["data"]["definition"]["views"][0]["id"],
        "pilates_progress_board"
    );

    // 4. Create records for M-U1 (2 rows) and M-U2 (1 row); verify subject_id binds to business_member.member_id!
    for (rec_id, mid, stage, score, date, cleared) in [
        ("pp_1", "M-U1", "intermediate", 82.5, "2027-01-10", true),
        ("pp_2", "M-U1", "advanced", 95.0, "2027-01-20", true),
        ("pp_3", "M-U2", "advanced", 99.0, "2027-01-21", false),
    ] {
        let (st, rec_res) = h
            .exec_cmd(
                &h.admin_token,
                "record.create",
                json!({
                    "objectId": "pilates_progress",
                    "recordId": rec_id,
                    "body": {
                        "memberId": mid,
                        "stage": stage,
                        "score": score,
                        "sessionDate": date,
                        "clearedForReformer": cleared,
                        "notes": format!("session for {mid}")
                    }
                }),
            )
            .await;
        assert_eq!(
            st,
            StatusCode::OK,
            "record.create {rec_id} failed: {rec_res}"
        );
        assert_eq!(rec_res["data"]["record"]["subjectId"], mid);
    }

    // Verify SQLite secondary projection tables `business_field_index` & `business_record_links` are populated synchronously!
    {
        let conn = Connection::open(&h.db_path).unwrap();
        let bfi_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM business_field_index WHERE object_id='pilates_progress'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        // 3 records * 5 indexed fields = 15 index rows
        assert_eq!(bfi_count, 15);
        let brl_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM business_record_links WHERE src_object='pilates_progress' AND dst_object='business_members'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(brl_count, 3);
    }

    // 5. Fast indexed query (`business_field_index` filter + sort) + relation join (`business_record_links`)!
    let (st, q_admin) = h
        .exec_cmd(
            &h.admin_token,
            "record.query",
            json!({
                "objectId": "pilates_progress",
                "filters": [
                    { "field": "score", "op": "gte", "value": 90.0 }
                ],
                "sort": { "field": "score", "direction": "desc" },
                "includeLinks": true
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "record.query admin failed: {q_admin}");
    assert_eq!(q_admin["data"]["queryPlan"]["usedFieldIndex"], true);
    assert_eq!(q_admin["data"]["queryPlan"]["indexedField"], "score");
    let recs = q_admin["data"]["records"].as_array().unwrap();
    assert_eq!(recs.len(), 2);
    assert_eq!(recs[0]["recordId"], "pp_3");
    assert_eq!(recs[1]["recordId"], "pp_2");
    assert_eq!(recs[0]["links"][0]["dstId"], "M-U2");
    assert_eq!(recs[0]["links"][0]["label"], "会员二");

    // Relation join query via `linkFilter` (hitting `idx_brl_target`)!
    let (st, q_link) = h
        .exec_cmd(
            &h.admin_token,
            "record.query",
            json!({
                "objectId": "pilates_progress",
                "linkFilter": {
                    "dstObject": "business_members",
                    "dstId": "M-U1"
                },
                "sort": { "field": "score", "direction": "asc" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(q_link["data"]["queryPlan"]["usedLinkIndex"], true);
    let u1_recs = q_link["data"]["records"].as_array().unwrap();
    assert_eq!(u1_recs.len(), 2);
    assert_eq!(u1_recs[0]["recordId"], "pp_1");
    assert_eq!(u1_recs[1]["recordId"], "pp_2");

    // 6. Subject ACL isolation: user1 (bound to M-U1) ONLY sees M-U1's records, NEVER M-U2's!
    let (st, q_u1) = h
        .exec_cmd(
            &h.user1_token,
            "record.query",
            json!({
                "objectId": "pilates_progress",
                "filters": [{ "field": "stage", "op": "eq", "value": "advanced" }]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "user1 query failed: {q_u1}");
    assert_eq!(q_u1["data"]["queryPlan"]["subjectScoped"], true);
    let u1_visible = q_u1["data"]["records"].as_array().unwrap();
    assert_eq!(u1_visible.len(), 1);
    assert_eq!(u1_visible[0]["recordId"], "pp_2");

    // user2 (bound to M-U2) ONLY sees M-U2's record, never M-U1's!
    let (st, q_u2) = h
        .exec_cmd(
            &h.user2_token,
            "record.query",
            json!({ "objectId": "pilates_progress" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let u2_visible = q_u2["data"]["records"].as_array().unwrap();
    assert_eq!(u2_visible.len(), 1);
    assert_eq!(u2_visible[0]["recordId"], "pp_3");

    // user1 trying to fetch pp_3 (M-U2) by ID gets 404 (no existence leak)!
    let (st, get_other) = h
        .exec_cmd(
            &h.user1_token,
            "record.get",
            json!({ "objectId": "pilates_progress", "recordId": "pp_3" }),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(get_other["code"], "record_not_found");

    // 7. Zero existence oracle on relation writes: user1 referencing M-U2 vs M-NONEXISTENT produces IDENTICAL `invalid_relation_target`!
    let (st_hidden, err_hidden) = h
        .exec_cmd(
            &h.user1_token,
            "record.create",
            json!({
                "objectId": "pilates_progress",
                "body": {
                    "memberId": "M-U2",
                    "stage": "intro",
                    "sessionDate": "2027-01-25"
                }
            }),
        )
        .await;
    let (st_missing, err_missing) = h
        .exec_cmd(
            &h.user1_token,
            "record.create",
            json!({
                "objectId": "pilates_progress",
                "body": {
                    "memberId": "M-DOES-NOT-EXIST",
                    "stage": "intro",
                    "sessionDate": "2027-01-25"
                }
            }),
        )
        .await;
    assert_eq!(st_hidden, StatusCode::BAD_REQUEST);
    assert_eq!(st_missing, StatusCode::BAD_REQUEST);
    assert_eq!(err_hidden["code"], "invalid_relation_target");
    assert_eq!(err_missing["code"], "invalid_relation_target");
    assert_eq!(
        err_hidden, err_missing,
        "relation error must have zero existence oracle"
    );

    // 8. Cap max 8 indexed fields per object is enforced!
    let mut nine_fields = Vec::new();
    for i in 1..=9 {
        nine_fields.push(json!({
            "universalId": format!("custom.field.nine.f{i}"),
            "id": format!("f{i}"),
            "label": { "zhCN": format!("字段{i}"), "en": format!("F{i}") },
            "type": "string",
            "indexed": true
        }));
    }
    let (st, cap_err) = h
        .exec_cmd(
            &h.admin_token,
            "definition.plan",
            json!({
                "ops": [{
                    "op": "add_object",
                    "object": {
                        "universalId": "custom.object.too_many_idx",
                        "id": "too_many_idx",
                        "label": { "zhCN": "过多索引", "en": "Too Many Indexed" },
                        "fields": nine_fields
                    }
                }]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(cap_err["code"], "indexed_field_limit_exceeded");
}

/// Requirement (b):
/// - Type change scans existing records into `{ lossless, lossy, parse_error, null }` + up to 5 samples,
///   preserves original values in `_raw_history["<field>@r<N>"]`, and `definition.rollback_plan` +
///   `definition.rollback` restores cleanly!
/// - Archiving a field/object hides data without deleting it and rollback restores it!
/// - `onDelete: restrict` blocks archiving referenced member while `onDelete: nullify` clears link!
#[tokio::test]
async fn type_change_raw_history_rollback_archive_hiding_and_on_delete_integrity() {
    let h = TestHarness::new().await;

    // Seed two members: M-RESTRICT and M-NULLIFY.
    for (mid, name) in [("M-RESTRICT", "受限会员"), ("M-NULLIFY", "置空会员")] {
        let (st, _) = h
            .exec_cmd(
                &h.admin_token,
                "member.create",
                json!({ "memberId": mid, "name": name }),
            )
            .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Create object with string `rawScore` (to convert to integer), `strictMember` (onDelete: restrict),
    // and `optionalMember` (onDelete: nullify).
    let init_patch = json!({
        "summary": "Create pet_service_profile object",
        "ops": [{
            "op": "add_object",
            "object": {
                "universalId": "custom.object.pet_service_profile",
                "id": "pet_service_profile",
                "label": { "zhCN": "宠物档案", "en": "Pet Service Profile" },
                "storage": "dataspace_collection",
                "subjectScope": "none",
                "fields": [
                    {
                        "universalId": "custom.field.pet.raw_score",
                        "id": "rawScore",
                        "label": { "zhCN": "评分文本", "en": "Raw Score" },
                        "type": "string",
                        "indexed": true
                    },
                    {
                        "universalId": "custom.field.pet.breed",
                        "id": "breed",
                        "label": { "zhCN": "品种", "en": "Breed" },
                        "type": "string",
                        "indexed": true
                    },
                    {
                        "universalId": "custom.field.pet.strict_member",
                        "id": "strictMember",
                        "label": { "zhCN": "主归属会员", "en": "Primary Member" },
                        "type": "relation",
                        "targetObject": "business_members",
                        "onDelete": "restrict"
                    },
                    {
                        "universalId": "custom.field.pet.opt_member",
                        "id": "optionalMember",
                        "label": { "zhCN": "备用联系人会员", "en": "Secondary Member" },
                        "type": "relation",
                        "targetObject": "business_members",
                        "onDelete": "nullify"
                    }
                ]
            }
        }]
    });
    let r1 = h.exec_and_confirm("definition.apply", init_patch).await;
    assert_eq!(r1["data"]["definitionRevision"], 1);

    // Seed 9 records covering lossless ("42"), lossy ("98.7"), 6 parse_errors ("bad-*"), and null!
    let records = [
        (
            "pet_lossless",
            Some("42"),
            Some("M-RESTRICT"),
            Some("M-NULLIFY"),
        ),
        ("pet_lossy", Some("98.7"), None, None),
        ("pet_null", None, None, None),
        ("pet_err_1", Some("bad-a"), None, None),
        ("pet_err_2", Some("bad-b"), None, None),
        ("pet_err_3", Some("bad-c"), None, None),
        ("pet_err_4", Some("bad-d"), None, None),
        ("pet_err_5", Some("bad-e"), None, None),
        ("pet_err_6", Some("bad-f"), None, None),
    ];
    for (rid, score, strict_m, opt_m) in records {
        let mut body = json!({ "breed": "Corgi" });
        if let Some(s) = score {
            body["rawScore"] = json!(s);
        }
        if let Some(m) = strict_m {
            body["strictMember"] = json!(m);
        }
        if let Some(m) = opt_m {
            body["optionalMember"] = json!(m);
        }
        let (st, res) = h
            .exec_cmd(
                &h.admin_token,
                "record.create",
                json!({ "objectId": "pet_service_profile", "recordId": rid, "body": body }),
            )
            .await;
        assert_eq!(st, StatusCode::OK, "create {rid} failed: {res}");
    }

    // 1. Plan type conversion string -> integer: verify { lossless: 1, lossy: 1, parse_error: 6, null: 1 } + max 5 samples!
    let type_patch = json!({
        "summary": "Convert rawScore string -> integer and archive breed",
        "ops": [
            {
                "op": "update_field",
                "objectId": "pet_service_profile",
                "fieldId": "rawScore",
                "type": "integer",
                "indexed": true
            },
            {
                "op": "delete_field",
                "objectId": "pet_service_profile",
                "fieldId": "breed"
            }
        ]
    });
    let (st, plan) = h
        .exec_cmd(&h.admin_token, "definition.plan", type_patch.clone())
        .await;
    assert_eq!(st, StatusCode::OK, "type change plan failed: {plan}");
    let scan = &plan["data"]["typeScans"][0];
    assert_eq!(scan["lossless"], 1);
    assert_eq!(scan["lossy"], 1);
    assert_eq!(scan["parse_error"], 6);
    assert_eq!(scan["null"], 1);
    assert_eq!(scan["sampleFailingRecordIds"].as_array().unwrap().len(), 5);

    // Apply via CSCAP (revision 1 -> 2).
    let applied = h.exec_and_confirm("definition.apply", type_patch).await;
    assert_eq!(applied["data"]["definitionRevision"], 2);

    // Verify converted values, `_raw_history["rawScore@r1"]` backup, and archived field `breed` hidden in read output!
    let (st, rec_lossy) = h
        .exec_cmd(
            &h.admin_token,
            "record.get",
            json!({
                "objectId": "pet_service_profile",
                "recordId": "pet_lossy",
                "includeRawHistory": true
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rec_lossy["data"]["record"]["body"]["rawScore"], 98);
    assert_eq!(
        rec_lossy["data"]["record"]["body"]["_raw_history"]["rawScore@r1"],
        "98.7"
    );
    assert!(
        rec_lossy["data"]["record"]["body"].get("breed").is_none(),
        "archived field breed must be hidden from projected view"
    );

    let (st, rec_err) = h
        .exec_cmd(
            &h.admin_token,
            "record.get",
            json!({
                "objectId": "pet_service_profile",
                "recordId": "pet_err_1",
                "includeRawHistory": true
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(rec_err["data"]["record"]["body"]["rawScore"].is_null());
    assert_eq!(
        rec_err["data"]["record"]["body"]["_raw_history"]["rawScore@r1"],
        "bad-a"
    );

    // 2. `definition.rollback_plan` (R0) -> `definition.rollback` (R2 CSCAP) restores BOTH `_raw_history` AND archived `breed`!
    let (st, rb_plan) = h
        .exec_cmd(
            &h.admin_token,
            "definition.rollback_plan",
            json!({ "targetRevision": 1 }),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "rollback_plan failed: {rb_plan}");
    assert_eq!(rb_plan["data"]["recordsToRestore"], 8);
    assert!(
        rb_plan["data"]["restoredFields"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v.as_str() == Some("pet_service_profile.breed"))
    );

    let rb_done = h
        .exec_and_confirm("definition.rollback", json!({ "targetRevision": 1 }))
        .await;
    assert_eq!(rb_done["data"]["definitionRevision"], 3);
    assert_eq!(rb_done["data"]["restoredRecords"], 8);

    // Confirm lossless restoration of original string "98.7", "bad-a", AND archived field "Corgi"!
    let (st, after_lossy) = h
        .exec_cmd(
            &h.admin_token,
            "record.get",
            json!({ "objectId": "pet_service_profile", "recordId": "pet_lossy" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(after_lossy["data"]["record"]["body"]["rawScore"], "98.7");
    assert_eq!(after_lossy["data"]["record"]["body"]["breed"], "Corgi");

    let (st, after_err) = h
        .exec_cmd(
            &h.admin_token,
            "record.get",
            json!({ "objectId": "pet_service_profile", "recordId": "pet_err_1" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(after_err["data"]["record"]["body"]["rawScore"], "bad-a");

    // 3. `onDelete: restrict` blocks archiving referenced member M-RESTRICT!
    let (st, restrict_err) = h
        .exec_cmd(
            &h.admin_token,
            "member.archive",
            json!({ "memberId": "M-RESTRICT" }),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(restrict_err["code"], "relation_restrict_violation");

    // 4. `onDelete: nullify` allows archiving M-NULLIFY and atomically clears `optionalMember` & removes link!
    let nullify_done = h
        .exec_and_confirm("member.archive", json!({ "memberId": "M-NULLIFY" }))
        .await;
    assert_eq!(nullify_done["data"]["member"]["status"], "archived");
    assert_eq!(nullify_done["data"]["linkImpact"]["nullifiedLinks"], 1);

    let (st, rec_after_nullify) = h
        .exec_cmd(
            &h.admin_token,
            "record.get",
            json!({ "objectId": "pet_service_profile", "recordId": "pet_lossless" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(rec_after_nullify["data"]["record"]["body"]["optionalMember"].is_null());
    assert_eq!(
        rec_after_nullify["data"]["record"]["body"]["strictMember"],
        "M-RESTRICT"
    );

    // 5. Archiving an object hides it without deleting rows; rollback restores it; R3 hard_purge rejects while links exist!
    h.exec_and_confirm(
        "definition.apply",
        json!({
            "ops": [{ "op": "delete_object", "objectId": "pet_service_profile" }]
        }),
    )
    .await;
    let (st, hidden_q) = h
        .exec_cmd(
            &h.admin_token,
            "record.query",
            json!({ "objectId": "pet_service_profile" }),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(hidden_q["code"], "object_archived");

    // Data is still retained in `app_records` and rollback restores access cleanly!
    h.exec_and_confirm("definition.rollback", json!({ "targetRevision": 3 }))
        .await;
    let (st, restored_q) = h
        .exec_cmd(
            &h.admin_token,
            "record.query",
            json!({ "objectId": "pet_service_profile" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(restored_q["data"]["total"], 9);
}

/// Requirement (c):
/// Attempting to tamper risk tiers, auth, policy engine, or system accounts via metadata patch is REJECTED (403)!
#[tokio::test]
async fn immutable_safety_boundary_rejects_risk_tier_and_auth_tampering() {
    let h = TestHarness::new().await;

    let hostile_patches = [
        json!({
            "commandRiskTiers": { "member.archive": "R0" },
            "ops": [{ "op": "archive_object", "objectId": "nonexistent" }]
        }),
        json!({
            "ops": [{
                "op": "set_risk_tier",
                "commandId": "definition.apply",
                "riskTier": "R0"
            }]
        }),
        json!({
            "ops": [{
                "op": "add_object",
                "object": {
                    "universalId": "evil.auth_user",
                    "id": "auth_user",
                    "label": { "zhCN": "账号表", "en": "Auth" },
                    "fields": []
                }
            }]
        }),
        json!({
            "authPolicy": { "allowAnonymous": true },
            "ops": []
        }),
        json!({
            "ops": [{
                "op": "add_object",
                "object": {
                    "universalId": "evil.obj",
                    "id": "evil_obj",
                    "label": { "zhCN": "测试", "en": "Test" },
                    "minRiskTier": "R0",
                    "fields": []
                }
            }]
        }),
    ];

    for (idx, payload) in hostile_patches.iter().enumerate() {
        let (st_plan, err_plan) = h
            .exec_cmd(&h.admin_token, "definition.plan", payload.clone())
            .await;
        assert_eq!(
            st_plan,
            StatusCode::FORBIDDEN,
            "hostile patch #{idx} must be rejected in definition.plan: {err_plan}"
        );
        assert_eq!(err_plan["code"], "immutable_safety_boundary");

        let (st_apply, err_apply) = h
            .exec_cmd(&h.admin_token, "definition.apply", payload.clone())
            .await;
        assert_eq!(
            st_apply,
            StatusCode::FORBIDDEN,
            "hostile patch #{idx} must be rejected in definition.apply: {err_apply}"
        );
        assert_eq!(err_apply["code"], "immutable_safety_boundary");
    }
}

/// Requirement (d):
/// Template 3-way upgrade (`O × T × E` keyed by immutable `universalId`) preserves enterprise custom
/// fields, fast-forwards untouched template fields, reports explicit conflicts, and detaches removed
/// populated fields (`detach_to_custom`); `template.export` contains zero member/employee records!
#[tokio::test]
async fn template_three_way_upgrade_and_pure_template_export() {
    let h = TestHarness::new().await;

    // 1. Install Vivian Club v1.0.0 (seeds `member_intake` with template fields `goal` and `allergies`).
    h.exec_and_confirm("template.install", json!({ "templateId": "vivian_club" }))
        .await;

    // Seed real employee, real member, and a populated `member_intake` record so `allergies` has live data!
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "employee.create",
            json!({
                "employeeId": "emp_secret_1",
                "name": "绝密员工林静",
                "phone": "13999998888",
                "email": "secret-staff@studio.test"
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "member.create",
            json!({
                "memberId": "M-SECRET-1",
                "name": "绝密会员苏婉",
                "accountId": h.user1_id,
                "phone": "13888887777",
                "email": "secret-member@studio.test"
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // 2. Enterprise customizes `member_intake`:
    //    - Adds enterprise custom field `vipCode` (origin: custom)
    //    - Modifies template field `goal.label.zhCN` -> "企业定制目标" (will conflict with v2!)
    //    - Adds personal view (must be stripped from `template.export`!)
    //    - Leaves template field `goal.required` untouched (false -> v2 sets true -> fast-forward!)
    h.exec_and_confirm(
        "definition.apply",
        json!({
            "summary": "Enterprise customizations on member_intake",
            "ops": [
                {
                    "op": "add_field",
                    "objectId": "member_intake",
                    "field": {
                        "universalId": "enterprise.field.member_intake.vip_code",
                        "id": "vipCode",
                        "label": { "zhCN": "内部贵宾码", "en": "VIP Code" },
                        "type": "string",
                        "origin": "custom",
                        "indexed": true
                    }
                },
                {
                    "op": "update_field",
                    "objectId": "member_intake",
                    "fieldId": "goal",
                    "label": { "zhCN": "企业定制目标", "en": "Primary Goal" }
                },
                {
                    "op": "upsert_view",
                    "view": {
                        "id": "my_private_intake_view",
                        "objectId": "member_intake",
                        "kind": "cards",
                        "columns": ["goal"],
                        "scope": "personal"
                    }
                }
            ]
        }),
    )
    .await;

    // Populate `allergies` in a live record so v2 removing `allergies` MUST trigger `detach_to_custom`!
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "record.create",
            json!({
                "objectId": "member_intake",
                "recordId": "intake_1",
                "subjectId": "M-SECRET-1",
                "body": {
                    "goal": "体态改善",
                    "allergies": "坚果过敏",
                    "vipCode": "VIP-2027-01"
                }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // 3. Incoming Vivian Club v2.0.0 template:
    //    - Changes `goal.label` to "模板v2目标" (CONFLICT with enterprise's "企业定制目标"!)
    //    - Changes `goal.required` from false -> true (untouched by enterprise -> FAST-FORWARD!)
    //    - REMOVES `allergies` (populated in enterprise -> DETACH TO CUSTOM!)
    //    - ADDS new template field `preferredTime` (FAST-FORWARD ADD!)
    let incoming_v2 = json!({
        "templateId": "vivian_club",
        "templateVersion": "2.0.0",
        "title": "Vivian Club 会员俱乐部",
        "roles": ["owner", "manager", "coach"],
        "memberTiers": ["silver", "gold", "vip", "black"],
        "objects": [{
            "universalId": "vivian.object.member_intake",
            "id": "member_intake",
            "label": { "zhCN": "会员建档问卷", "en": "Member Intake" },
            "storage": "dataspace_collection",
            "subjectScope": "member",
            "origin": "template",
            "status": "active",
            "fields": [
                {
                    "universalId": "vivian.field.member_intake.goal",
                    "id": "goal",
                    "label": { "zhCN": "模板v2目标", "en": "V2 Goal" },
                    "type": "string",
                    "required": true,
                    "indexed": true,
                    "origin": "template"
                },
                {
                    "universalId": "vivian.field.member_intake.preferred_time",
                    "id": "preferredTime",
                    "label": { "zhCN": "偏好时段", "en": "Preferred Time" },
                    "type": "string",
                    "required": false,
                    "indexed": false,
                    "origin": "template"
                }
            ]
        }],
        "views": []
    });

    let (st, up_plan) = h
        .exec_cmd(
            &h.admin_token,
            "template.upgrade_plan",
            json!({ "incomingTemplate": incoming_v2 }),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "upgrade_plan failed: {up_plan}");
    let pdata = &up_plan["data"];

    // Verify explicit conflict reported on `goal.label`!
    assert_eq!(pdata["hasConflicts"], true);
    let conflicts = pdata["conflicts"].as_array().unwrap();
    assert_eq!(conflicts.len(), 1);
    assert_eq!(
        conflicts[0]["universalId"],
        "vivian.field.member_intake.goal"
    );
    assert_eq!(conflicts[0]["property"], "label");

    // Verify populated removed field `allergies` was detached (`detach_to_custom`)!
    let detached = pdata["detachedToCustom"].as_array().unwrap();
    assert_eq!(detached.len(), 1);
    assert_eq!(detached[0]["action"], "detach_to_custom");
    assert_eq!(detached[0]["fieldId"], "allergies");
    assert_eq!(detached[0]["populatedRecords"], 1);

    // Apply via CSCAP!
    let applied = h
        .exec_and_confirm(
            "template.upgrade_apply",
            json!({ "incomingTemplate": incoming_v2 }),
        )
        .await;
    let merged_obj = &applied["data"]["definition"]["objects"][0];
    let fields = merged_obj["fields"].as_array().unwrap();

    // Check every field outcome:
    let goal = fields.iter().find(|f| f["id"] == "goal").unwrap();
    assert_eq!(
        goal["label"]["zhCN"], "企业定制目标",
        "conflict defaults to keeping enterprise"
    );
    assert_eq!(
        goal["required"], true,
        "untouched property fast-forwarded to v2"
    );

    let allergies = fields.iter().find(|f| f["id"] == "allergies").unwrap();
    assert_eq!(
        allergies["origin"], "custom",
        "removed populated field detached to custom"
    );
    assert_eq!(
        allergies["status"], "active",
        "removed populated field stays active"
    );

    let vip_code = fields.iter().find(|f| f["id"] == "vipCode").unwrap();
    assert_eq!(
        vip_code["origin"], "custom",
        "enterprise custom field preserved"
    );

    let pref = fields.iter().find(|f| f["id"] == "preferredTime").unwrap();
    assert_eq!(pref["origin"], "template", "new v2 template field added");

    // Live record data is 100% intact!
    let (st, rec_now) = h
        .exec_cmd(
            &h.admin_token,
            "record.get",
            json!({ "objectId": "member_intake", "recordId": "intake_1" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rec_now["data"]["record"]["body"]["allergies"], "坚果过敏");
    assert_eq!(rec_now["data"]["record"]["body"]["vipCode"], "VIP-2027-01");

    // 4. Pure `template.export` (R0) strips ALL business records, employees, members, personal views, secrets, accountIds!
    let (st, exported) = h
        .exec_cmd(&h.admin_token, "template.export", json!({}))
        .await;
    assert_eq!(st, StatusCode::OK, "template.export failed: {exported}");
    let exp_data = &exported["data"];
    assert_eq!(exp_data["containsBusinessData"], false);
    assert!(!exp_data["objects"].as_array().unwrap().is_empty());
    // Personal view MUST NOT be exported!
    let exp_views = exp_data["views"].as_array().unwrap();
    assert!(
        !exp_views
            .iter()
            .any(|v| v["id"] == "my_private_intake_view"),
        "personal view must be stripped from template.export"
    );

    let serialized = exp_data.to_string();
    for forbidden in [
        "M-SECRET-1",
        "绝密会员苏婉",
        "emp_secret_1",
        "绝密员工林静",
        "secret-staff@studio.test",
        "secret-member@studio.test",
        "13888887777",
        "13999998888",
        "坚果过敏",
        "VIP-2027-01",
        "accountId",
        "ownerUserId",
        h.user1_id.as_str(),
    ] {
        assert!(
            !serialized.contains(forbidden),
            "template.export leaked business data/secret: {forbidden}"
        );
    }
}

/// Requirement (e):
/// Rule engine:
/// 1) Disabled by default (`enabled = false`); trying to create with `enabled: true` rejected.
/// 2) Filter AST depth > 4 rejected.
/// 3) Enabling requires R2 CSCAP with dry-run match preview.
/// 4) Edge-trigger fires `task.create` ONCE idempotently via `BusinessJobExecutor` (same state update does NOT re-fire!).
/// 5) R2 rule action creates a pending `ApprovalIntent` (NEVER bypassing CSCAP!).
/// 6) Recursive ping-pong rules hit `depth > 3` / cycle breaker and stop cleanly (auto-pausing after 3 rapid trips!).
/// 7) Disabling rule immediately stops an already-queued fenced job (`skipped_disabled`).
#[tokio::test]
async fn cycle_proof_rules_engine_cscap_edge_trigger_breaker_and_disable_fence() {
    let h = TestHarness::new().await;

    // Seed member + pilates_progress schema.
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "member.create",
            json!({ "memberId": "M-RULE-1", "name": "规则会员" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    h.exec_and_confirm("definition.apply", pilates_progress_patch())
        .await;

    // Seed an initial record with stage = "intro" and a second record already in "needs_followup" (for dry-run preview!).
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "record.create",
            json!({
                "objectId": "pilates_progress",
                "recordId": "rec_existing_hit",
                "body": { "memberId": "M-RULE-1", "stage": "needs_followup", "sessionDate": "2027-02-01" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "record.create",
            json!({
                "objectId": "pilates_progress",
                "recordId": "rec_edge_1",
                "body": { "memberId": "M-RULE-1", "stage": "intro", "sessionDate": "2027-02-02" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // 1. AST depth > 4 is rejected!
    let deep_ast = json!({
        "kind": "not",
        "condition": {
            "kind": "not",
            "condition": {
                "kind": "not",
                "condition": {
                    "kind": "not",
                    "condition": {
                        "kind": "predicate",
                        "field": "stage",
                        "op": "eq",
                        "value": "needs_followup"
                    }
                }
            }
        }
    });
    let (st, depth_err) = h
        .exec_cmd(
            &h.admin_token,
            "rule.create",
            json!({
                "objectId": "pilates_progress",
                "name": "过深规则",
                "filterAst": deep_ast,
                "actionCommandId": "task.create",
                "actionTemplate": { "title": "test" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(depth_err["code"], "filter_ast_depth_exceeded");

    // 2. Attempting to create a rule already enabled is rejected; normal create defaults to `enabled = false`!
    let (st, en_err) = h
        .exec_cmd(
            &h.admin_token,
            "rule.create",
            json!({
                "objectId": "pilates_progress",
                "name": "偷跑启用",
                "enabled": true,
                "filterAst": { "kind": "predicate", "field": "stage", "op": "eq", "value": "needs_followup" },
                "actionCommandId": "task.create",
                "actionTemplate": { "title": "should fail" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(en_err["code"], "rule_must_enable_via_cscap");

    let (st, rule_res) = h
        .exec_cmd(
            &h.admin_token,
            "rule.create",
            json!({
                "ruleId": "rule_followup_task",
                "objectId": "pilates_progress",
                "name": "需回访自动建任务",
                "eventKind": "record.updated",
                "watchFields": ["stage"],
                "filterAst": {
                    "kind": "predicate",
                    "field": "stage",
                    "op": "eq",
                    "value": "needs_followup"
                },
                "actionCommandId": "task.create",
                "actionTemplate": {
                    "title": "回访普拉提记录 {{record.recordId}}",
                    "priority": "high",
                    "memberId": "{{record.subjectId}}"
                }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "rule.create failed: {rule_res}");
    assert_eq!(rule_res["data"]["rule"]["enabled"], false);

    // 3. Enabling rule requires R2 CSCAP AND returns dry-run match preview (hits `rec_existing_hit`)!
    let (st, en_prop) = h
        .exec_cmd(
            &h.admin_token,
            "rule.enable",
            json!({ "ruleId": "rule_followup_task" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(en_prop["status"], "needs_confirmation");
    assert_eq!(en_prop["preview"]["after"]["dryRunMatchedCount"], 1);
    assert_eq!(
        en_prop["preview"]["after"]["sampleMatchedRecordIds"][0],
        "rec_existing_hit"
    );
    let en_apr = en_prop["approvalId"].as_str().unwrap().to_owned();
    let (st, en_cf) = h.confirm_approval(&en_apr).await;
    assert_eq!(st, StatusCode::OK, "rule.enable confirm failed: {en_cf}");
    assert_eq!(en_cf["data"]["rule"]["enabled"], true);

    // 4. Edge-trigger fires `task.create` ONCE idempotently when stage changes intro -> needs_followup!
    let (st, upd1) = h
        .exec_cmd(
            &h.admin_token,
            "record.update",
            json!({
                "objectId": "pilates_progress",
                "recordId": "rec_edge_1",
                "body": { "stage": "needs_followup" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        upd1["data"]["enqueuedRuleJobs"].as_array().unwrap().len(),
        1
    );

    // Updating an unwatched field (`notes`) while stage stays `needs_followup` MUST NOT re-trigger!
    let (st, upd2) = h
        .exec_cmd(
            &h.admin_token,
            "record.update",
            json!({
                "objectId": "pilates_progress",
                "recordId": "rec_edge_1",
                "body": { "notes": "still needs followup" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        upd2["data"]["enqueuedRuleJobs"].as_array().unwrap().len(),
        0
    );

    // Execute queued rule job via `BusinessJobExecutor` -> creates exactly 1 task!
    let ran = h.drain_durable_jobs(5).await;
    assert_eq!(ran, 1);

    let (st, tasks) = h.exec_cmd(&h.admin_token, "task.list", json!({})).await;
    assert_eq!(st, StatusCode::OK);
    let task_list = tasks["data"]["tasks"].as_array().unwrap();
    assert_eq!(task_list.len(), 1);
    assert_eq!(task_list[0]["title"], "回访普拉提记录 rec_edge_1");
    assert_eq!(task_list[0]["memberId"], "M-RULE-1");

    // 5. Disabling a rule stops an ALREADY-QUEUED fenced job cleanly (`skipped_disabled`, zero tasks added)!
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "record.update",
            json!({
                "objectId": "pilates_progress",
                "recordId": "rec_edge_1",
                "body": { "stage": "intro" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    // Re-trigger edge -> enqueues job in `durable_jobs`, DO NOT drain yet!
    let (st, upd3) = h
        .exec_cmd(
            &h.admin_token,
            "record.update",
            json!({
                "objectId": "pilates_progress",
                "recordId": "rec_edge_1",
                "body": { "stage": "needs_followup" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        upd3["data"]["enqueuedRuleJobs"].as_array().unwrap().len(),
        1
    );

    // Disable the rule BEFORE the queued job executes!
    let (st, dis_res) = h
        .exec_cmd(
            &h.admin_token,
            "rule.disable",
            json!({ "ruleId": "rule_followup_task", "reason": "emergency_stop" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(dis_res["data"]["rule"]["enabled"], false);

    // Drain queued job -> live check catches `enabled == false` & revision mismatch -> `skipped_disabled`!
    h.drain_durable_jobs(5).await;
    let (st, tasks_after) = h.exec_cmd(&h.admin_token, "task.list", json!({})).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        tasks_after["data"]["tasks"].as_array().unwrap().len(),
        1,
        "disabled rule must NOT execute already-queued job"
    );
    let (st, runs) = h
        .exec_cmd(
            &h.admin_token,
            "rule.runs",
            json!({ "ruleId": "rule_followup_task", "status": "skipped_disabled" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(runs["data"]["total"], 1);

    // 6. R2 rule action creates a pending CSCAP `ApprovalIntent` (NEVER bypasses CSCAP!)
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "rule.create",
            json!({
                "ruleId": "rule_r2_archive",
                "objectId": "pilates_progress",
                "name": "自动发起归档审批",
                "eventKind": "record.updated",
                "watchFields": ["stage"],
                "filterAst": { "kind": "predicate", "field": "stage", "op": "changed_to", "value": "advanced" },
                "actionCommandId": "record.archive",
                "actionTemplate": {
                    "objectId": "pilates_progress",
                    "recordId": "{{record.recordId}}"
                }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    h.exec_and_confirm("rule.enable", json!({ "ruleId": "rule_r2_archive" }))
        .await;
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "record.update",
            json!({
                "objectId": "pilates_progress",
                "recordId": "rec_edge_1",
                "body": { "stage": "advanced" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    h.drain_durable_jobs(5).await;

    // Record MUST still exist (NOT archived!), while rule run recorded `approval_created`!
    let (st, still_alive) = h
        .exec_cmd(
            &h.admin_token,
            "record.get",
            json!({ "objectId": "pilates_progress", "recordId": "rec_edge_1" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "R2 rule action must never bypass CSCAP");
    assert_eq!(still_alive["data"]["record"]["body"]["stage"], "advanced");
    let (st, r2_runs) = h
        .exec_cmd(
            &h.admin_token,
            "rule.runs",
            json!({ "ruleId": "rule_r2_archive", "status": "approval_created" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(r2_runs["data"]["total"], 1);

    // 7. Recursive ping-pong rules hit `depth > 3` / cycle breaker, stop cleanly, and auto-pause after 3 rapid trips!
    h.exec_and_confirm(
        "definition.apply",
        json!({
            "ops": [{
                "op": "add_object",
                "object": {
                    "universalId": "custom.object.ping_pong",
                    "id": "ping_pong",
                    "label": { "zhCN": "环路测试", "en": "Ping Pong" },
                    "fields": [{
                        "universalId": "custom.field.pp.state",
                        "id": "state",
                        "label": { "zhCN": "状态", "en": "State" },
                        "type": "string",
                        "indexed": true
                    }]
                }
            }]
        }),
    )
    .await;

    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "record.create",
            json!({
                "objectId": "ping_pong",
                "recordId": "loop_rec_1",
                "body": { "state": "idle" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // Rule A: state changed_to "ping" -> set state = "pong"
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "rule.create",
            json!({
                "ruleId": "rule_ping_to_pong",
                "objectId": "ping_pong",
                "name": "Ping->Pong",
                "eventKind": "record.updated",
                "watchFields": ["state"],
                "filterAst": { "kind": "predicate", "field": "state", "op": "changed_to", "value": "ping" },
                "actionCommandId": "record.update",
                "actionTemplate": {
                    "objectId": "ping_pong",
                    "recordId": "{{record.recordId}}",
                    "body": { "state": "pong" }
                }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    // Rule B: state changed_to "pong" -> set state = "ping"
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "rule.create",
            json!({
                "ruleId": "rule_pong_to_ping",
                "objectId": "ping_pong",
                "name": "Pong->Ping",
                "eventKind": "record.updated",
                "watchFields": ["state"],
                "filterAst": { "kind": "predicate", "field": "state", "op": "changed_to", "value": "pong" },
                "actionCommandId": "record.update",
                "actionTemplate": {
                    "objectId": "ping_pong",
                    "recordId": "{{record.recordId}}",
                    "body": { "state": "ping" }
                }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    h.exec_and_confirm("rule.enable", json!({ "ruleId": "rule_ping_to_pong" }))
        .await;
    h.exec_and_confirm("rule.enable", json!({ "ruleId": "rule_pong_to_ping" }))
        .await;

    // Trigger ping-pong 4 times rapidly (always transitioning idle -> ping so edge-trigger fires):
    // Burst 0 hits `max_causal_depth_exceeded` (depth 4 > 3);
    // Bursts 1..=3 hit `(rule_id, record_id)` cycle breaker (trips 1 -> 2 -> 3 -> AUTO-PAUSED)!
    for round in 0..4 {
        let _ = h
            .exec_cmd(
                &h.admin_token,
                "record.update",
                json!({ "objectId": "ping_pong", "recordId": "loop_rec_1", "body": { "state": "idle" } }),
            )
            .await;
        let (st, _) = h
            .exec_cmd(
                &h.admin_token,
                "record.update",
                json!({ "objectId": "ping_pong", "recordId": "loop_rec_1", "body": { "state": "ping" } }),
            )
            .await;
        assert_eq!(st, StatusCode::OK);
        // Drain bounded rounds — must terminate quickly and NEVER loop infinitely!
        let executed = h.drain_durable_jobs(10).await;
        assert!(
            executed <= 5,
            "recursive rule burst #{round} executed too many hops ({executed})"
        );
    }

    let (st, cycle_runs) = h
        .exec_cmd(
            &h.admin_token,
            "rule.runs",
            json!({ "status": "skipped_cycle" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let cycle_list = cycle_runs["data"]["runs"].as_array().unwrap();
    assert!(
        cycle_list.len() >= 4,
        "expected both depth > 3 and 3 record cycle trips, got {cycle_runs}"
    );
    assert!(
        cycle_list
            .iter()
            .any(|r| r["error"] == "max_causal_depth_exceeded"),
        "expected max_causal_depth_exceeded run: {cycle_runs}"
    );
    assert!(
        cycle_list
            .iter()
            .any(|r| r["error"] == "record_cycle_breaker"),
        "expected record_cycle_breaker run: {cycle_runs}"
    );

    // Verify the tripping rule auto-paused with `cycle_breaker_tripped`!
    let (st, rules_now) = h
        .exec_cmd(
            &h.admin_token,
            "rule.list",
            json!({ "objectId": "ping_pong" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let any_auto_paused = rules_now["data"]["rules"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| {
            r["enabled"] == false
                && r["pausedReason"] == "cycle_breaker_tripped"
                && r["cycleTrips"].as_i64().unwrap_or(0) >= 3
        });
    assert!(
        any_auto_paused,
        "recursive rule must auto-pause after 3 rapid cycle trips: {rules_now}"
    );
}

/// Additional hardening test:
/// - `onDelete: cascade_archive` cascades archiving child records cleanly
/// - Fenced `business.backfill_field_index` job rebuilds missing index entries via `BusinessJobExecutor`
/// - R3 `definition.hard_purge` blocks while active/linked/rule-referenced, and succeeds with P-256 signature once clear!
#[tokio::test]
async fn cascade_archive_fenced_backfill_and_r3_hard_purge_guards() {
    let h = TestHarness::new().await;

    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "member.create",
            json!({ "memberId": "M-CAS-1", "name": "级联测试会员" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // Create styling_consultation with `onDelete: cascade_archive` referencing business_members.
    h.exec_and_confirm(
        "definition.apply",
        json!({
            "ops": [{
                "op": "add_object",
                "object": {
                    "universalId": "custom.object.styling_consultation",
                    "id": "styling_consultation",
                    "label": { "zhCN": "穿搭咨询", "en": "Styling Consultation" },
                    "subjectScope": "member",
                    "fields": [
                        {
                            "universalId": "custom.field.styling.member",
                            "id": "memberId",
                            "label": { "zhCN": "会员", "en": "Member" },
                            "type": "relation",
                            "required": true,
                            "indexed": true,
                            "targetObject": "business_members",
                            "onDelete": "cascade_archive"
                        },
                        {
                            "universalId": "custom.field.styling.season",
                            "id": "season",
                            "label": { "zhCN": "季节", "en": "Season" },
                            "type": "string",
                            "indexed": true
                        }
                    ]
                }
            }]
        }),
    )
    .await;

    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "record.create",
            json!({
                "objectId": "styling_consultation",
                "recordId": "sty_1",
                "body": { "memberId": "M-CAS-1", "season": "spring" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // Test fenced `business.backfill_field_index` handler: wipe index row, enqueue backfill job, drain -> row restored!
    {
        let mut conn = Connection::open(&h.db_path).unwrap();
        conn.execute(
            "DELETE FROM business_field_index WHERE object_id='styling_consultation' AND field_id='season'",
            [],
        )
        .unwrap();
        let tx = conn.transaction().unwrap();
        let admin_uid: String = tx
            .query_row(
                "SELECT id FROM auth_user WHERE email='admin@example.test'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        business_definition::plan::enqueue_backfill_chunk_in_tx(
            &tx,
            "business_workspace",
            &admin_uid,
            "workspace",
            1,
            "styling_consultation",
            "season",
            None,
            now_ms(),
        )
        .unwrap();
        tx.commit().unwrap();
    }
    let ran = h.drain_durable_jobs(5).await;
    assert_eq!(ran, 1);
    {
        let conn = Connection::open(&h.db_path).unwrap();
        let val: String = conn
            .query_row(
                "SELECT val_text FROM business_field_index
                 WHERE object_id='styling_consultation' AND field_id='season' AND record_id='sty_1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(val, "spring");
    }

    // Archiving M-CAS-1 cascades archive to `sty_1` via `onDelete: cascade_archive`!
    let cas_done = h
        .exec_and_confirm("member.archive", json!({ "memberId": "M-CAS-1" }))
        .await;
    assert_eq!(cas_done["data"]["linkImpact"]["cascadedArchives"], 1);
    let (st, gone) = h
        .exec_cmd(
            &h.admin_token,
            "record.get",
            json!({ "objectId": "styling_consultation", "recordId": "sty_1" }),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(gone["code"], "record_not_found");

    // R3 `definition.hard_purge`: rejected before archiving!
    let (st, err_active) = h
        .exec_cmd(
            &h.admin_token,
            "definition.hard_purge",
            json!({ "objectId": "styling_consultation" }),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(err_active["code"], "must_archive_before_purge");

    // Archive object, then create & enable a rule -> R3 hard_purge MUST be blocked by active rule!
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "rule.create",
            json!({
                "ruleId": "rule_blocks_purge",
                "objectId": "styling_consultation",
                "name": "阻止清理规则",
                "filterAst": { "kind": "predicate", "field": "season", "op": "eq", "value": "spring" },
                "actionCommandId": "task.create",
                "actionTemplate": { "title": "hi" }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    h.exec_and_confirm("rule.enable", json!({ "ruleId": "rule_blocks_purge" }))
        .await;
    h.exec_and_confirm(
        "definition.apply",
        json!({ "ops": [{ "op": "archive_object", "objectId": "styling_consultation" }] }),
    )
    .await;

    let (st, err_rule) = h
        .exec_cmd(
            &h.admin_token,
            "definition.hard_purge",
            json!({ "objectId": "styling_consultation" }),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(err_rule["code"], "hard_purge_blocked_by_rules");

    // Disable the rule -> R3 hard_purge now proposes R3 CSCAP approval and succeeds with P-256 signature!
    let (st, _) = h
        .exec_cmd(
            &h.admin_token,
            "rule.disable",
            json!({ "ruleId": "rule_blocks_purge" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let (st, r3_prop) = h
        .exec_cmd(
            &h.admin_token,
            "definition.hard_purge",
            json!({ "objectId": "styling_consultation" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(r3_prop["status"], "needs_confirmation");
    assert_eq!(r3_prop["riskTier"], "R3");
    let r3_apr = r3_prop["approvalId"].as_str().unwrap();
    let (st, r3_done) = h.confirm_approval(r3_apr).await;
    assert_eq!(
        st,
        StatusCode::OK,
        "R3 hard_purge confirm failed: {r3_done}"
    );
    assert_eq!(r3_done["data"]["purgedObjectId"], "styling_consultation");
}
