use std::{
    io::Cursor,
    net::{Ipv4Addr, SocketAddr},
};

use arrow_array::{Array, BooleanArray, Date32Array, Float64Array, Int64Array, StringArray};
use arrow_ipc::reader::StreamReader;
use axum::{
    body::{Body, to_bytes},
    extract::ConnectInfo,
    http::{
        Request, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE},
    },
};
use flate2::read::GzDecoder;
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tower::ServiceExt;

use crate::{
    migrations::{self, InitOptions},
    server,
};

fn peer() -> ConnectInfo<SocketAddr> {
    ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 54323)))
}

async fn send_raw(
    app: &axum::Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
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
    let headers = resp.headers().clone();
    let bytes = to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap()
        .to_vec();
    (status, headers, bytes)
}

async fn send_json(
    app: &axum::Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let (status, _, bytes) = send_raw(app, method, path, token, body).await;
    let val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, val)
}

async fn login(app: &axum::Router, email: &str, password: &str) -> (String, String) {
    let (status, body) = send_json(
        app,
        "POST",
        "/api/login",
        None,
        Some(json!({ "email": email, "password": password })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login failed for {email}: {body}");
    (
        body["token"].as_str().unwrap().to_owned(),
        body["user"]["id"].as_str().unwrap().to_owned(),
    )
}

struct AnalyticsFixture {
    _dir: tempfile::TempDir,
    db_path: std::path::PathBuf,
    app: axum::Router,
    admin_token: String,
    staff_token: String,
    member_token: String,
}

async fn setup_fixture() -> AnalyticsFixture {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("analytics.sqlite");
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
    let (admin_token, _admin_id) = login(&app, "admin@example.test", "123qwe").await;
    let (staff_token, staff_id) = login(&app, "user1@example.test", "123qwe").await;
    let (member_token, _member_id) = login(&app, "user2@example.test", "123qwe").await;

    // Seed active employee for `user1` and sample business members/services/appointments/tasks.
    {
        let conn = Connection::open(&db_path).unwrap();
        let base_ts = 1_700_000_000_000_i64;
        conn.execute(
            "INSERT INTO business_employees(employee_id, account_id, name, role, phone, email, status, created_at, updated_at)
             VALUES ('emp_1', ?1, '安然教练', 'coach', '13800138000', 'coach@vivian.test', 'active', ?2, ?2)",
            rusqlite::params![staff_id, base_ts],
        )
        .unwrap();
        for i in 1..=12_i64 {
            let tier = if i % 2 == 0 { "vip" } else { "standard" };
            let status = if i <= 10 { "active" } else { "expired" };
            conn.execute(
                "INSERT INTO business_members(member_id, name, phone, email, tier, status, owner_employee_id, expires_on, notes, revision, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'emp_1', '2027-06-15', 'ok', ?7, ?8, ?8)",
                rusqlite::params![
                    format!("mem_{i:04}"),
                    format!("会员{i}"),
                    format!("1391234{:04}", i),
                    format!("m{i}@example.test"),
                    tier,
                    status,
                    i,
                    base_ts + i,
                ],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO business_services(service_id, name, name_en, module_key, unit_minutes, default_capacity, price_cents, status, origin, created_at, updated_at)
             VALUES ('svc_pilates', '普拉提核心私教', 'Pilates Private', 'pilates', 60, 1, 48000, 'active', 'template', ?1, ?1)",
            [base_ts],
        )
        .unwrap();
    }

    AnalyticsFixture {
        _dir: dir,
        db_path,
        app,
        admin_token,
        staff_token,
        member_token,
    }
}

#[tokio::test]
async fn dataset_prepare_and_stream_exports_valid_gzip_arrow_ipc_with_exact_types_and_keyset_pagination()
 {
    let fx = setup_fixture().await;

    // 1. Describe lists all 5 core business tables and NEVER leaks auth_/approval_/chat_ tables.
    let (st, desc) = send_json(
        &fx.app,
        "GET",
        "/api/analytics/datasets/describe",
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "describe failed: {desc}");
    let table_names: Vec<&str> = desc["tables"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["table"].as_str().unwrap())
        .collect();
    for required in [
        "business_members",
        "business_employees",
        "business_services",
        "business_appointments",
        "business_tasks",
    ] {
        assert!(table_names.contains(&required), "missing {required}");
    }
    for forbidden in [
        "auth_session",
        "auth_user",
        "approval_intents",
        "chat_messages",
    ] {
        assert!(!table_names.contains(&forbidden), "leaked {forbidden}");
    }

    // 2. Prepare filtered dataset on `business_members` (`status = 'active'`).
    let (st, manifest) = send_json(
        &fx.app,
        "POST",
        "/api/analytics/datasets/prepare",
        Some(&fx.admin_token),
        Some(json!({
            "table": "business_members",
            "columns": ["member_id", "name", "phone", "tier", "expires_on", "revision"],
            "filters": [{ "column": "status", "op": "eq", "value": "active" }],
            "limit": 50000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "prepare failed: {manifest}");
    assert_eq!(manifest["rowCount"], 10);
    assert_eq!(manifest["truncated"], false);
    assert_eq!(manifest["format"], "arrow-ipc-gzip");
    let dataset_id = manifest["datasetId"].as_str().unwrap().to_owned();
    let expected_digest = manifest["digest"].as_str().unwrap().to_owned();
    let stream_url = manifest["streamUrl"].as_str().unwrap().to_owned();

    // 3. Stream gzipped Arrow IPC bytes and verify headers, SHA-256 digest, and StreamReader roundtrip!
    let (st, headers, gz_bytes) =
        send_raw(&fx.app, "GET", &stream_url, Some(&fx.admin_token), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(headers[CONTENT_TYPE], "application/vnd.apache.arrow.stream");
    assert_eq!(headers[CONTENT_ENCODING], "gzip");
    assert_eq!(headers[CACHE_CONTROL], "private, no-store");
    assert_eq!(headers["x-dataset-digest"], expected_digest.as_str());
    assert_eq!(hex::encode(Sha256::digest(&gz_bytes)), expected_digest);

    // Decompress & decode Arrow IPC stream!
    let decoder = GzDecoder::new(Cursor::new(&gz_bytes));
    let reader = StreamReader::try_new(decoder, None).expect("valid Arrow IPC stream");
    let schema = reader.schema();
    assert_eq!(schema.fields().len(), 6);
    assert_eq!(schema.field(0).name(), "member_id");
    assert_eq!(*schema.field(0).data_type(), arrow_schema::DataType::Utf8);
    assert_eq!(schema.field(4).name(), "expires_on");
    assert_eq!(*schema.field(4).data_type(), arrow_schema::DataType::Date32);
    assert_eq!(schema.field(5).name(), "revision");
    assert_eq!(*schema.field(5).data_type(), arrow_schema::DataType::Int64);

    let mut total_rows = 0usize;
    let mut member_ids = Vec::new();
    for batch_res in reader {
        let batch = batch_res.expect("valid RecordBatch");
        total_rows += batch.num_rows();
        let ids = batch
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let phones = batch
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let dates = batch
            .column(4)
            .as_any()
            .downcast_ref::<Date32Array>()
            .unwrap();
        let revs = batch
            .column(5)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        for i in 0..batch.num_rows() {
            member_ids.push(ids.value(i).to_owned());
            assert!(
                phones.value(i).starts_with("1391234"),
                "admin sees unmasked phone"
            );
            // 2027-06-15 is 20984 days after 1970-01-01
            assert_eq!(dates.value(i), 20984);
            assert!(revs.value(i) >= 1);
        }
    }
    assert_eq!(total_rows, 10);
    assert_eq!(member_ids[0], "mem_0001");
    assert_eq!(member_ids[9], "mem_0010");

    // 4. Verify staff export applies PII masking (`phone` masked to `***XXXX`) & truncation flag!
    let (st, staff_manifest) = send_json(
        &fx.app,
        "POST",
        "/api/analytics/datasets/prepare",
        Some(&fx.staff_token),
        Some(json!({
            "table": "business_members",
            "columns": ["member_id", "phone", "email"],
            "limit": 5
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "staff prepare failed: {staff_manifest}");
    assert_eq!(staff_manifest["rowCount"], 5);
    assert_eq!(staff_manifest["truncated"], true);

    let (st, _, staff_gz) = send_raw(
        &fx.app,
        "GET",
        staff_manifest["streamUrl"].as_str().unwrap(),
        Some(&fx.staff_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let staff_reader = StreamReader::try_new(GzDecoder::new(Cursor::new(&staff_gz)), None).unwrap();
    let mut staff_rows = 0usize;
    for b in staff_reader {
        let batch = b.unwrap();
        staff_rows += batch.num_rows();
        let phones = batch
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let emails = batch
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        for i in 0..batch.num_rows() {
            assert!(
                phones.value(i).starts_with("***"),
                "expected masked phone: {}",
                phones.value(i)
            );
            assert!(
                emails.value(i).contains("***@"),
                "expected masked email: {}",
                emails.value(i)
            );
        }
    }
    assert_eq!(staff_rows, 5);
    let _ = dataset_id;
}

#[tokio::test]
async fn rejects_unauthorized_tables_non_admin_members_cross_user_streams_and_expired_datasets() {
    let fx = setup_fixture().await;

    // 1. Sensitive system tables strictly rejected EVEN FOR ADMIN!
    for forbidden_table in [
        "auth_session",
        "approval_intents",
        "auth_user",
        "chat_messages",
        "files_attachments",
    ] {
        let (st, body) = send_json(
            &fx.app,
            "POST",
            "/api/analytics/datasets/prepare",
            Some(&fx.admin_token),
            Some(json!({ "table": forbidden_table })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "table {forbidden_table} must be rejected with 403, got {st}: {body}"
        );
    }

    // 2. Non-admin / ordinary member cannot describe or prepare datasets (403)!
    let (st, _) = send_json(
        &fx.app,
        "GET",
        "/api/analytics/datasets/describe",
        Some(&fx.member_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &fx.app,
        "POST",
        "/api/analytics/datasets/prepare",
        Some(&fx.member_token),
        Some(json!({ "table": "business_members" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 3. Cross-user stream request gets 403!
    let (st, admin_ds) = send_json(
        &fx.app,
        "POST",
        "/api/analytics/datasets/prepare",
        Some(&fx.admin_token),
        Some(json!({ "table": "business_services" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ds_id = admin_ds["datasetId"].as_str().unwrap().to_owned();
    let stream_url = format!("/api/analytics/datasets/{ds_id}/stream");

    let (st, _, _) = send_raw(&fx.app, "GET", &stream_url, Some(&fx.staff_token), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _, _) = send_raw(&fx.app, "GET", &stream_url, Some(&fx.member_token), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 4. Expired dataset returns 410 Gone!
    {
        let conn = Connection::open(&fx.db_path).unwrap();
        conn.execute(
            "UPDATE analytics_datasets SET expires_at = 1 WHERE dataset_id = ?1",
            [&ds_id],
        )
        .unwrap();
    }
    let (st, _, _) = send_raw(&fx.app, "GET", &stream_url, Some(&fx.admin_token), None).await;
    assert_eq!(st, StatusCode::GONE);
}

#[tokio::test]
async fn multi_chunk_5k_keyset_export_streams_over_5000_rows_accurately() {
    let fx = setup_fixture().await;

    // Insert 5,250 tasks in a single transaction to exercise 2 full 5k-keyset chunks (5000 + 250)!
    {
        let mut conn = Connection::open(&fx.db_path).unwrap();
        let tx = conn.transaction().unwrap();
        let mut stmt = tx
            .prepare(
                "INSERT INTO business_tasks(task_id, title, status, priority, created_by, created_at, updated_at)
                 VALUES (?1, ?2, 'open', 'normal', 'admin', 1700000000000, 1700000000000)",
            )
            .unwrap();
        for i in 0..5_250_usize {
            stmt.execute(rusqlite::params![
                format!("tsk_{i:06}"),
                format!("跟进任务 {i}")
            ])
            .unwrap();
        }
        drop(stmt);
        tx.commit().unwrap();
    }

    let (st, manifest) = send_json(
        &fx.app,
        "POST",
        "/api/analytics/datasets/prepare",
        Some(&fx.admin_token),
        Some(json!({
            "table": "business_tasks",
            "columns": ["task_id", "title", "status"],
            "limit": 50000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "5k export failed: {manifest}");
    assert_eq!(manifest["rowCount"], 5250);
    assert_eq!(manifest["truncated"], false);

    let (st, _, gz_bytes) = send_raw(
        &fx.app,
        "GET",
        manifest["streamUrl"].as_str().unwrap(),
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let reader = StreamReader::try_new(GzDecoder::new(Cursor::new(&gz_bytes)), None).unwrap();
    let mut batches = 0usize;
    let mut rows = 0usize;
    for b in reader {
        let batch = b.unwrap();
        batches += 1;
        rows += batch.num_rows();
    }
    assert_eq!(batches, 2, "expected 2 Arrow RecordBatches (5000 + 250)");
    assert_eq!(rows, 5250);
}

#[tokio::test]
async fn artifact_crud_and_live_stale_detection_on_business_mutation() {
    let fx = setup_fixture().await;

    // 1. Prepare a dataset to get a clean `asOfMs` watermark.
    let (st, ds) = send_json(
        &fx.app,
        "POST",
        "/api/analytics/datasets/prepare",
        Some(&fx.admin_token),
        Some(json!({ "table": "business_members" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let as_of_ms = ds["asOfMs"].as_i64().unwrap();
    let ds_id = ds["datasetId"].as_str().unwrap().to_owned();

    // 2. Create a ChartReportSpec artifact pinned to `asOfMs` -> initially `stale == false`!
    let (st, created) = send_json(
        &fx.app,
        "POST",
        "/api/analytics/artifacts",
        Some(&fx.admin_token),
        Some(json!({
            "title": "会员等级分布报表",
            "scopeKind": "enterprise",
            "spec": {
                "kind": "bar",
                "x": "tier",
                "y": "member_count",
                "timezone": "Asia/Shanghai"
            },
            "datasetRefs": [{ "datasetId": ds_id, "table": "business_members" }],
            "sql": "SELECT tier, count(*) AS member_count FROM business_members GROUP BY tier",
            "params": {},
            "resultDigest": "sha256_demo_result",
            "asOfMs": as_of_ms
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "create artifact failed: {created}");
    let artifact_id = created["artifactId"].as_str().unwrap().to_owned();
    assert_eq!(created["revision"], 1);
    assert_eq!(created["stale"], false);

    // List & Get both show `stale == false`.
    let (st, fetched) = send_json(
        &fx.app,
        "GET",
        &format!("/api/analytics/artifacts/{artifact_id}"),
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(fetched["stale"], false);
    assert_eq!(fetched["title"], "会员等级分布报表");

    // Staff can read enterprise-scoped artifact, but CANNOT delete admin's artifact!
    let (st, staff_view) = send_json(
        &fx.app,
        "GET",
        &format!("/api/analytics/artifacts/{artifact_id}"),
        Some(&fx.staff_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(staff_view["artifactId"], artifact_id);

    let (st, _) = send_json(
        &fx.app,
        "DELETE",
        &format!("/api/analytics/artifacts/{artifact_id}"),
        Some(&fx.staff_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 3. Mutate underlying business data with a newer timestamp -> `stale` flips to `true`!
    let newer_ts = as_of_ms + 5_000;
    {
        let conn = Connection::open(&fx.db_path).unwrap();
        conn.execute(
            "UPDATE business_members SET tier = 'vip', updated_at = ?1 WHERE member_id = 'mem_0001'",
            [newer_ts],
        )
        .unwrap();
    }

    let (st, stale_check) = send_json(
        &fx.app,
        "GET",
        &format!("/api/analytics/artifacts/{artifact_id}"),
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        stale_check["stale"], true,
        "expected stale=true after mutation: {stale_check}"
    );
    assert_eq!(stale_check["latestMutationMs"], newer_ts);

    // 4. Refreshing artifact (upsert with new `asOfMs`) bumps revision -> `stale` returns to `false`!
    let (st, refreshed) = send_json(
        &fx.app,
        "POST",
        "/api/analytics/artifacts",
        Some(&fx.admin_token),
        Some(json!({
            "artifactId": artifact_id,
            "title": "会员等级分布报表（已刷新）",
            "scopeKind": "enterprise",
            "spec": { "kind": "bar", "x": "tier", "y": "member_count" },
            "datasetRefs": [{ "datasetId": ds_id, "table": "business_members" }],
            "sql": "SELECT tier, count(*) AS member_count FROM business_members GROUP BY tier",
            "asOfMs": newer_ts
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(refreshed["revision"], 2);
    assert_eq!(refreshed["stale"], false);

    // 5. Delete artifact -> subsequent GET returns 404.
    let (st, del) = send_json(
        &fx.app,
        "DELETE",
        &format!("/api/analytics/artifacts/{artifact_id}"),
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(del["ok"], true);

    let (st, _) = send_json(
        &fx.app,
        "GET",
        &format!("/api/analytics/artifacts/{artifact_id}"),
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn dynamic_object_export_preserves_float64_boolean_date32_and_revoked_grant_blocks_stream() {
    let fx = setup_fixture().await;

    // Seed a dynamic object definition (`trial_leads`) with Integer, Decimal, Boolean, Date, String fields
    // and two records in `app_records`.
    {
        let conn = Connection::open(&fx.db_path).unwrap();
        let def_json = json!({
            "title": "Vivian Club",
            "spaceId": "business_workspace",
            "objects": [{
                "universalId": "obj_trial_leads",
                "id": "trial_leads",
                "label": { "zhCN": "体验线索", "en": "Trial Leads" },
                "storage": "dataspace_collection",
                "subjectScope": "none",
                "origin": "custom",
                "status": "active",
                "fields": [
                    { "universalId": "f_score", "id": "score", "label": { "zhCN": "评分" }, "type": "decimal" },
                    { "universalId": "f_conv", "id": "converted", "label": { "zhCN": "已转化" }, "type": "boolean" },
                    { "universalId": "f_date", "id": "visit_date", "label": { "zhCN": "到店日" }, "type": "date" },
                    { "universalId": "f_cnt", "id": "visits", "label": { "zhCN": "到店次数" }, "type": "integer" }
                ]
            }],
            "views": []
        })
        .to_string();
        conn.execute(
            "INSERT OR REPLACE INTO business_definitions(definition_id, name, current_revision, definition_json, updated_by, updated_at)
             VALUES ('workspace', 'Vivian Club', 1, ?1, 'admin', 1700000000000)",
            [def_json],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO app_records(space_id, collection, record_id, subject_id, revision, body_json, updated_by, updated_at)
             VALUES
               ('business_workspace', 'trial_leads', 'lead_1', NULL, 1, '{\"score\":92.5,\"converted\":true,\"visit_date\":\"2027-01-01\",\"visits\":3}', 'admin', 1700000000001),
               ('business_workspace', 'trial_leads', 'lead_2', NULL, 1, '{\"score\":61.0,\"converted\":false,\"visit_date\":\"2027-01-02\",\"visits\":1}', 'admin', 1700000000002)",
            [],
        )
        .unwrap();
    }

    // Describe includes `trial_leads` with kind = "dynamic".
    let (st, desc) = send_json(
        &fx.app,
        "GET",
        "/api/analytics/datasets/describe",
        Some(&fx.staff_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        desc["tables"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["table"] == "trial_leads" && t["kind"] == "dynamic")
    );

    // Prepare dataset on `trial_leads` as staff.
    let (st, manifest) = send_json(
        &fx.app,
        "POST",
        "/api/analytics/datasets/prepare",
        Some(&fx.staff_token),
        Some(json!({
            "table": "trial_leads",
            "columns": ["record_id", "score", "converted", "visit_date", "visits"],
            "filters": [{ "column": "converted", "op": "eq", "value": true }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "dynamic prepare failed: {manifest}");
    assert_eq!(manifest["rowCount"], 1);
    let stream_url = manifest["streamUrl"].as_str().unwrap().to_owned();

    // Stream & verify Arrow types: Float64, Boolean, Date32, Int64!
    let (st, _, gz_bytes) =
        send_raw(&fx.app, "GET", &stream_url, Some(&fx.staff_token), None).await;
    assert_eq!(st, StatusCode::OK);
    let reader = StreamReader::try_new(GzDecoder::new(Cursor::new(&gz_bytes)), None).unwrap();
    let batches: Vec<_> = reader.map(|r| r.unwrap()).collect();
    assert_eq!(batches.len(), 1);
    let batch = &batches[0];
    assert_eq!(batch.num_rows(), 1);
    let scores = batch
        .column(1)
        .as_any()
        .downcast_ref::<Float64Array>()
        .unwrap();
    let convs = batch
        .column(2)
        .as_any()
        .downcast_ref::<BooleanArray>()
        .unwrap();
    let dates = batch
        .column(3)
        .as_any()
        .downcast_ref::<Date32Array>()
        .unwrap();
    let visits = batch
        .column(4)
        .as_any()
        .downcast_ref::<Int64Array>()
        .unwrap();
    assert!((scores.value(0) - 92.5).abs() < 1e-6);
    assert!(convs.value(0));
    assert_eq!(dates.value(0), 20819); // 2027-01-01 days since 1970-01-01
    assert_eq!(visits.value(0), 3);

    // Revoke staff's active employee status -> live stream re-verification MUST reject with 403!
    {
        let conn = Connection::open(&fx.db_path).unwrap();
        conn.execute(
            "UPDATE business_employees SET status = 'inactive', revision = revision + 1 WHERE employee_id = 'emp_1'",
            [],
        )
        .unwrap();
    }
    let (st, _, _) = send_raw(&fx.app, "GET", &stream_url, Some(&fx.staff_token), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}
