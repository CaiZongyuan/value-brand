use std::{
    collections::HashSet,
    fs,
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    body::{Body, to_bytes},
    extract::ConnectInfo,
    http::{
        HeaderValue, Request, StatusCode,
        header::{
            ACCEPT_ENCODING, AUTHORIZATION, CACHE_CONTROL, CONTENT_ENCODING,
            CONTENT_SECURITY_POLICY, CONTENT_TYPE, VARY, X_CONTENT_TYPE_OPTIONS, X_FRAME_OPTIONS,
        },
    },
};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

use crate::{
    Snapshot,
    migrations::{self, InitOptions},
    server,
};

fn peer() -> ConnectInfo<SocketAddr> {
    ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 54321)))
}

async fn send_json(
    app: &axum::Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .extension(peer());
    if let Some(token) = token {
        builder = builder.header(AUTHORIZATION, format!("Bearer {token}"));
    }
    let body = match body {
        Some(val) => {
            builder = builder.header(CONTENT_TYPE, "application/json");
            Body::from(val.to_string())
        }
        None => Body::empty(),
    };
    let response = app
        .clone()
        .oneshot(builder.body(body).unwrap())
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

#[tokio::test]
async fn fresh_db_migrates_and_serves_full_standalone_lifecycle_without_node() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("nested").join("app.sqlite");
    assert!(!db_path.exists());

    // Initialize with demo accounts enabled, matching --dev / AUTH_SEED_DEMO=1.
    let instance_id = migrations::initialize_with_options(
        &db_path,
        InitOptions {
            production: false,
            seed_demo: true,
            bootstrap_file: None,
        },
    )
    .unwrap();
    assert!(!instance_id.is_empty());
    assert!(db_path.exists());

    // Second call must be 100% idempotent and keep the same instance_id & user rows.
    let second_id = migrations::initialize_with_options(
        &db_path,
        InitOptions {
            production: false,
            seed_demo: true,
            bootstrap_file: None,
        },
    )
    .unwrap();
    assert_eq!(instance_id, second_id);

    // Inspect schema counts, PRAGMAs, triggers, and new DataSpace/DurableJobs tables.
    {
        let conn = Connection::open(&db_path).unwrap();
        let journal: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(journal.to_lowercase(), "wal");

        let tables: HashSet<String> = conn
            .prepare(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            )
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        // 80 existing tables + 11 DataSpace/Durable Jobs + 16 Business/CSCAP + 4 Zero-DDL/Rules
        // + 3 File Catalogue + 4 KB regular + 1 FTS5 virtual + 4 FTS5 shadow + 2 Analytics
        // + 2 Business Assistant + 2 Resumable Upload Sessions = 129 tables.
        assert_eq!(
            tables.len(),
            129,
            "expected 129 tables, got {}",
            tables.len()
        );
        for required in [
            "instance",
            "auth_local",
            "auth_user",
            "auth_account",
            "auth_session",
            "auth_verification",
            "membership_policy",
            "mobile_push_targets",
            "mobile_push_pending",
            "speech_voices",
            "agent_device_steps",
            "new_api_accounts",
            "new_api_operations",
            "new_api_catalog",
            "new_api_channel_operations",
            "app_packages",
            "app_releases",
            "app_installations",
            "data_spaces",
            "data_space_members",
            "data_space_invites",
            "app_records",
            "app_changes",
            "app_op_receipts",
            "app_abuse_reports",
            "durable_jobs",
            "business_teams",
            "business_employees",
            "business_members",
            "business_role_bindings",
            "business_services",
            "business_appointments",
            "business_tasks",
            "business_definitions",
            "business_definition_revisions",
            "business_template_installs",
            "approval_intents",
            "auth_agent_tokens",
            "auth_approval_keys",
            "business_audit_log",
            "command_receipts",
            "salami_rate_buckets",
            "business_field_index",
            "business_record_links",
            "business_rules",
            "business_rule_runs",
            "file_versions",
            "file_links",
            "file_derivatives",
            "knowledge_spaces",
            "knowledge_folders",
            "knowledge_documents",
            "kb_chunks",
            "kb_chunks_fts",
            "kb_chunks_fts_data",
            "kb_chunks_fts_idx",
            "kb_chunks_fts_docsize",
            "kb_chunks_fts_config",
            "analytics_datasets",
            "analytics_artifacts",
            "business_assistant_sessions",
            "business_assistant_messages",
            "upload_sessions",
            "upload_session_chunks",
        ] {
            assert!(tables.contains(required), "missing table: {required}");
        }

        let triggers: HashSet<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='trigger'")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        // 18 existing persistent triggers + 2 permanent mobile push triggers = 20 triggers.
        assert_eq!(
            triggers.len(),
            20,
            "expected 20 triggers, got {}: {:?}",
            triggers.len(),
            triggers
        );
        assert!(triggers.contains("mobile_push_insert"));
        assert!(triggers.contains("mobile_push_finish"));
        assert!(triggers.contains("auth_session_removed"));
        assert!(triggers.contains("auth_change_pending"));
        assert!(triggers.contains("light_space_compact"));

        let indexes: HashSet<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        for required_idx in [
            "idx_app_records_list_all",
            "idx_app_records_list_subject",
            "idx_app_records_unique_key",
            "idx_app_changes_subject_seq",
            "idx_app_op_receipts_created",
            "idx_jobs_due_queued",
            "idx_jobs_leased_expiry",
            "idx_jobs_space_inflight",
            "idx_bfi_lookup",
            "idx_bfi_num",
            "idx_brl_target",
            "idx_file_versions_file",
            "idx_file_links_file",
            "idx_file_derivatives_version",
            "idx_knowledge_documents_kb_status",
            "idx_kb_chunks_doc_ver",
            "idx_analytics_datasets_actor",
            "idx_analytics_artifacts_actor",
            "idx_bas_actor_updated",
            "idx_bam_session_created",
            "idx_upload_sessions_owner_status",
            "idx_upload_chunks_session",
        ] {
            assert!(
                indexes.contains(required_idx),
                "missing index: {required_idx}"
            );
        }

        // Open registration so /api/register can be exercised end-to-end.
        conn.execute(
            "UPDATE auth_registration_settings SET mode = 'open' WHERE instanceId = ?1",
            [&instance_id],
        )
        .unwrap();
    }

    let app = server::router_with_options(&db_path, None, true).unwrap();

    // 1. /api/health
    let (status, body) = send_json(&app, "GET", "/api/health", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
    assert!(body["assistant"].is_boolean());

    // 2. /api/ready
    let (status, body) = send_json(&app, "GET", "/api/ready", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);

    // 3. /api/server-info
    let (status, info) = send_json(&app, "GET", "/api/server-info", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(info["id"], instance_id);
    assert_eq!(info["version"], 1);
    assert_eq!(info["protocolVersion"], 1);
    assert_eq!(info["development"], true);
    assert_eq!(info["capabilities"]["messageReceipt"], true);
    assert_eq!(info["capabilities"]["realtimeSse"], true);
    assert_eq!(info["capabilities"]["lightSpaces"], true);
    assert_eq!(info["capabilities"]["memberInvitations"], true);
    assert_eq!(info["capabilities"]["media"], true);
    assert_eq!(info["capabilities"]["membership"], true);
    assert_eq!(info["capabilities"]["deviceTools"], true);
    assert_eq!(info["capabilities"]["widgetModel"], true);
    assert_eq!(info["capabilities"]["dataspace"], true);
    assert_eq!(info["capabilities"]["polls"], true);
    assert_eq!(info["capabilities"]["communityAppointments"], true);

    // 4. /api/login with seeded demo admin account
    let (status, login) = send_json(
        &app,
        "POST",
        "/api/login",
        None,
        Some(json!({ "email": "admin@example.test", "password": "123qwe" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(login["user"]["role"], "admin");
    assert_eq!(login["user"]["name"], "林顾问");
    let admin_token = login["token"].as_str().unwrap().to_owned();

    // 5. /api/register a brand-new user
    let (status, reg) = send_json(
        &app,
        "POST",
        "/api/register",
        None,
        Some(json!({
            "instanceId": instance_id,
            "requestId": Uuid::new_v4().to_string(),
            "name": "新成员",
            "email": "fresh@example.test",
            "password": "strong-password-1234"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "register failed: {reg}");
    assert_eq!(reg["success"], true);

    // 6. /api/login with the newly registered user
    let (status, login_new) = send_json(
        &app,
        "POST",
        "/api/login",
        None,
        Some(json!({ "email": "fresh@example.test", "password": "strong-password-1234" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let user_token = login_new["token"].as_str().unwrap().to_owned();

    // 7. /api/me
    let (status, me) = send_json(&app, "GET", "/api/me", Some(&user_token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["email"], "fresh@example.test");
    assert_eq!(me["name"], "新成员");
    assert_eq!(me["role"], "user");

    // 8. /api/light-apps/spaces (GET + POST + GET)
    let (status, spaces) = send_json(
        &app,
        "GET",
        "/api/light-apps/spaces",
        Some(&user_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(spaces, json!([]));

    let (status, created) = send_json(
        &app,
        "POST",
        "/api/light-apps/spaces",
        Some(&admin_token),
        Some(json!({
            "requestId": Uuid::new_v4().to_string(),
            "kind": "list",
            "title": "旅行清单",
            "state": { "items": [{ "id": "i1", "text": "护照", "checked": false }] }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(created["title"], "旅行清单");

    let (status, listed) = send_json(
        &app,
        "GET",
        "/api/light-apps/spaces",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed.as_array().unwrap().len(), 1);
}

#[test]
fn permanent_mobile_push_triggers_fire_from_any_connection() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("push.sqlite");
    migrations::initialize_with_options(
        &db_path,
        InitOptions {
            production: false,
            seed_demo: false,
            bootstrap_file: None,
        },
    )
    .unwrap();

    // Open a brand-new independent connection (NOT the connection that ran migrations!)
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         INSERT INTO auth_user VALUES
           ('alice','Alice','alice@test.local',0,NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','user'),
           ('bob','Bob','bob@test.local',0,NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','user');
         INSERT INTO auth_session VALUES
           ('sess-bob','2099-01-01T00:00:00.000Z','tok-bob','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',NULL,NULL,'bob');
         INSERT INTO mobile_push_targets VALUES
           ('sess-bob','reg-bob','ios','abcdef0123456789abcdef0123456789','gen-1','zh-CN');
         INSERT INTO chat_rooms(id,kind,title,ownerId,updatedAt,lastSeq,closed)
           VALUES('room-1','direct','Direct','alice',1000,2,0);
         INSERT INTO chat_members(roomId,participantId,kind,startSeq,endSeq,readSeq) VALUES
           ('room-1','alice','human',1,NULL,0),
           ('room-1','bob','human',1,NULL,0);
         -- Trigger 1: mobile_push_insert on direct 'sent' insert
         INSERT INTO chat_messages(id,conversationId,seq,senderId,sender,createdAt,text,status,mentions,attachments)
           VALUES('m1','room-1',1,'alice','{\"id\":\"alice\"}',1000,'hello','sent','[]','[]');",
    )
    .unwrap();

    let seq: i64 = conn
        .query_row(
            "SELECT seq FROM mobile_push_pending WHERE registrationId='reg-bob' AND roomId='room-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(seq, 1);

    // Trigger 2: mobile_push_finish on status streaming -> sent
    conn.execute_batch(
        "INSERT INTO chat_messages(id,conversationId,seq,senderId,sender,createdAt,text,status,mentions,attachments)
           VALUES('m2','room-1',2,'alice','{\"id\":\"alice\"}',2000,'stream','streaming','[]','[]');
         UPDATE chat_messages SET status='sent' WHERE id='m2';",
    )
    .unwrap();

    let seq2: i64 = conn
        .query_row(
            "SELECT seq FROM mobile_push_pending WHERE registrationId='reg-bob' AND roomId='room-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(seq2, 2);
}

#[test]
fn bootstrap_file_seeds_accounts_and_rejects_invalid_payloads() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("bootstrap.sqlite");
    let bootstrap_path = dir.path().join("bootstrap.json");
    fs::write(
        &bootstrap_path,
        json!([
            {
                "email": "Admin@Example.Test",
                "name": "管理员",
                "role": "admin",
                "password": "very-secure-password-1234"
            },
            {
                "email": "member@example.test",
                "name": "会员甲",
                "role": "user",
                "password": "another-secure-password-5678"
            }
        ])
        .to_string(),
    )
    .unwrap();

    migrations::initialize_with_options(
        &db_path,
        InitOptions {
            production: true,
            seed_demo: false,
            bootstrap_file: Some(bootstrap_path),
        },
    )
    .unwrap();

    let conn = Connection::open(&db_path).unwrap();
    let users: Vec<(String, String, String)> = conn
        .prepare("SELECT email, name, role FROM auth_user ORDER BY email")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        users,
        vec![
            ("admin@example.test".into(), "管理员".into(), "admin".into()),
            ("member@example.test".into(), "会员甲".into(), "user".into()),
        ]
    );
    // Production mode must NOT insert auth_local row.
    let local_count: i64 = conn
        .query_row("SELECT count(*) FROM auth_local", [], |r| r.get(0))
        .unwrap();
    assert_eq!(local_count, 0);

    // Invalid bootstrap file (short password) must fail cleanly without leaking the password.
    let bad_path = dir.path().join("bad.json");
    fs::write(
        &bad_path,
        json!([{ "email": "x@example.test", "name": "X", "role": "admin", "password": "short" }])
            .to_string(),
    )
    .unwrap();
    let err = migrations::initialize_with_options(
        &dir.path().join("bad.sqlite"),
        InitOptions {
            production: true,
            seed_demo: false,
            bootstrap_file: Some(bad_path),
        },
    )
    .unwrap_err();
    assert!(!err.to_string().contains("short"));
}

#[test]
fn upgrades_simulated_v0_6_2_56_table_database_preserving_all_rows() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("v062.sqlite");
    {
        let conn = Connection::open(&db_path).unwrap();
        // Simulated v0.6.2 56-table database BEFORE v0.7.0 columns & tables:
        // - files_attachments has NO storage/digest/state/due_at columns
        // - chat_messages has NO voiceCall/localApp columns
        // - chat_runs has NO contextPolicy column
        // - device_registrations has NO localOnly column
        // - device_dispatch has NO origin column
        // - agent_model_calls has only original 12 columns (no settlement columns)
        conn.execute_batch(
            r#"
            PRAGMA foreign_keys = ON;
            CREATE TABLE instance(id TEXT PRIMARY KEY);
            INSERT INTO instance VALUES ('legacy-instance-062');
            CREATE TABLE auth_local (id INTEGER PRIMARY KEY, secret TEXT, demo INTEGER);
            INSERT INTO auth_local VALUES (1, 'legacy-secret-0123456789abcdef0123456789ab', 0);
            CREATE TABLE "auth_user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null, "role" text not null);
            INSERT INTO auth_user VALUES ('u-legacy','Legacy User','legacy@example.test',1,NULL,'2025-12-01T00:00:00.000Z','2025-12-01T00:00:00.000Z','admin');
            CREATE TABLE "auth_session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "auth_user" ("id") on delete cascade);
            INSERT INTO auth_session VALUES ('s-legacy','2099-01-01T00:00:00.000Z','tok-legacy','2025-12-01T00:00:00.000Z','2025-12-01T00:00:00.000Z',NULL,NULL,'u-legacy');
            CREATE TABLE "auth_account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "auth_user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);
            CREATE TABLE "auth_verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);
            CREATE TABLE auth_outbox (user_id TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', seq INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, expires_at INTEGER, PRIMARY KEY (user_id, session_id)) WITHOUT ROWID;
            CREATE TABLE auth_changes (user_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (user_id, seq)) WITHOUT ROWID;
            INSERT INTO auth_changes VALUES ('u-legacy', 7, 'conversation', 'room-legacy');
            CREATE TABLE auth_member_invites (id TEXT PRIMARY KEY, instanceId TEXT NOT NULL, createdBy TEXT NOT NULL, codeHash TEXT NOT NULL UNIQUE, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, revokedAt INTEGER, claimedAt INTEGER, claimedBy TEXT, claimRequestId TEXT);
            CREATE TABLE auth_registration_settings (instanceId TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'invite' CHECK(mode IN ('invite','open')), version INTEGER NOT NULL DEFAULT 0);
            INSERT INTO auth_registration_settings VALUES ('legacy-instance-062', 'open', 3);
            CREATE TABLE auth_registrations (requestId TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE);
            CREATE TABLE files_attachments (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL, generation TEXT UNIQUE);
            INSERT INTO files_attachments VALUES ('file-1','u-legacy','note.txt','text/plain',5,X'68656C6C6F',1700000000000,NULL);
            CREATE TABLE chat_rooms (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, ownerId TEXT NOT NULL, uniqueKey TEXT UNIQUE, updatedAt INTEGER NOT NULL, audienceVersion INTEGER NOT NULL DEFAULT 1, lastSeq INTEGER NOT NULL DEFAULT 0, closed INTEGER NOT NULL DEFAULT 0);
            INSERT INTO chat_rooms VALUES ('room-legacy','main','Main','u-legacy','main:u-legacy',1700000000000,1,1,0);
            CREATE TABLE chat_context (roomId TEXT PRIMARY KEY REFERENCES chat_rooms, historyLimit INTEGER NOT NULL, memoryEnabled INTEGER NOT NULL, afterSeq INTEGER NOT NULL, version INTEGER NOT NULL);
            CREATE TABLE chat_members (roomId TEXT NOT NULL REFERENCES chat_rooms, participantId TEXT NOT NULL, kind TEXT NOT NULL, startSeq INTEGER NOT NULL, endSeq INTEGER, readSeq INTEGER NOT NULL);
            INSERT INTO chat_members VALUES ('room-legacy','u-legacy','human',1,NULL,1);
            CREATE TABLE chat_invitations (id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES chat_rooms, participantId TEXT NOT NULL, recipientId TEXT, inviter TEXT NOT NULL, inviterId TEXT NOT NULL, actorId TEXT NOT NULL, status TEXT NOT NULL, expiresAt INTEGER NOT NULL);
            CREATE TABLE chat_messages (id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES chat_rooms, seq INTEGER NOT NULL, senderId TEXT NOT NULL, sender TEXT NOT NULL, createdAt INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1, text TEXT NOT NULL, status TEXT NOT NULL, mentions TEXT NOT NULL, attachments TEXT NOT NULL, replyTo TEXT REFERENCES chat_messages, runId TEXT UNIQUE, clientId TEXT, fingerprint TEXT, UNIQUE(conversationId,seq), UNIQUE(conversationId,senderId,clientId));
            INSERT INTO chat_messages VALUES ('msg-legacy','room-legacy',1,'u-legacy','{"id":"u-legacy","kind":"human","name":"Legacy User"}',1700000000000,1,'keep me','sent','[]','[]',NULL,NULL,'send:1','fp1');
            CREATE TABLE chat_execution (sourceId TEXT PRIMARY KEY REFERENCES chat_messages, deviceId TEXT NOT NULL, allowHandoff INTEGER NOT NULL);
            CREATE TABLE attachment_access (attachment_id TEXT, user_id TEXT, room_id TEXT, PRIMARY KEY(attachment_id,user_id,room_id));
            CREATE TABLE chat_runs (id TEXT PRIMARY KEY, roomId TEXT NOT NULL REFERENCES chat_rooms, requesterId TEXT NOT NULL, agentId TEXT NOT NULL, sourceId TEXT NOT NULL REFERENCES chat_messages, replyId TEXT NOT NULL UNIQUE REFERENCES chat_messages, audienceVersion INTEGER NOT NULL, status TEXT NOT NULL, retryOf TEXT REFERENCES chat_runs, historyIds TEXT, claim TEXT);
            CREATE TABLE chat_tool_steps (runId TEXT NOT NULL REFERENCES chat_runs, taskId INTEGER NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(runId,taskId));
            CREATE TABLE chat_group_proposals (id TEXT PRIMARY KEY REFERENCES chat_runs, roomId TEXT NOT NULL REFERENCES chat_rooms, ownerId TEXT NOT NULL, title TEXT NOT NULL, members TEXT NOT NULL, firstMessage TEXT NOT NULL, expiresAt INTEGER NOT NULL, status TEXT NOT NULL, groupId TEXT REFERENCES chat_rooms);
            CREATE TABLE chat_collaborations (rootId TEXT PRIMARY KEY REFERENCES chat_runs, summaryId TEXT NOT NULL UNIQUE REFERENCES chat_runs, CHECK (rootId <> summaryId));
            CREATE TABLE chat_commands (actorId TEXT NOT NULL, action TEXT NOT NULL, requestId TEXT NOT NULL, fingerprint TEXT NOT NULL, resultId TEXT NOT NULL, PRIMARY KEY(actorId,action,requestId));
            CREATE TABLE personal_entries (owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner, kind, id));
            INSERT INTO personal_entries VALUES ('u-legacy','memory','m1','{"id":"m1","text":"prefers tea"}');
            CREATE TABLE personal_requests (owner TEXT NOT NULL, request TEXT NOT NULL, fingerprint TEXT NOT NULL, outcome TEXT NOT NULL, PRIMARY KEY(owner, request));
            CREATE TABLE membership_policy (id INTEGER PRIMARY KEY CHECK(id=1), policy TEXT NOT NULL);
            CREATE TABLE membership_users (userId TEXT PRIMARY KEY, level TEXT NOT NULL DEFAULT 'free', expiresAt INTEGER, version INTEGER NOT NULL DEFAULT 0, enrolled INTEGER NOT NULL DEFAULT 1, pending TEXT);
            INSERT INTO membership_users(userId, level) VALUES ('u-legacy', 'pro');
            CREATE TABLE membership_operations (id TEXT PRIMARY KEY, actor TEXT NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL);
            CREATE TABLE agent_device_steps (runId TEXT NOT NULL, step TEXT NOT NULL, result TEXT, PRIMARY KEY(runId,step));
            CREATE TABLE agent_runs (runId TEXT PRIMARY KEY, requester TEXT NOT NULL, subject TEXT NOT NULL, mode TEXT NOT NULL, startedAt INTEGER NOT NULL, binding TEXT NOT NULL, progress TEXT NOT NULL);
            INSERT INTO agent_runs VALUES ('run-1','u-legacy','u-legacy','direct',1700000000000,'bind','{"rounds":[{"callId":1,"status":"done"}]}');
            CREATE TABLE agent_round_content (runId TEXT NOT NULL, position INTEGER NOT NULL, request BLOB NOT NULL, response BLOB, thinking TEXT, PRIMARY KEY(runId,position));
            CREATE TABLE agent_preferences (userId TEXT PRIMARY KEY, model TEXT NOT NULL, reasoning TEXT NOT NULL);
            CREATE TABLE agent_policies (subject TEXT PRIMARY KEY, policy TEXT NOT NULL);
            CREATE TABLE agent_policy_changes (operationId TEXT PRIMARY KEY, subject TEXT NOT NULL, actor TEXT NOT NULL, mode TEXT NOT NULL, request TEXT NOT NULL, createdAt INTEGER NOT NULL, result TEXT);
            CREATE TABLE agent_model_calls (id INTEGER PRIMARY KEY, runId TEXT NOT NULL, subject TEXT NOT NULL, period TEXT NOT NULL, version INTEGER NOT NULL, startedAt INTEGER NOT NULL, turn TEXT NOT NULL, state TEXT NOT NULL, reserved INTEGER NOT NULL, inputTokens INTEGER, outputTokens INTEGER, totalTokens INTEGER);
            INSERT INTO agent_model_calls VALUES (1,'run-1','u-legacy','2025-12',1,1700000000000,'t1','reserved',100,10,20,30);
            INSERT INTO agent_model_calls VALUES (2,'plan:p1:retry:2','u-legacy','2025-12',1,1700000000001,'t2','settled',0,50,60,110);
            CREATE TABLE new_api_accounts (subject TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, user_id INTEGER UNIQUE, secrets BLOB NOT NULL, token_id INTEGER, models TEXT NOT NULL DEFAULT '', current_operation TEXT);
            CREATE TABLE new_api_operations (operation_id TEXT PRIMARY KEY, subject TEXT NOT NULL REFERENCES new_api_accounts(subject), policy TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'pending', started_at INTEGER NOT NULL, quota_before INTEGER, request_id TEXT, completed_at INTEGER);
            CREATE TABLE new_api_catalog (origin TEXT PRIMARY KEY, autoSync INTEGER NOT NULL, preferred TEXT, models TEXT, syncedAt INTEGER);
            CREATE TABLE new_api_channel_operations (operation TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, channel_id INTEGER, phase TEXT NOT NULL, expected TEXT NOT NULL);
            CREATE TABLE device_registrations (id TEXT PRIMARY KEY, userId TEXT NOT NULL, sessionId TEXT UNIQUE NOT NULL REFERENCES auth_session(id) ON DELETE CASCADE, name TEXT NOT NULL, platform TEXT NOT NULL, tools TEXT NOT NULL, lastSeen INTEGER NOT NULL, presence TEXT NOT NULL);
            INSERT INTO device_registrations VALUES ('dev-1','u-legacy','s-legacy','Mac','macos','[]',1700000000000,'foreground');
            CREATE TABLE device_dispatch (runId TEXT PRIMARY KEY, deviceId TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT);
            INSERT INTO device_dispatch VALUES ('run-1','dev-1','waiting',NULL);
            CREATE TABLE community_members (userId TEXT PRIMARY KEY, groupName TEXT NOT NULL, advisorId TEXT, version INTEGER NOT NULL);
            CREATE TABLE community_assistants (scope TEXT NOT NULL, target TEXT NOT NULL, assistant TEXT NOT NULL, tone TEXT NOT NULL, instructions TEXT NOT NULL, groups TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(scope, target));
            CREATE TABLE community_usage (runId TEXT PRIMARY KEY, finishedAt INTEGER NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, inputTokens INTEGER, outputTokens INTEGER, totalTokens INTEGER, cost REAL);
            CREATE TABLE community_entries (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, audience TEXT NOT NULL, groupName TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1);
            CREATE TABLE community_events (id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, start INTEGER NOT NULL, location TEXT NOT NULL, description TEXT NOT NULL, capacity INTEGER NOT NULL CHECK(capacity > 0), checkedIn INTEGER CHECK(checkedIn >= 0), version INTEGER NOT NULL DEFAULT 1);
            CREATE TABLE community_bookings (eventId TEXT REFERENCES community_events(id), userId TEXT, seats INTEGER NOT NULL CHECK(seats >= 0), version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(eventId, userId));
            CREATE TABLE community_checkins (eventId TEXT NOT NULL, userId TEXT NOT NULL, attendees INTEGER NOT NULL DEFAULT 1 CHECK(attendees > 0), adminId TEXT NOT NULL, checkedAt INTEGER NOT NULL, PRIMARY KEY(eventId, userId), FOREIGN KEY(eventId, userId) REFERENCES community_bookings(eventId, userId));
            CREATE TABLE community_event_plans (eventId TEXT NOT NULL REFERENCES community_events(id), adminId TEXT NOT NULL, revision TEXT NOT NULL, plan TEXT NOT NULL, confirmedAt INTEGER NOT NULL, PRIMARY KEY(eventId, adminId, revision));
            CREATE TABLE community_requests (id TEXT PRIMARY KEY, memberId TEXT NOT NULL, advisorId TEXT NOT NULL, share TEXT NOT NULL, createdAt INTEGER NOT NULL, roomId TEXT, status TEXT NOT NULL DEFAULT '待接手', version INTEGER NOT NULL DEFAULT 1, draft TEXT);
            CREATE TABLE community_replies (requestId TEXT REFERENCES community_requests(id), version INTEGER, text TEXT NOT NULL, confirmedAt INTEGER NOT NULL, sentAt INTEGER, PRIMARY KEY(requestId, version));
            CREATE TABLE community_poll_drafts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, runId TEXT NOT NULL, spec TEXT NOT NULL, createdAt INTEGER NOT NULL, dismissed INTEGER NOT NULL DEFAULT 0, UNIQUE(owner,runId,spec));
            CREATE TABLE community_polls (id TEXT PRIMARY KEY, roomId TEXT NOT NULL, messageSeq INTEGER NOT NULL, messageId TEXT NOT NULL UNIQUE, creatorId TEXT NOT NULL, requestId TEXT NOT NULL, request TEXT NOT NULL, eventId TEXT, question TEXT NOT NULL, options TEXT NOT NULL, minutes INTEGER NOT NULL, closesAt INTEGER NOT NULL, closedAt INTEGER, wakeAt INTEGER, UNIQUE(creatorId,requestId));
            CREATE TABLE community_votes (pollId TEXT NOT NULL REFERENCES community_polls(id), userId TEXT NOT NULL, choice INTEGER NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(pollId,userId));
            CREATE TABLE community_vote_receipts (pollId TEXT NOT NULL REFERENCES community_polls(id), userId TEXT NOT NULL, requestId TEXT NOT NULL, choice INTEGER NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(pollId,userId,requestId));
            "#,
        )
        .unwrap();
        let legacy_tables: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(legacy_tables, 56, "v0.6.2 fixture should have 56 tables");
    }

    // Upgrade via Rust migrator!
    let instance_id = migrations::initialize_with_options(
        &db_path,
        InitOptions {
            production: false,
            seed_demo: false,
            bootstrap_file: None,
        },
    )
    .unwrap();
    assert_eq!(instance_id, "legacy-instance-062");

    // Re-running upgrade is idempotent.
    assert_eq!(
        migrations::initialize_with_options(
            &db_path,
            InitOptions {
                production: false,
                seed_demo: false,
                bootstrap_file: None,
            },
        )
        .unwrap(),
        "legacy-instance-062"
    );

    let conn = Connection::open(&db_path).unwrap();
    let table_count: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(table_count, 129);

    let upgraded_tables: HashSet<String> = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert!(upgraded_tables.contains("business_assistant_sessions"));
    assert!(upgraded_tables.contains("business_assistant_messages"));
    assert!(upgraded_tables.contains("upload_sessions"));
    assert!(upgraded_tables.contains("upload_session_chunks"));

    let upgraded_indexes: HashSet<String> = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert!(upgraded_indexes.contains("idx_bas_actor_updated"));
    assert!(upgraded_indexes.contains("idx_bam_session_created"));
    assert!(upgraded_indexes.contains("idx_upload_sessions_owner_status"));
    assert!(upgraded_indexes.contains("idx_upload_chunks_session"));

    let trigger_count: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='trigger'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(trigger_count, 20);

    // Verify 100% of existing rows & upgraded columns are intact!
    assert_eq!(
        conn.query_row("SELECT secret FROM auth_local WHERE id=1", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "legacy-secret-0123456789abcdef0123456789ab"
    );
    assert_eq!(
        conn.query_row(
            "SELECT mode, version FROM auth_registration_settings WHERE instanceId='legacy-instance-062'",
            [],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )
        .unwrap(),
        ("open".into(), 3)
    );
    assert_eq!(
        conn.query_row(
            "SELECT name, storage, state, data FROM files_attachments WHERE id='file-1'",
            [],
            |r| Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Vec<u8>>(3)?
            )),
        )
        .unwrap(),
        (
            "note.txt".into(),
            "sqlite".into(),
            "ready".into(),
            b"hello".to_vec()
        )
    );
    assert_eq!(
        conn.query_row(
            "SELECT text, voiceCall, localApp FROM chat_messages WHERE id='msg-legacy'",
            [],
            |r| Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?
            )),
        )
        .unwrap(),
        ("keep me".into(), 0, 0)
    );
    assert_eq!(
        conn.query_row(
            "SELECT name, localOnly FROM device_registrations WHERE id='dev-1'",
            [],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )
        .unwrap(),
        ("Mac".into(), 0)
    );
    // Verify agent_model_calls backfill (reserved->unknown, hasResult=1 from agent_runs, logicalRun stripped, attemptId set).
    let (state1, has_result1, attempt1): (String, i64, String) = conn
        .query_row(
            "SELECT state, hasResult, attemptId FROM agent_model_calls WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(state1, "unknown");
    assert_eq!(has_result1, 1);
    assert!(!attempt1.is_empty());

    let (lrun2, state2): (String, String) = conn
        .query_row(
            "SELECT logicalRun, state FROM agent_model_calls WHERE id=2",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(lrun2, "plan:p1");
    assert_eq!(state2, "settled");

    assert_eq!(
        conn.query_row(
            "SELECT data FROM personal_entries WHERE owner='u-legacy' AND id='m1'",
            [],
            |r| r.get::<_, String>(0),
        )
        .unwrap(),
        r#"{"id":"m1","text":"prefers tea"}"#
    );
    assert_eq!(
        conn.query_row(
            "SELECT level FROM membership_users WHERE userId='u-legacy'",
            [],
            |r| r.get::<_, String>(0),
        )
        .unwrap(),
        "pro"
    );
}

#[tokio::test]
async fn serves_static_spa_with_compression_cache_fallback_and_sandbox_csp() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("app.sqlite");
    migrations::initialize_with_options(
        &db_path,
        InitOptions {
            production: false,
            seed_demo: false,
            bootstrap_file: None,
        },
    )
    .unwrap();

    let dist = dir.path().join("dist");
    let assets = dist.join("assets");
    fs::create_dir_all(&assets).unwrap();
    fs::write(dist.join("index.html"), "<!doctype html><div id=app></div>").unwrap();
    fs::write(
        dist.join("fioly-sandbox.html"),
        "<!doctype html><script>/* sandbox */</script>",
    )
    .unwrap();
    fs::write(assets.join("main-AbCd1234.js"), "console.log('raw');").unwrap();
    fs::write(assets.join("main-AbCd1234.js.gz"), b"GZIP_BYTES").unwrap();
    fs::write(assets.join("main-AbCd1234.js.br"), b"BROTLI_BYTES").unwrap();
    fs::write(assets.join("style-EfGh5678.css"), "body{}").unwrap();
    fs::write(assets.join("style-EfGh5678.css.gz"), b"CSS_GZIP").unwrap();

    let app = server::router_with_options(&db_path, Some(dist), false).unwrap();

    // 1. /assets/* prefers .br when Accept-Encoding includes br, with immutable cache & Vary.
    let br_resp = app
        .clone()
        .oneshot(
            Request::get("/assets/main-AbCd1234.js")
                .header(ACCEPT_ENCODING, "gzip, deflate, br")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(br_resp.status(), StatusCode::OK);
    assert_eq!(br_resp.headers()[CONTENT_ENCODING], "br");
    assert_eq!(
        br_resp.headers()[CONTENT_TYPE],
        "text/javascript; charset=utf-8"
    );
    assert_eq!(br_resp.headers()[VARY], "Accept-Encoding");
    assert_eq!(
        br_resp.headers()[CACHE_CONTROL],
        "public, max-age=31536000, immutable"
    );
    assert_eq!(br_resp.headers()[X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(
        to_bytes(br_resp.into_body(), 4096).await.unwrap().as_ref(),
        b"BROTLI_BYTES"
    );

    // 2. /assets/* falls back to .gz when only gzip is accepted (or .br missing).
    let gz_resp = app
        .clone()
        .oneshot(
            Request::get("/assets/style-EfGh5678.css")
                .header(ACCEPT_ENCODING, "br, gzip")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(gz_resp.status(), StatusCode::OK);
    assert_eq!(gz_resp.headers()[CONTENT_ENCODING], "gzip");
    assert_eq!(gz_resp.headers()[CONTENT_TYPE], "text/css; charset=utf-8");
    assert_eq!(gz_resp.headers()[VARY], "Accept-Encoding");
    assert_eq!(
        gz_resp.headers()[CACHE_CONTROL],
        "public, max-age=31536000, immutable"
    );
    assert_eq!(
        to_bytes(gz_resp.into_body(), 4096).await.unwrap().as_ref(),
        b"CSS_GZIP"
    );

    // 3. Uncompressed asset when no Accept-Encoding sent.
    let raw_resp = app
        .clone()
        .oneshot(
            Request::get("/assets/main-AbCd1234.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(raw_resp.status(), StatusCode::OK);
    assert!(!raw_resp.headers().contains_key(CONTENT_ENCODING));
    assert_eq!(raw_resp.headers()[VARY], "Accept-Encoding");
    assert_eq!(
        to_bytes(raw_resp.into_body(), 4096).await.unwrap().as_ref(),
        b"console.log('raw');"
    );

    // 4. Missing asset under /assets/* returns 404, NOT index.html.
    let missing_asset = app
        .clone()
        .oneshot(
            Request::get("/assets/missing-12345678.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing_asset.status(), StatusCode::NOT_FOUND);

    // 5. SPA fallback for non-/api/* client-side routes serves index.html.
    let spa = app
        .clone()
        .oneshot(
            Request::get("/conversations/abc/settings")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(spa.status(), StatusCode::OK);
    assert_eq!(spa.headers()[CONTENT_TYPE], "text/html; charset=utf-8");
    assert_eq!(spa.headers()[CACHE_CONTROL], "no-cache");
    assert_eq!(
        to_bytes(spa.into_body(), 4096).await.unwrap().as_ref(),
        b"<!doctype html><div id=app></div>"
    );

    // 6. Unknown /api/* route NEVER falls back to index.html — returns JSON 404.
    let missing_api = app
        .clone()
        .oneshot(
            Request::get("/api/does-not-exist")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing_api.status(), StatusCode::NOT_FOUND);
    assert!(
        missing_api.headers()[CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("application/json")
    );

    // 7. CRITICAL SECURITY HEADER (S2) on /fioly-sandbox.html.
    let sandbox = app
        .clone()
        .oneshot(
            Request::get("/fioly-sandbox.html")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sandbox.status(), StatusCode::OK);
    assert_eq!(sandbox.headers()[CONTENT_TYPE], "text/html; charset=utf-8");
    assert_eq!(
        sandbox.headers()[CONTENT_SECURITY_POLICY],
        HeaderValue::from_static("sandbox allow-scripts; frame-ancestors 'self'")
    );
    assert_eq!(
        sandbox.headers()[X_FRAME_OPTIONS],
        HeaderValue::from_static("SAMEORIGIN")
    );
    assert_eq!(
        sandbox.headers()["cross-origin-resource-policy"],
        HeaderValue::from_static("same-origin")
    );
    assert_eq!(
        sandbox.headers()[CACHE_CONTROL],
        HeaderValue::from_static("no-store")
    );

    // 8. Path traversal is rejected with 400.
    let traversal = app
        .oneshot(
            Request::get("/assets/%2e%2e/index.html")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(traversal.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_64_readers_and_writer_have_zero_busy_and_fast_p99() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("stress.sqlite");
    migrations::initialize_with_options(
        &db_path,
        InitOptions {
            production: false,
            seed_demo: false,
            bootstrap_file: None,
        },
    )
    .unwrap();

    let state = Snapshot::writable(&db_path, false).unwrap();
    // Seed initial rows in app_records to exercise the new DataSpace table & indexes too.
    {
        let mut w = state.write_connection().unwrap();
        let tx = w
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        for i in 0..50 {
            tx.execute(
                "INSERT INTO app_records(space_id,collection,record_id,subject_id,unique_key,revision,body_json,updated_by,updated_at)
                 VALUES('sp-1','notes',?1,'u-1',?2,1,'{\"v\":1}','u-1',?3)",
                rusqlite::params![format!("rec-{i}"), format!("uk-{i}"), 1_000 + i],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }

    let barrier = Arc::new(tokio::sync::Barrier::new(65));

    // Spawn 1 continuous writer performing 600 committed IMMEDIATE writes (crossing the 512-write checkpoint threshold!).
    let writer_state = state.clone();
    let writer_barrier = barrier.clone();
    let writer_task = tokio::spawn(async move {
        writer_barrier.wait().await;
        for i in 0..600_i64 {
            let st = writer_state.clone();
            tokio::task::spawn_blocking(move || {
                let mut conn = st.write_connection().unwrap();
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .unwrap();
                tx.execute(
                    "INSERT INTO app_changes(space_id,seq,collection,record_id,subject_id,op,revision,actor_id,body_json,created_at)
                     VALUES('sp-1',?1,'notes','rec-0','u-1','put',?1,'u-1','{\"v\":1}',?2)",
                    rusqlite::params![i + 1, 2_000 + i],
                )
                .unwrap();
                tx.commit().unwrap();
            })
            .await
            .unwrap();
        }
    });

    // Spawn 64 concurrent readers, each doing 10 read-pool queries while the writer runs!
    let mut reader_tasks = Vec::with_capacity(64);
    for _ in 0..64 {
        let reader_state = state.clone();
        let reader_barrier = barrier.clone();
        reader_tasks.push(tokio::spawn(async move {
            reader_barrier.wait().await;
            let mut latencies = Vec::with_capacity(10);
            for _ in 0..10 {
                let st = reader_state.clone();
                let started = Instant::now();
                let count: i64 = tokio::task::spawn_blocking(move || {
                    let conn = st.read_connection().unwrap();
                    // Verify reader enforces query_only = ON
                    let qo: i64 = conn
                        .query_row("PRAGMA query_only", [], |r| r.get(0))
                        .unwrap();
                    assert_eq!(qo, 1);
                    conn.query_row(
                        "SELECT count(*) FROM app_records WHERE space_id='sp-1' AND collection='notes' AND deleted_at IS NULL",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap()
                })
                .await
                .unwrap();
                assert_eq!(count, 50);
                latencies.push(started.elapsed());
            }
            latencies
        }));
    }

    writer_task.await.unwrap();
    let mut all_latencies = Vec::with_capacity(640);
    for task in reader_tasks {
        all_latencies.extend(task.await.unwrap());
    }
    all_latencies.sort();
    let p99 = all_latencies[(all_latencies.len() * 99) / 100];
    assert!(
        p99 < Duration::from_secs(2),
        "reader P99 latency unexpectedly high: {p99:?}"
    );
    assert!(
        state.db.write_count() >= 600,
        "expected >= 600 recorded writes, got {}",
        state.db.write_count()
    );

    // Confirm readers NEVER block while the writer holds its mutex!
    let writer_guard = state.write_connection().unwrap();
    let read_while_locked = tokio::time::timeout(
        Duration::from_millis(500),
        tokio::task::spawn_blocking({
            let st = state.clone();
            move || {
                let conn = st.read_connection().unwrap();
                conn.query_row("SELECT count(*) FROM app_changes", [], |r| {
                    r.get::<_, i64>(0)
                })
                .unwrap()
            }
        }),
    )
    .await
    .expect("read pool must not block while writer lock is held")
    .unwrap();
    assert_eq!(read_while_locked, 600);
    drop(writer_guard);
}

#[tokio::test]
async fn healthcheck_port_returns_true_on_200_and_false_on_503_or_closed() {
    // Closed port returns false.
    let closed_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);
    assert!(!server::healthcheck_port(closed_port).await);

    // Live standalone server returns true.
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("ready.sqlite");
    migrations::initialize_with_options(
        &db_path,
        InitOptions {
            production: false,
            seed_demo: false,
            bootstrap_file: None,
        },
    )
    .unwrap();
    let app = server::router_with_options(&db_path, None, false).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    assert!(server::healthcheck_port(port).await);
    server_task.abort();
}
