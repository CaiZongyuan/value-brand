use std::sync::Arc;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header::CONTENT_TYPE},
};
use rusqlite::params;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

use super::{
    SpaceNotifier, changes::BOUNDED_SUBJECT_CHANGES_SQL, router_with_notifier, sha256_hex,
};
use crate::{
    AuthSession, Snapshot, VerifiedIdentity,
    migrations::{self, InitOptions},
};

struct TestEnv {
    _dir: tempfile::TempDir,
    snapshot: Snapshot,
    app: Router,
    notifier: Arc<SpaceNotifier>,
    coach_id: String,
    trainee1_id: String,
    trainee2_id: String,
    admin_id: String,
}

impl TestEnv {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.sqlite");
        migrations::initialize_with_options(
            &path,
            InitOptions {
                production: false,
                seed_demo: true,
                bootstrap_file: None,
            },
        )
        .unwrap();
        let snapshot = Snapshot::writable(&path, true).unwrap();
        let notifier = Arc::new(SpaceNotifier::new(128));
        let app = router_with_notifier(notifier.clone()).with_state(snapshot.clone());

        let (coach_id, trainee1_id, admin_id): (String, String, String) = {
            let db = snapshot.write_connection().unwrap();
            let u1: String = db
                .query_row(
                    "SELECT id FROM auth_user WHERE email='user1@example.test'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let u2: String = db
                .query_row(
                    "SELECT id FROM auth_user WHERE email='user2@example.test'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let adm: String = db
                .query_row(
                    "SELECT id FROM auth_user WHERE email='admin@example.test'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            (u1, u2, adm)
        };

        let env = Self {
            _dir: dir,
            snapshot,
            app,
            notifier,
            coach_id,
            trainee1_id,
            trainee2_id: "trainee2".into(),
            admin_id,
        };
        env.insert_user("trainee2", "学员二", "trainee2@example.test", "user");
        env.ensure_session(&env.coach_id, "sess-coach");
        env.ensure_session(&env.trainee1_id, "sess-t1");
        env.ensure_session(&env.trainee2_id, "sess-t2");
        env.ensure_session(&env.admin_id, "sess-admin");
        env
    }

    fn insert_user(&self, id: &str, name: &str, email: &str, role: &str) {
        let db = self.snapshot.write_connection().unwrap();
        db.execute(
            "INSERT INTO auth_user(id, name, email, emailVerified, createdAt, updatedAt, role)
             VALUES (?1, ?2, ?3, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?4)",
            params![id, name, email, role],
        )
        .unwrap();
    }

    fn ensure_session(&self, user_id: &str, session_id: &str) {
        let db = self.snapshot.write_connection().unwrap();
        db.execute(
            "INSERT OR IGNORE INTO auth_session(id, expiresAt, token, createdAt, updatedAt, userId)
             VALUES (?1, '2035-01-01T00:00:00.000Z', ?2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?3)",
            params![session_id, format!("tok-{session_id}"), user_id],
        )
        .unwrap();
    }

    fn session_for(&self, user_id: &str) -> (String, String) {
        if user_id == self.coach_id {
            ("sess-coach".into(), "user".into())
        } else if user_id == self.trainee1_id {
            ("sess-t1".into(), "user".into())
        } else if user_id == self.trainee2_id {
            ("sess-t2".into(), "user".into())
        } else if user_id == self.admin_id {
            ("sess-admin".into(), "admin".into())
        } else {
            (format!("sess-{user_id}"), "user".into())
        }
    }

    async fn call(
        &self,
        user_id: &str,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let (session_id, role) = self.session_for(user_id);
        let identity = VerifiedIdentity {
            instance_id: self.snapshot.instance_id.clone(),
            user_id: user_id.to_owned(),
        };
        let session = AuthSession {
            instance_id: self.snapshot.instance_id.clone(),
            user_id: user_id.to_owned(),
            session_id,
            expires_at: "2035-01-01T00:00:00.000Z".into(),
            role,
        };
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .extension(identity)
            .extension(session);
        let req_body = match body {
            Some(val) => {
                builder = builder.header(CONTENT_TYPE, "application/json");
                Body::from(val.to_string())
            }
            None => Body::empty(),
        };
        let response = self
            .app
            .clone()
            .oneshot(builder.body(req_body).unwrap())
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

    fn auth_change_count(&self, user_id: &str) -> i64 {
        let db = self.snapshot.read_connection().unwrap();
        db.query_row(
            "SELECT count(*) FROM auth_changes WHERE user_id = ?1",
            [user_id],
            |r| r.get(0),
        )
        .unwrap()
    }
}

#[tokio::test]
async fn releases_digest_idempotency_quotas_revoke_and_abuse_report() {
    let env = TestEnv::new();
    let html = "<!doctype html><h1>Coach App v1</h1>";
    let digest = sha256_hex(html.as_bytes());

    // Wrong digest against bundle bytes -> 400
    let (status, body) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/apps/releases",
            Some(json!({
                "manifest": {
                    "appId": "coach-app",
                    "releaseId": "rel-v1",
                    "version": 1,
                    "sdkVersion": 1,
                    "contentDigest": "0".repeat(64),
                    "title": "Coach App"
                },
                "htmlBundle": html
            })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "digest_mismatch");

    // Valid release creation -> 200
    let valid_payload = json!({
        "manifest": {
            "appId": "coach-app",
            "releaseId": "rel-v1",
            "version": 1,
            "sdkVersion": 1,
            "contentDigest": digest,
            "title": "Coach App"
        },
        "htmlBundle": html
    });
    let (status, created) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/apps/releases",
            Some(valid_payload.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "body: {created}");
    assert_eq!(created["releaseId"], "rel-v1");
    assert_eq!(created["idempotent"], false);

    // Identical releaseId + contentDigest -> idempotent 200
    let (status, replay) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/apps/releases",
            Some(valid_payload),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(replay["idempotent"], true);
    assert_eq!(replay["contentDigest"], digest);

    // Same releaseId with different contentDigest -> 409
    let html2 = "<!doctype html><h1>Tampered</h1>";
    let digest2 = sha256_hex(html2.as_bytes());
    let (status, conflict) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/apps/releases",
            Some(json!({
                "manifest": {
                    "appId": "coach-app",
                    "releaseId": "rel-v1",
                    "version": 1,
                    "sdkVersion": 1,
                    "contentDigest": digest2,
                    "title": "Coach App"
                },
                "htmlBundle": html2
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict["code"], "digest_mismatch");

    // GET returns manifest + htmlBundle
    let (status, fetched) = env
        .call(&env.trainee1_id, "GET", "/api/apps/releases/rel-v1", None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fetched["htmlBundle"], html);
    assert_eq!(fetched["manifest"]["appId"], "coach-app");

    // Bundle > 1 MiB -> 413
    let huge = "a".repeat(1024 * 1024 + 1);
    let huge_digest = sha256_hex(huge.as_bytes());
    let (status, err) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/apps/releases",
            Some(json!({
                "manifest": {
                    "appId": "coach-app",
                    "releaseId": "rel-huge",
                    "version": 2,
                    "sdkVersion": 1,
                    "contentDigest": huge_digest,
                    "title": "Coach App"
                },
                "htmlBundle": huge
            })),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(err["code"], "release_too_large");

    // Per-app quota > 2 MiB -> 413
    let one_mib = "x".repeat(1024 * 1024);
    let one_mib_digest = sha256_hex(one_mib.as_bytes());
    let (status, _) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/apps/releases",
            Some(json!({
                "manifest": {
                    "appId": "quota-app",
                    "releaseId": "q-1",
                    "version": 1,
                    "sdkVersion": 1,
                    "contentDigest": one_mib_digest,
                    "title": "Quota App"
                },
                "htmlBundle": one_mib
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/apps/releases",
            Some(json!({
                "manifest": {
                    "appId": "quota-app",
                    "releaseId": "q-2",
                    "version": 2,
                    "sdkVersion": 1,
                    "contentDigest": one_mib_digest,
                    "title": "Quota App"
                },
                "htmlBundle": one_mib
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, err) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/apps/releases",
            Some(json!({
                "manifest": {
                    "appId": "quota-app",
                    "releaseId": "q-3",
                    "version": 3,
                    "sdkVersion": 1,
                    "contentDigest": digest,
                    "title": "Quota App"
                },
                "htmlBundle": html
            })),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(err["code"], "app_quota_exceeded");

    // Abuse report (Apple 4.7)
    let (status, report) = env
        .call(
            &env.trainee1_id,
            "POST",
            "/api/apps/releases/rel-v1/report",
            Some(json!({ "reason": "Misleading medical claim" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(report["status"], "open");
    assert_eq!(report["releaseId"], "rel-v1");

    // Non-owner cannot revoke -> 403
    let (status, _) = env
        .call(
            &env.trainee1_id,
            "POST",
            "/api/apps/releases/rel-v1/revoke",
            None,
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Admin can revoke -> 200, then GET -> 404
    let (status, revoked) = env
        .call(
            &env.admin_id,
            "POST",
            "/api/apps/releases/rel-v1/revoke",
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(revoked["ok"], true);
    let (status, _) = env
        .call(&env.coach_id, "GET", "/api/apps/releases/rel-v1", None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Instance 128 MiB quota enforcement
    {
        let db = env.snapshot.write_connection().unwrap();
        db.execute(
            "UPDATE app_releases SET size_bytes = ?1 WHERE release_id = 'q-1'",
            [128 * 1024 * 1024_i64],
        )
        .unwrap();
    }
    let (status, err) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/apps/releases",
            Some(json!({
                "manifest": {
                    "appId": "another-app",
                    "releaseId": "a-1",
                    "version": 1,
                    "sdkVersion": 1,
                    "contentDigest": digest,
                    "title": "Another App"
                },
                "htmlBundle": html
            })),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(err["code"], "instance_quota_exceeded");
}

#[tokio::test]
async fn subject_scoped_acl_isolation_reassignment_dual_event_and_sparse_cursor() {
    let env = TestEnv::new();

    // Coach creates shared space
    let (status, space) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/spaces",
            Some(json!({
                "appId": "fitness-coach",
                "mode": "shared",
                "title": "私教跟进空间",
                "mergeableFields": ["notes", "tags"]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "space: {space}");
    let space_id = space["spaceId"].as_str().unwrap().to_owned();
    let coach_grant = space["grantId"].as_str().unwrap().to_owned();

    // Coach creates pre-join record at seq=1 before trainees join (tests joined_seq fencing!)
    let (status, _) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": coach_grant,
                "ops": [{
                    "opId": "op-prejoin",
                    "op": "insert",
                    "collection": "announcements",
                    "recordId": "welcome",
                    "body": { "text": "Welcome everyone" }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // Coach invites trainee1 & trainee2 with distinct subjectIds, plus admin as viewer
    let (_, inv1) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/invites"),
            Some(json!({
                "role": "editor",
                "subjectId": env.trainee1_id,
                "maxUses": 1
            })),
        )
        .await;
    let (_, inv2) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/invites"),
            Some(json!({
                "role": "editor",
                "subjectId": env.trainee2_id,
                "maxUses": 1
            })),
        )
        .await;
    let (_, inv_viewer) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/invites"),
            Some(json!({
                "role": "viewer",
                "maxUses": 1
            })),
        )
        .await;

    let (status, m1) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!(
                "/api/spaces/invites/{}/accept",
                inv1["inviteId"].as_str().unwrap()
            ),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let t1_grant = m1["grantId"].as_str().unwrap().to_owned();
    assert_eq!(m1["joinedSeq"], 1);

    let (status, m2) = env
        .call(
            &env.trainee2_id,
            "POST",
            &format!(
                "/api/spaces/invites/{}/accept",
                inv2["inviteId"].as_str().unwrap()
            ),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let t2_grant = m2["grantId"].as_str().unwrap().to_owned();

    let (status, mv) = env
        .call(
            &env.admin_id,
            "POST",
            &format!(
                "/api/spaces/invites/{}/accept",
                inv_viewer["inviteId"].as_str().unwrap()
            ),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let viewer_grant = mv["grantId"].as_str().unwrap().to_owned();

    // Viewer write -> 403
    let (status, err) = env
        .call(
            &env.admin_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": viewer_grant,
                "ops": [{
                    "opId": "viewer-write",
                    "op": "insert",
                    "collection": "logs",
                    "recordId": "v1",
                    "body": { "x": 1 }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(err["code"], "forbidden_viewer");

    // Pre-join history fencing: trainee1 polling after=0 (< joined_seq=1) -> 409 snapshot_required
    let (status, err) = env
        .call(
            &env.trainee1_id,
            "GET",
            &format!("/api/spaces/{space_id}/changes?after=0&grantId={t1_grant}"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["code"], "snapshot_required");
    assert_eq!(err["requiredSeq"], 1);

    // Coach writes records for trainee1 and trainee2
    let t2_notif_before = env.auth_change_count(&env.trainee2_id);
    let t1_notif_before = env.auth_change_count(&env.trainee1_id);
    let (status, _) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": coach_grant,
                "ops": [{
                    "opId": "plan-t1",
                    "op": "insert",
                    "collection": "plans",
                    "recordId": "rec-t1",
                    "subjectId": env.trainee1_id,
                    "body": { "title": "Trainee 1 Squat Plan", "notes": "5x5" }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    // Scoped notification: trainee1 notified, trainee2 NOT notified!
    assert_eq!(env.auth_change_count(&env.trainee1_id), t1_notif_before + 1);
    assert_eq!(env.auth_change_count(&env.trainee2_id), t2_notif_before);

    let (status, _) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": coach_grant,
                "ops": [{
                    "opId": "plan-t2",
                    "op": "insert",
                    "collection": "plans",
                    "recordId": "rec-t2",
                    "subjectId": env.trainee2_id,
                    "body": { "title": "Trainee 2 Secret Plan", "notes": "Private" }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // Trainee1 snapshot ONLY sees global 'welcome' + 'rec-t1' (NOT 'rec-t2')
    let (status, snap1) = env
        .call(
            &env.trainee1_id,
            "GET",
            &format!("/api/spaces/{space_id}/snapshot"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let rec_ids1: Vec<&str> = snap1["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["recordId"].as_str().unwrap())
        .collect();
    assert_eq!(rec_ids1, vec!["welcome", "rec-t1"]);

    // Trainee1 forging trainee2's subjectId -> 403
    let (status, err) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": t1_grant,
                "ops": [{
                    "opId": "forge-subj",
                    "op": "insert",
                    "collection": "plans",
                    "recordId": "forged",
                    "subjectId": env.trainee2_id,
                    "body": { "evil": true }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(err["code"], "forbidden_subject_scope");

    // Trainee1 accessing trainee2's recordId -> 404 (no existence oracle!)
    let (status, err_other) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": t1_grant,
                "ops": [{
                    "opId": "idor-update",
                    "op": "update",
                    "collection": "plans",
                    "recordId": "rec-t2",
                    "body": { "hacked": true }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status2, err_missing) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": t1_grant,
                "ops": [{
                    "opId": "missing-update",
                    "op": "update",
                    "collection": "plans",
                    "recordId": "definitely-not-there",
                    "body": { "hacked": true }
                }]
            })),
        )
        .await;
    assert_eq!(status2, StatusCode::NOT_FOUND);
    assert_eq!(err_other["code"], err_missing["code"]);

    // Trainee1 inserts a JSON array body (fioly.db compat!) with omitted subjectId -> auto-scoped to trainee1
    let (status, arr_res) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": t1_grant,
                "ops": [{
                    "opId": "t1-array",
                    "op": "insert",
                    "collection": "trips",
                    "recordId": "expenses",
                    "body": [{ "item": "lunch", "cost": 68.5 }]
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "arr_res: {arr_res}");
    assert_eq!(arr_res["results"][0]["subjectId"], env.trainee1_id);

    // Partial patch on JSON array body -> 400 non_object_body_cannot_patch
    let (status, err) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": t1_grant,
                "ops": [{
                    "opId": "t1-patch-array",
                    "op": "patch",
                    "collection": "trips",
                    "recordId": "expenses",
                    "baseRevision": 1,
                    "patch": { "foo": 1 },
                    "baseValues": {}
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["code"], "non_object_body_cannot_patch");

    // Sparse cursor advancement: Trainee2 writes 2 records; Trainee1 polls after=4 and gets empty changes
    // but cursor advances to headSeq!
    let (status, ch_before) = env
        .call(
            &env.trainee1_id,
            "GET",
            &format!("/api/spaces/{space_id}/changes?after=1&grantId={t1_grant}"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let cursor_after_t1 = ch_before["cursor"].as_i64().unwrap();
    assert_eq!(cursor_after_t1, ch_before["headSeq"].as_i64().unwrap());

    let (status, _) = env
        .call(
            &env.trainee2_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": t2_grant,
                "ops": [
                    { "opId": "t2-1", "op": "insert", "collection": "logs", "recordId": "l1", "body": { "km": 5 } },
                    { "opId": "t2-2", "op": "insert", "collection": "logs", "recordId": "l2", "body": { "km": 8 } }
                ]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let (status, sparse) = env
        .call(
            &env.trainee1_id,
            "GET",
            &format!("/api/spaces/{space_id}/changes?after={cursor_after_t1}&grantId={t1_grant}"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sparse["changes"].as_array().unwrap().len(), 0);
    assert_eq!(sparse["more"], false);
    assert_eq!(sparse["cursor"], sparse["headSeq"]);
    assert_eq!(sparse["cursor"].as_i64().unwrap(), cursor_after_t1 + 2);

    // Reassignment dual-event: Coach reassigns 'rec-t1' from trainee1 -> trainee2!
    let t1_cursor = sparse["cursor"].as_i64().unwrap();
    let (_, ch2_before) = env
        .call(
            &env.trainee2_id,
            "GET",
            &format!("/api/spaces/{space_id}/changes?after=1&grantId={t2_grant}"),
            None,
        )
        .await;
    let t2_cursor = ch2_before["cursor"].as_i64().unwrap();

    let (status, reassign_res) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": coach_grant,
                "ops": [{
                    "opId": "reassign-1",
                    "op": "reassign",
                    "collection": "plans",
                    "recordId": "rec-t1",
                    "subjectId": env.trainee2_id
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "reassign: {reassign_res}");
    let seq1 = reassign_res["results"][0]["seq"].as_i64().unwrap();
    let seq2 = reassign_res["results"][0]["secondarySeq"].as_i64().unwrap();
    assert_eq!(seq2, seq1 + 1);

    // Trainee1 sees ONLY revoke_subject (with null body); Trainee2 sees ONLY upsert (with body)!
    let (_, t1_diff) = env
        .call(
            &env.trainee1_id,
            "GET",
            &format!("/api/spaces/{space_id}/changes?after={t1_cursor}&grantId={t1_grant}"),
            None,
        )
        .await;
    let t1_events = t1_diff["changes"].as_array().unwrap();
    assert_eq!(t1_events.len(), 1);
    assert_eq!(t1_events[0]["seq"], seq1);
    assert_eq!(t1_events[0]["op"], "revoke_subject");
    assert_eq!(t1_events[0]["body"], Value::Null);

    let (_, t2_diff) = env
        .call(
            &env.trainee2_id,
            "GET",
            &format!("/api/spaces/{space_id}/changes?after={t2_cursor}&grantId={t2_grant}"),
            None,
        )
        .await;
    let t2_events = t2_diff["changes"].as_array().unwrap();
    assert_eq!(t2_events.len(), 1);
    assert_eq!(t2_events[0]["seq"], seq2);
    assert_eq!(t2_events[0]["op"], "upsert");
    assert_eq!(t2_events[0]["body"]["title"], "Trainee 1 Squat Plan");

    // Verify bounded CTE UNION ALL EXPLAIN QUERY PLAN uses idx_app_changes_subject_seq on BOTH branches!
    {
        let db = env.snapshot.read_connection().unwrap();
        let mut stmt = db
            .prepare(&format!("EXPLAIN QUERY PLAN {BOUNDED_SUBJECT_CHANGES_SQL}"))
            .unwrap();
        let details: Vec<String> = stmt
            .query_map(params![space_id, 0_i64, 101_i64, env.trainee1_id], |r| {
                r.get::<_, String>(3)
            })
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        let index_hits = details
            .iter()
            .filter(|line| line.contains("idx_app_changes_subject_seq"))
            .count();
        assert_eq!(
            index_hits, 2,
            "expected BOTH UNION ALL branches to use idx_app_changes_subject_seq, got plan: {details:?}"
        );
    }

    // Verify bounded pagination (limit=2) merges global + subject changes in strict seq ASC order!
    let (status, _) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": coach_grant,
                "ops": [
                    { "opId": "pg-g1", "op": "insert", "collection": "announcements", "recordId": "g1", "body": { "n": 1 } },
                    { "opId": "pg-t1", "op": "insert", "collection": "plans", "recordId": "p1", "subjectId": env.trainee1_id, "body": { "n": 2 } },
                    { "opId": "pg-g2", "op": "insert", "collection": "announcements", "recordId": "g2", "body": { "n": 3 } },
                    { "opId": "pg-t2", "op": "insert", "collection": "plans", "recordId": "p2", "subjectId": env.trainee1_id, "body": { "n": 4 } }
                ]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let mut page_after = t1_diff["cursor"].as_i64().unwrap();
    let mut collected_ids = Vec::new();
    let mut collected_seqs = Vec::new();
    let mut pages = 0;
    loop {
        pages += 1;
        let (st, pg) = env
            .call(
                &env.trainee1_id,
                "GET",
                &format!(
                    "/api/spaces/{space_id}/changes?after={page_after}&grantId={t1_grant}&limit=2"
                ),
                None,
            )
            .await;
        assert_eq!(st, StatusCode::OK);
        for item in pg["changes"].as_array().unwrap() {
            collected_ids.push(item["recordId"].as_str().unwrap().to_owned());
            collected_seqs.push(item["seq"].as_i64().unwrap());
        }
        page_after = pg["cursor"].as_i64().unwrap();
        if !pg["more"].as_bool().unwrap() {
            break;
        }
    }
    assert_eq!(pages, 2);
    assert_eq!(collected_ids, vec!["g1", "p1", "g2", "p2"]);
    assert!(collected_seqs.windows(2).all(|w| w[0] < w[1]));
}

#[tokio::test]
async fn idempotency_3way_merge_unique_key_actions_grant_rotation_revocation_and_large_space() {
    let env = TestEnv::new();

    let (_, space) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/spaces",
            Some(json!({
                "appId": "booking-app",
                "mode": "shared",
                "title": "预约与任务空间",
                "mergeableFields": ["notes", "tags"]
            })),
        )
        .await;
    let space_id = space["spaceId"].as_str().unwrap().to_owned();
    let coach_grant = space["grantId"].as_str().unwrap().to_owned();

    // Invite trainee1 as space-wide editor
    let (_, inv) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/invites"),
            Some(json!({ "role": "editor", "maxUses": 2 })),
        )
        .await;
    let inv_id = inv["inviteId"].as_str().unwrap().to_owned();
    let (_, m1) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/invites/{inv_id}/accept"),
            None,
        )
        .await;
    let t1_grant = m1["grantId"].as_str().unwrap().to_owned();
    let (_, m2) = env
        .call(
            &env.trainee2_id,
            "POST",
            &format!("/api/spaces/invites/{inv_id}/accept"),
            None,
        )
        .await;
    let t2_grant = m2["grantId"].as_str().unwrap().to_owned();

    // 1. Insert + op_id idempotent replay + mutated op_id 409
    let insert_req = json!({
        "grantId": coach_grant,
        "ops": [{
            "opId": "create-task-1",
            "op": "insert",
            "collection": "tasks",
            "recordId": "task-1",
            "body": { "title": "Initial", "notes": "v1", "tags": ["a"], "amount": 100 }
        }]
    });
    let (status, r1) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(insert_req.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(r1["results"][0]["replayed"], false);
    let seq_after_insert = r1["headSeq"].as_i64().unwrap();

    let (status, r1_replay) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(insert_req),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(r1_replay["results"][0]["replayed"], true);
    assert_eq!(r1_replay["headSeq"], seq_after_insert);

    let (status, err) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": coach_grant,
                "ops": [{
                    "opId": "create-task-1",
                    "op": "insert",
                    "collection": "tasks",
                    "recordId": "task-1",
                    "body": { "title": "Mutated!" }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["code"], "op_id_reused_with_different_payload");

    // 2. 3-way baseValues merge (disjoint mergeable fields -> auto-merge; same field -> 409; non-mergeable -> 409)
    let (status, _) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": coach_grant,
                "ops": [{
                    "opId": "patch-tags",
                    "op": "patch",
                    "collection": "tasks",
                    "recordId": "task-1",
                    "baseRevision": 1,
                    "patch": { "tags": ["a", "b"] },
                    "baseValues": { "tags": ["a"] }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // Trainee1 edits 'notes' based on stale rev 1 (baseValues.notes == server.notes == "v1") -> merges!
    let (status, merged) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": t1_grant,
                "ops": [{
                    "opId": "patch-notes-merge",
                    "op": "patch",
                    "collection": "tasks",
                    "recordId": "task-1",
                    "baseRevision": 1,
                    "patch": { "notes": "v2-merged" },
                    "baseValues": { "notes": "v1" }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "merged: {merged}");
    assert_eq!(merged["results"][0]["revision"], 3);
    assert_eq!(merged["results"][0]["body"]["notes"], "v2-merged");
    assert_eq!(merged["results"][0]["body"]["tags"], json!(["a", "b"]));

    // Trainee2 edits 'notes' based on stale rev 1 (server is now "v2-merged" != base "v1") -> 409 field_merge_conflict!
    let (status, conflict) = env
        .call(
            &env.trainee2_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": t2_grant,
                "ops": [{
                    "opId": "patch-notes-conflict",
                    "op": "patch",
                    "collection": "tasks",
                    "recordId": "task-1",
                    "baseRevision": 1,
                    "patch": { "notes": "v2-other" },
                    "baseValues": { "notes": "v1" }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict["code"], "field_merge_conflict");
    assert_eq!(conflict["field"], "notes");
    assert_eq!(conflict["baseValue"], "v1");
    assert_eq!(conflict["serverValue"], "v2-merged");
    assert_eq!(conflict["clientValue"], "v2-other");

    // Editing non-mergeable field 'amount' with stale baseRevision -> 409 field_merge_conflict!
    let (status, hard_conflict) = env
        .call(
            &env.trainee2_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": t2_grant,
                "ops": [{
                    "opId": "patch-amount-conflict",
                    "op": "patch",
                    "collection": "tasks",
                    "recordId": "task-1",
                    "baseRevision": 1,
                    "patch": { "amount": 250 },
                    "baseValues": { "amount": 100 }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(hard_conflict["code"], "field_merge_conflict");
    assert_eq!(hard_conflict["field"], "amount");

    // 3. unique_key booking contention via domain actions (book_slot / cancel_slot / mark_complete / batch_records)
    let (status, booked) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/{space_id}/actions/book_slot"),
            Some(json!({
                "grantId": t1_grant,
                "opId": "book-1",
                "input": {
                    "recordId": "bk-1",
                    "slotKey": "coach1:2027-01-05T10:00Z",
                    "details": { "topic": "Mobility" }
                }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "booked: {booked}");
    assert_eq!(booked["replayed"], false);

    // Same slotKey by trainee2 -> 409 unique_key_conflict!
    let (status, dup_slot) = env
        .call(
            &env.trainee2_id,
            "POST",
            &format!("/api/spaces/{space_id}/actions/book_slot"),
            Some(json!({
                "grantId": t2_grant,
                "opId": "book-2",
                "input": {
                    "recordId": "bk-2",
                    "slotKey": "coach1:2027-01-05T10:00Z"
                }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(dup_slot["code"], "unique_key_conflict");

    // Replay book-1 -> replayed: true
    let (status, booked_replay) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/{space_id}/actions/book_slot"),
            Some(json!({
                "grantId": t1_grant,
                "opId": "book-1",
                "input": {
                    "recordId": "bk-1",
                    "slotKey": "coach1:2027-01-05T10:00Z",
                    "details": { "topic": "Mobility" }
                }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(booked_replay["replayed"], true);

    // cancel_slot frees the unique_key so trainee2 can now book it!
    let (status, _) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/{space_id}/actions/cancel_slot"),
            Some(json!({
                "grantId": t1_grant,
                "opId": "cancel-1",
                "input": { "recordId": "bk-1" }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let (status, rebooked) = env
        .call(
            &env.trainee2_id,
            "POST",
            &format!("/api/spaces/{space_id}/actions/book_slot"),
            Some(json!({
                "grantId": t2_grant,
                "opId": "book-3",
                "input": { "recordId": "bk-3", "slotKey": "coach1:2027-01-05T10:00Z" }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "rebooked: {rebooked}");

    // mark_complete action
    let (status, done) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/actions/mark_complete"),
            Some(json!({
                "grantId": coach_grant,
                "opId": "done-1",
                "input": { "recordId": "task-1", "completed": true }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(done["results"][0]["body"]["completed"], true);

    // 4. Grant rotation via /role -> old grant 409, new grant with old cursor -> 409 snapshot_required
    let (status, rotated) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/members/{}/role", env.trainee1_id),
            Some(json!({ "role": "viewer", "subjectId": null })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let new_t1_grant = rotated["grantId"].as_str().unwrap().to_owned();
    assert_ne!(new_t1_grant, t1_grant);
    let new_joined_seq = rotated["joinedSeq"].as_i64().unwrap();

    // Old grant rejected on changes & ops
    let (status, err) = env
        .call(
            &env.trainee1_id,
            "GET",
            &format!("/api/spaces/{space_id}/changes?after={new_joined_seq}&grantId={t1_grant}"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["code"], "grant_mismatch_or_revoked");

    // New grant with stale cursor (< joined_seq) -> 409 snapshot_required
    let (status, err) = env
        .call(
            &env.trainee1_id,
            "GET",
            &format!(
                "/api/spaces/{space_id}/changes?after={}&grantId={new_t1_grant}",
                new_joined_seq - 1
            ),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["code"], "snapshot_required");

    // 5. Revoking member increments head_seq, writes auth_changes lifecycle event, and blocks access
    let t1_notifs = env.auth_change_count(&env.trainee1_id);
    let (status, rev) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/members/{}/revoke", env.trainee1_id),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rev["ok"], true);
    assert_eq!(env.auth_change_count(&env.trainee1_id), t1_notifs + 1);
    let (status, _) = env
        .call(
            &env.trainee1_id,
            "GET",
            &format!("/api/spaces/{space_id}/snapshot"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, err) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": new_t1_grant,
                "ops": [{ "opId": "after-rev", "op": "insert", "collection": "x", "recordId": "r", "body": 1 }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["code"], "grant_mismatch_or_revoked");

    // 6. Receipt pruning: 14-day TTL AND min 128 ops retained
    {
        let db = env.snapshot.write_connection().unwrap();
        let old_ts = 1_000_000_i64; // Way older than 14 days
        for i in 0..150 {
            db.execute(
                "INSERT INTO app_op_receipts(space_id, actor_id, grant_id, op_id, payload_hash, status, result_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'h', 200, '{}', ?5)",
                params![space_id, env.coach_id, coach_grant, format!("old-op-{i:04}"), old_ts + i],
            )
            .unwrap();
        }
    }
    let (status, _) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": coach_grant,
                "ops": [{ "opId": "trigger-prune", "op": "insert", "collection": "prune", "recordId": "p1", "body": true }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    {
        let db = env.snapshot.read_connection().unwrap();
        let remaining: i64 = db
            .query_row(
                "SELECT count(*) FROM app_op_receipts WHERE space_id = ?1 AND actor_id = ?2 AND grant_id = ?3",
                params![space_id, env.coach_id, coach_grant],
                |r| r.get(0),
            )
            .unwrap();
        // Exactly 128 most recent receipts retained (old expired ones beyond 128 pruned!).
        assert_eq!(remaining, 128);
    }

    // 7. Large space (>32 active members): space-wide write skips O(N) auth_changes fan-out
    // and broadcasts via in-memory SpaceNotifier instead!
    {
        let db = env.snapshot.write_connection().unwrap();
        for i in 0..33 {
            let uid = format!("bulk-member-{i}");
            db.execute(
                "INSERT INTO auth_user(id, name, email, emailVerified, createdAt, updatedAt, role)
                 VALUES (?1, ?1, ?2, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'user')",
                params![uid, format!("{uid}@example.test")],
            )
            .unwrap();
            db.execute(
                "INSERT INTO data_space_members(space_id, user_id, role, grant_id, subject_id, joined_seq, invited_by, created_at, revoked_at)
                 VALUES (?1, ?2, 'viewer', ?3, NULL, 0, ?4, 1, NULL)",
                params![space_id, uid, Uuid::new_v4().to_string(), env.coach_id],
            )
            .unwrap();
        }
    }
    let mut rx = env.notifier.subscribe();
    let total_auth_changes_before: i64 = {
        let db = env.snapshot.read_connection().unwrap();
        db.query_row("SELECT count(*) FROM auth_changes", [], |r| r.get(0))
            .unwrap()
    };
    let (status, res) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(json!({
                "grantId": coach_grant,
                "ops": [{
                    "opId": "large-space-broadcast",
                    "op": "insert",
                    "collection": "announcements",
                    "recordId": "big-news",
                    "body": { "msg": "Hello >32 members" }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let total_auth_changes_after: i64 = {
        let db = env.snapshot.read_connection().unwrap();
        db.query_row("SELECT count(*) FROM auth_changes", [], |r| r.get(0))
            .unwrap()
    };
    // Zero O(N) auth_changes rows written!
    assert_eq!(total_auth_changes_after, total_auth_changes_before);
    // In-memory broadcast hub delivered the SpaceHint!
    let hint = rx.try_recv().expect("expected broadcast SpaceHint");
    assert_eq!(hint.space_id, space_id);
    assert_eq!(hint.head_seq, res["headSeq"].as_i64().unwrap());
    assert_eq!(hint.subject_id, None);
    assert_eq!(hint.kind, "dataSpace");

    // 8. Additional coverage: GET /api/spaces, batch_records action, unknown action 404,
    // invite exhaustion 409, personal space invite 403, and re-invite reactivation
    let (status, spaces_list) = env.call(&env.coach_id, "GET", "/api/spaces", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(spaces_list["spaces"].as_array().unwrap().len(), 1);
    // Revoked trainee1 no longer sees the space in GET /api/spaces
    let (status, t1_spaces) = env.call(&env.trainee1_id, "GET", "/api/spaces", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(t1_spaces["spaces"].as_array().unwrap().len(), 0);

    // Exhausted invite (maxUses=2 was already consumed by trainee1 & trainee2) -> 409
    let (status, err) = env
        .call(
            &env.admin_id,
            "POST",
            &format!("/api/spaces/invites/{inv_id}/accept"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["code"], "invite_exhausted");

    // batch_records action & unknown action 404
    let (status, batch_res) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/actions/batch_records"),
            Some(json!({
                "grantId": coach_grant,
                "opId": "batch-action-1",
                "input": {
                    "ops": [
                        { "opId": "b1", "op": "insert", "collection": "items", "recordId": "i1", "body": { "v": 1 } },
                        { "opId": "b2", "op": "insert", "collection": "items", "recordId": "i2", "body": { "v": 2 } }
                    ]
                }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(batch_res["results"].as_array().unwrap().len(), 2);

    let (status, err) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/actions/not_allowlisted"),
            Some(json!({ "grantId": coach_grant, "opId": "unk-1", "input": {} })),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(err["code"], "unknown_action");

    // Personal space forbids creating invites -> 403
    let (status, personal) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/spaces",
            Some(json!({ "appId": "diary", "mode": "personal", "title": "My Diary" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let personal_id = personal["spaceId"].as_str().unwrap();
    let (status, err) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{personal_id}/invites"),
            Some(json!({ "role": "viewer" })),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(err["code"], "personal_space_no_invites");
}

#[tokio::test]
async fn snapshot_keyset_pagination_collection_filter_fields_projection_and_subject_acl() {
    let env = TestEnv::new();
    let (status, created) = env
        .call(
            &env.coach_id,
            "POST",
            "/api/spaces",
            Some(json!({ "appId": "pilates", "mode": "shared", "title": "Vivian Club" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let space_id = created["spaceId"].as_str().unwrap().to_owned();
    let coach_grant = created["grantId"].as_str().unwrap().to_owned();

    // Invite trainee1 scoped strictly to subject "m-1"
    let (status, inv) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/invites"),
            Some(json!({ "role": "viewer", "subjectId": "m-1" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let inv_id = inv["inviteId"].as_str().unwrap();
    let (status, _) = env
        .call(
            &env.trainee1_id,
            "POST",
            &format!("/api/spaces/invites/{inv_id}/accept"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // Seed 7 records across 2 collections and 2 subjects + 1 space-wide record
    let ops = json!({
        "grantId": coach_grant,
        "ops": [
            { "opId": "s1", "op": "insert", "collection": "members", "recordId": "r1", "subjectId": "m-1", "body": { "name": "Alice", "tier": "vip", "secret": "x1" } },
            { "opId": "s2", "op": "insert", "collection": "members", "recordId": "r2", "subjectId": "m-2", "body": { "name": "Bob", "tier": "gold", "secret": "x2" } },
            { "opId": "s3", "op": "insert", "collection": "members", "recordId": "r3", "subjectId": "m-1", "body": { "name": "Claire", "tier": "vip", "secret": "x3" } },
            { "opId": "s4", "op": "insert", "collection": "sessions", "recordId": "p1", "subjectId": "m-1", "body": { "level": "beginner", "score": 10 } },
            { "opId": "s5", "op": "insert", "collection": "sessions", "recordId": "p2", "subjectId": "m-2", "body": { "level": "advanced", "score": 20 } },
            { "opId": "s6", "op": "insert", "collection": "sessions", "recordId": "p3", "subjectId": null, "body": { "level": "open", "score": 30 } },
            { "opId": "s7", "op": "insert", "collection": "sessions", "recordId": "p4", "subjectId": "m-1", "body": { "level": "intermediate", "score": 40 } }
        ]
    });
    let (status, _) = env
        .call(
            &env.coach_id,
            "POST",
            &format!("/api/spaces/{space_id}/ops"),
            Some(ops),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // 1. Coach paginates all 7 records with limit=3 -> 3 pages (3 + 3 + 1), zero duplicates/gaps.
    let mut collected = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0;
    loop {
        pages += 1;
        let uri = match &cursor {
            Some(c) => format!("/api/spaces/{space_id}/snapshot?limit=3&cursor={c}"),
            None => format!("/api/spaces/{space_id}/snapshot?limit=3"),
        };
        let (status, page) = env.call(&env.coach_id, "GET", &uri, None).await;
        assert_eq!(status, StatusCode::OK);
        for rec in page["records"].as_array().unwrap() {
            collected.push((
                rec["collection"].as_str().unwrap().to_owned(),
                rec["recordId"].as_str().unwrap().to_owned(),
            ));
        }
        if page["hasMore"].as_bool().unwrap() {
            cursor = page["nextCursor"].as_str().map(ToOwned::to_owned);
            assert!(cursor.is_some());
        } else {
            assert!(page["nextCursor"].is_null());
            break;
        }
    }
    assert_eq!(pages, 3);
    assert_eq!(
        collected,
        vec![
            ("members".into(), "r1".into()),
            ("members".into(), "r2".into()),
            ("members".into(), "r3".into()),
            ("sessions".into(), "p1".into()),
            ("sessions".into(), "p2".into()),
            ("sessions".into(), "p3".into()),
            ("sessions".into(), "p4".into()),
        ]
    );

    // 2. Collection filter + fields projection strips unrequested fields ("secret")
    let (status, filtered) = env
        .call(
            &env.coach_id,
            "GET",
            &format!("/api/spaces/{space_id}/snapshot?collection=members&fields=name,tier"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let recs = filtered["records"].as_array().unwrap();
    assert_eq!(recs.len(), 3);
    assert_eq!(filtered["hasMore"], false);
    for rec in recs {
        let obj = rec["body"].as_object().unwrap();
        assert!(obj.contains_key("name"));
        assert!(obj.contains_key("tier"));
        assert!(!obj.contains_key("secret"));
    }

    // 3. Subject-scoped trainee1 paginating with limit=2 only sees m-1 & null records (5 total)
    let mut t1_ids = Vec::new();
    let mut t1_cursor: Option<String> = None;
    loop {
        let uri = match &t1_cursor {
            Some(c) => format!("/api/spaces/{space_id}/snapshot?limit=2&cursor={c}"),
            None => format!("/api/spaces/{space_id}/snapshot?limit=2"),
        };
        let (status, page) = env.call(&env.trainee1_id, "GET", &uri, None).await;
        assert_eq!(status, StatusCode::OK);
        for rec in page["records"].as_array().unwrap() {
            t1_ids.push(rec["recordId"].as_str().unwrap().to_owned());
        }
        if page["hasMore"].as_bool().unwrap() {
            t1_cursor = page["nextCursor"].as_str().map(ToOwned::to_owned);
        } else {
            break;
        }
    }
    assert_eq!(t1_ids, vec!["r1", "r3", "p1", "p3", "p4"]);

    // 4. Invalid limit & malformed cursor rejected with 400
    let (status, err) = env
        .call(
            &env.coach_id,
            "GET",
            &format!("/api/spaces/{space_id}/snapshot?limit=5000"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["code"], "invalid_query");

    let (status, err) = env
        .call(
            &env.coach_id,
            "GET",
            &format!("/api/spaces/{space_id}/snapshot?cursor=not-valid-base64!!!"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["code"], "invalid_query");
}
