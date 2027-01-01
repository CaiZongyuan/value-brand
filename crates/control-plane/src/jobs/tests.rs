use std::{
    future::Future,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode, header::CONTENT_TYPE},
};
use rusqlite::{TransactionBehavior, params};
use serde_json::{Value, json};
use tempfile::tempdir;
use tokio::sync::watch;
use tower::ServiceExt;
use uuid::Uuid;

use super::{
    DurableJob, EnqueueJobInput, JobError, JobExecutor, JobOutcome, JobScheduler,
    JobSchedulerConfig, assert_fencing_token, now_ms, router_with_scheduler,
    upsert_dataspace_record_fenced,
};
use crate::{
    AuthSession, Snapshot, VerifiedIdentity,
    migrations::{self, InitOptions},
};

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

fn seed_space(state: &Snapshot, space_id: &str, owner_id: &str, members: &[(&str, &str)]) {
    let db = state.write_connection().unwrap();
    let now = now_ms();
    db.execute(
        "INSERT INTO data_spaces(space_id, app_id, owner_id, mode, title, created_at, updated_at)
         VALUES (?1, 'app-1', ?2, 'shared', 'Test Space', ?3, ?3)",
        params![space_id, owner_id, now],
    )
    .unwrap();
    db.execute(
        "INSERT INTO data_space_members(space_id, user_id, role, grant_id, created_at)
         VALUES (?1, ?2, 'owner', ?3, ?4)",
        params![space_id, owner_id, Uuid::new_v4().to_string(), now],
    )
    .unwrap();
    for &(uid, role) in members {
        db.execute(
            "INSERT INTO data_space_members(space_id, user_id, role, grant_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![space_id, uid, role, Uuid::new_v4().to_string(), now],
        )
        .unwrap();
    }
}

async fn send_req(
    app: &Router,
    method: &str,
    path: &str,
    session: Option<&AuthSession>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(path);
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
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let val = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, val)
}

fn enqueue_input(space: &str, key: &str, due_at: i64) -> EnqueueJobInput {
    EnqueueJobInput {
        space_id: space.into(),
        action: "sync_reminder".into(),
        payload: json!({ "key": key }),
        trigger_kind: "once".into(),
        due_at: Some(due_at),
        deadline_at: None,
        max_attempts: Some(3),
        idempotency_key: key.into(),
        quota_reservation_id: None,
    }
}

// ============================================================================
// 1. Single-Wakeup MIN(due_at) Scheduler Execution
// ============================================================================

struct CountingExecutor {
    ran: Arc<AtomicUsize>,
}

impl JobExecutor for CountingExecutor {
    fn execute(&self, job: DurableJob) -> Pin<Box<dyn Future<Output = JobOutcome> + Send>> {
        let ran = self.ran.clone();
        Box::pin(async move {
            ran.fetch_add(1, Ordering::AcqRel);
            JobOutcome::Succeeded(json!({ "done": job.job_id }))
        })
    }
}

#[tokio::test]
async fn single_wakeup_scheduler_claims_due_and_wakes_on_notify() {
    let (_dir, state) = test_db();
    let (u1, _) = create_session(&state, "user1@example.test");
    seed_space(&state, "space-wake", &u1, &[]);

    let sched = Arc::new(JobScheduler::new(JobSchedulerConfig {
        lease_ms: 5_000,
        max_inflight_per_space: 2,
        claim_batch_size: 4,
        ..Default::default()
    }));
    let ran = Arc::new(AtomicUsize::new(0));
    let exec = Arc::new(CountingExecutor { ran: ran.clone() });
    let (shut_tx, shut_rx) = watch::channel(false);
    let handle = sched.spawn(state.clone(), exec, shut_rx);

    // Enqueue a delayed job (150ms in future) and verify next_wakeup_at sees MIN(due_at)
    let now = now_ms();
    let delayed_due = now + 150;
    {
        let mut db = state.write_connection().unwrap();
        sched
            .enqueue(
                &mut db,
                &u1,
                &enqueue_input("space-wake", "delayed-1", delayed_due),
                now,
            )
            .unwrap();
        assert_eq!(
            JobScheduler::next_wakeup_at(&db).unwrap(),
            Some(delayed_due)
        );
    }
    assert_eq!(ran.load(Ordering::Acquire), 0);

    // Enqueue an immediate job -> Notify wakes single scheduler right away!
    {
        let mut db = state.write_connection().unwrap();
        sched
            .enqueue(
                &mut db,
                &u1,
                &enqueue_input("space-wake", "immediate-1", now),
                now,
            )
            .unwrap();
    }

    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(ran.load(Ordering::Acquire), 1);

    // Wait for delayed job to cross due_at
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(ran.load(Ordering::Acquire), 2);

    let _ = shut_tx.send(true);
    let _ = handle.await;
}

// ============================================================================
// 2. Per-Space Fairness Cap (ROW_NUMBER OVER PARTITION BY space_id)
// ============================================================================

#[test]
fn fair_claim_enforces_per_space_cap_without_starving_other_spaces() {
    let (_dir, state) = test_db();
    let (u1, _) = create_session(&state, "user1@example.test");
    seed_space(&state, "space-busy", &u1, &[]);
    seed_space(&state, "space-quiet", &u1, &[]);

    let sched = JobScheduler::new(JobSchedulerConfig {
        max_inflight_per_space: 2,
        claim_batch_size: 4,
        lease_ms: 10_000,
        ..Default::default()
    });
    let now = now_ms();
    let mut db = state.write_connection().unwrap();

    // Enqueue 5 due jobs in space-busy and 2 due jobs in space-quiet
    for i in 0..5 {
        sched
            .enqueue(
                &mut db,
                &u1,
                &enqueue_input("space-busy", &format!("b-{i}"), now - 10 + i),
                now,
            )
            .unwrap();
    }
    for i in 0..2 {
        sched
            .enqueue(
                &mut db,
                &u1,
                &enqueue_input("space-quiet", &format!("q-{i}"), now - 5 + i),
                now,
            )
            .unwrap();
    }

    let claimed = sched.claim_batch(&mut db, now).unwrap();
    assert_eq!(claimed.len(), 4);
    let busy_count = claimed
        .iter()
        .filter(|j| j.space_id == "space-busy")
        .count();
    let quiet_count = claimed
        .iter()
        .filter(|j| j.space_id == "space-quiet")
        .count();
    assert_eq!(
        busy_count, 2,
        "must cap space-busy at max_inflight_per_space=2"
    );
    assert_eq!(quiet_count, 2, "must not starve space-quiet");

    // Claiming again while 2 inflight in each space claims 0!
    let second = sched.claim_batch(&mut db, now).unwrap();
    assert!(second.is_empty());
}

// ============================================================================
// 3. Stale Worker Rejected by Fencing Token on BOTH Commit & Downstream Mutation
// ============================================================================

#[test]
fn stale_worker_rejected_by_fencing_token_on_job_commit_and_dataspace_mutation() {
    let (_dir, state) = test_db();
    let (u1, _) = create_session(&state, "user1@example.test");
    seed_space(&state, "space-fenced", &u1, &[]);

    let sched = JobScheduler::new(JobSchedulerConfig {
        lease_ms: 1_000,
        base_backoff_ms: 0,
        max_backoff_ms: 0,
        ..Default::default()
    });
    let t0 = 1_700_000_000_000i64;
    let mut db = state.write_connection().unwrap();

    let created = sched
        .enqueue(
            &mut db,
            &u1,
            &enqueue_input("space-fenced", "k-fence", t0),
            t0,
        )
        .unwrap();
    assert_eq!(created.fencing_token, 0);

    // Worker 1 claims job -> fencing_token = 1
    let w1_batch = sched.claim_batch(&mut db, t0).unwrap();
    assert_eq!(w1_batch.len(), 1);
    let w1_job = &w1_batch[0];
    assert_eq!(w1_job.fencing_token, 1);
    sched
        .mark_running(&mut db, &w1_job.job_id, w1_job.fencing_token, t0 + 10)
        .unwrap();

    // Worker 1 stalls past lease_until (t0 + 1_000). Sweeper reclaims and bumps fencing_token to 2!
    let swept = sched.sweep_expired_leases(&mut db, t0 + 1_500).unwrap();
    assert_eq!(swept, 1);

    // Worker 2 claims re-queued job -> fencing_token = 3!
    let w2_batch = sched.claim_batch(&mut db, t0 + 1_500).unwrap();
    assert_eq!(w2_batch.len(), 1);
    let w2_job = &w2_batch[0];
    assert_eq!(w2_job.fencing_token, 3);
    assert_eq!(w2_job.attempt, 2);

    // Stale Worker 1 attempts downstream DataSpace mutation with token=1 -> REJECTED!
    {
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        let fence_err =
            assert_fencing_token(&tx, &w1_job.job_id, w1_job.fencing_token).unwrap_err();
        assert_eq!(fence_err, JobError::StaleFencingToken);

        let mut_err = upsert_dataspace_record_fenced(
            &tx,
            &w1_job.job_id,
            w1_job.fencing_token,
            "space-fenced",
            "tasks",
            "rec-1",
            None,
            &json!({ "from": "stale-worker-1" }),
            &u1,
            t0 + 1_600,
        )
        .unwrap_err();
        assert_eq!(mut_err, JobError::StaleFencingToken);
        tx.rollback().unwrap();
    }

    // Stale Worker 1 attempts to commit job completion with token=1 -> REJECTED!
    let commit_err = sched
        .finish_job(
            &mut db,
            &w1_job.job_id,
            w1_job.fencing_token,
            JobOutcome::Succeeded(json!({ "from": "stale" })),
            t0 + 1_600,
        )
        .unwrap_err();
    assert_eq!(commit_err, JobError::StaleFencingToken);

    // Confirm NO stale data entered app_records!
    let count: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM app_records WHERE space_id='space-fenced'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 0);

    // Fresh Worker 2 succeeds on BOTH downstream DataSpace mutation AND job commit with token=3!
    {
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        let rev = upsert_dataspace_record_fenced(
            &tx,
            &w2_job.job_id,
            w2_job.fencing_token,
            "space-fenced",
            "tasks",
            "rec-1",
            None,
            &json!({ "from": "fresh-worker-2" }),
            &u1,
            t0 + 1_700,
        )
        .unwrap();
        assert_eq!(rev, 1);
        tx.commit().unwrap();
    }
    sched
        .finish_job(
            &mut db,
            &w2_job.job_id,
            w2_job.fencing_token,
            JobOutcome::Succeeded(json!({ "from": "fresh-worker-2" })),
            t0 + 1_700,
        )
        .unwrap();

    let saved_body: String = db
        .query_row(
            "SELECT body_json FROM app_records WHERE space_id='space-fenced' AND record_id='rec-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(saved_body.contains("fresh-worker-2"));
}

// ============================================================================
// 4. `uncertain` Terminal Protection & Idempotency + HTTP Routes ACL
// ============================================================================

#[tokio::test]
async fn uncertain_never_retried_idempotent_dedup_and_acl_routes() {
    let (_dir, state) = test_db();
    let (u1, s1) = create_session(&state, "user1@example.test");
    let (u2, s2) = create_session(&state, "user2@example.test");
    let (_admin, s_admin) = create_session(&state, "admin@example.test");
    seed_space(&state, "space-acl", &u1, &[(&u2, "viewer")]);

    let sched = Arc::new(JobScheduler::new(JobSchedulerConfig {
        lease_ms: 1_000,
        ..Default::default()
    }));
    let app = router_with_scheduler(sched.clone()).with_state(state.clone());

    // Viewer cannot create job -> 403
    let body = json!({
        "spaceId": "space-acl",
        "action": "webhook_notify",
        "payload": { "target": "calendar" },
        "triggerKind": "once",
        "idempotencyKey": "idem-1",
    });
    let (st, _) = send_req(&app, "POST", "/api/jobs", Some(&s2), Some(body.clone())).await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Owner creates job -> 200
    let (st, created) = send_req(&app, "POST", "/api/jobs", Some(&s1), Some(body.clone())).await;
    assert_eq!(st, StatusCode::OK);
    let job_id = created["jobId"].as_str().unwrap().to_owned();
    assert_eq!(created["state"], "queued");

    // Exact idempotent replay returns same jobId with replayed: true
    let (st, replayed) = send_req(&app, "POST", "/api/jobs", Some(&s1), Some(body)).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(replayed["jobId"], job_id);
    assert_eq!(replayed["replayed"], true);

    // Same (spaceId, idempotencyKey) with different payload -> 409
    let (st, _) = send_req(
        &app,
        "POST",
        "/api/jobs",
        Some(&s1),
        Some(json!({
            "spaceId": "space-acl",
            "action": "webhook_notify",
            "payload": { "target": "different" },
            "triggerKind": "once",
            "idempotencyKey": "idem-1",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Pause -> Resume flow (viewer forbidden 403, owner succeeds 200)
    let (st, _) = send_req(
        &app,
        "POST",
        &format!("/api/jobs/{job_id}/pause"),
        Some(&s2),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, paused) = send_req(
        &app,
        "POST",
        &format!("/api/jobs/{job_id}/pause"),
        Some(&s1),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(paused["state"], "paused");
    let (st, resumed) = send_req(
        &app,
        "POST",
        &format!("/api/jobs/{job_id}/resume"),
        Some(&s1),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(resumed["state"], "queued");

    // Claim and mark `uncertain` after mid-flight external crash!
    {
        let mut db = state.write_connection().unwrap();
        let claimed = sched.claim_batch(&mut db, now_ms() + 100).unwrap();
        assert_eq!(claimed.len(), 1);
        sched
            .finish_job(
                &mut db,
                &job_id,
                claimed[0].fencing_token,
                JobOutcome::Uncertain("external side-effect unconfirmed".into()),
                now_ms() + 200,
            )
            .unwrap();
        // Sweeper NEVER blindly retries `uncertain` even far in the future!
        let swept = sched
            .sweep_expired_leases(&mut db, now_ms() + 999_999)
            .unwrap();
        assert_eq!(swept, 0);
        let claimed_again = sched.claim_batch(&mut db, now_ms() + 999_999).unwrap();
        assert!(claimed_again.is_empty());
    }

    // Resume on `uncertain` job MUST be refused with 409 (`uncertain_job_protected`)!
    let (st, err_body) = send_req(
        &app,
        "POST",
        &format!("/api/jobs/{job_id}/resume"),
        Some(&s1),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(err_body["code"], "uncertain_job_protected");

    // Admin can cancel another queued job & list jobs
    let (st, created2) = send_req(
        &app,
        "POST",
        "/api/jobs",
        Some(&s1),
        Some(json!({
            "spaceId": "space-acl",
            "action": "cleanup",
            "payload": {},
            "idempotencyKey": "idem-2",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let job2_id = created2["jobId"].as_str().unwrap().to_owned();
    let (st, cancelled) = send_req(
        &app,
        "POST",
        &format!("/api/jobs/{job2_id}/cancel"),
        Some(&s_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cancelled["state"], "cancelled");

    let (st, list) = send_req(&app, "GET", "/api/jobs?spaceId=space-acl", Some(&s1), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list["jobs"].as_array().unwrap().len(), 2);
}

// ============================================================================
// 8. Production BusinessJobExecutor: Fenced Execution, Revocation & Unknown Actions
// ============================================================================

#[tokio::test]
async fn business_job_executor_enforces_fencing_acl_and_rejects_unknown_actions() {
    use super::BusinessJobExecutor;
    use crate::dataspace::SpaceNotifier;

    let (_dir, state) = test_db();
    let (u1, _) = create_session(&state, "user1@example.test");
    let (u2, _) = create_session(&state, "user2@example.test");
    seed_space(&state, "space-exec", &u1, &[(&u2, "viewer")]);

    let notifier = Arc::new(SpaceNotifier::new(32));
    let mut rx = notifier.subscribe();
    let executor = BusinessJobExecutor::new(state.clone(), notifier.clone());
    let scheduler = JobScheduler::new(JobSchedulerConfig::default());

    // 1. Valid fenced `dataspace.upsert` writes app_records + app_changes and publishes SpaceHint.
    let now = now_ms();
    let (job, claimed) = {
        let mut db = state.write_connection().unwrap();
        let job = scheduler
            .enqueue(
                &mut db,
                &u1,
                &EnqueueJobInput {
                    space_id: "space-exec".into(),
                    action: "dataspace.upsert".into(),
                    payload: json!({
                        "collection": "tasks",
                        "recordId": "t-1",
                        "body": { "title": "Follow up VIP", "done": false }
                    }),
                    trigger_kind: "once".into(),
                    due_at: Some(now - 10),
                    deadline_at: None,
                    max_attempts: Some(3),
                    idempotency_key: "exec-upsert-1".into(),
                    quota_reservation_id: None,
                },
                now,
            )
            .unwrap();
        let claimed = scheduler.claim_batch(&mut db, now).unwrap();
        (job, claimed)
    };
    assert_eq!(claimed.len(), 1);
    let outcome = executor.execute(claimed[0].clone()).await;
    assert!(matches!(outcome, JobOutcome::Succeeded(_)));
    let hint = rx.try_recv().expect("expected SpaceHint broadcast");
    assert_eq!(hint.space_id, "space-exec");
    assert_eq!(hint.head_seq, 1);

    // 2. Stale fencing token MUST fail permanently without modifying DB.
    let mut stale_job = claimed[0].clone();
    stale_job.fencing_token = 999;
    stale_job.payload = json!({
        "collection": "tasks",
        "recordId": "t-stale",
        "body": { "title": "Must not write" }
    });
    let stale_outcome = executor.execute(stale_job).await;
    assert!(matches!(
        stale_outcome,
        JobOutcome::PermanentError(ref msg) if msg == "stale_fencing_token"
    ));
    let stale_exists: bool = state
        .read_connection()
        .unwrap()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM app_records WHERE space_id='space-exec' AND record_id='t-stale')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!stale_exists);

    // 3. Unknown action MUST fail permanently (never silently succeed like legacy DefaultJobExecutor).
    let mut unk_job = job;
    unk_job.action = "nonexistent.action".into();
    let unk_outcome = executor.execute(unk_job).await;
    assert!(matches!(
        unk_outcome,
        JobOutcome::PermanentError(ref msg) if msg.starts_with("unsupported_job_action:")
    ));

    // 4. Revoking member before execution rejects `dataspace.upsert` permanently.
    let now2 = now_ms();
    let target = {
        let mut db = state.write_connection().unwrap();
        let revoked_job = scheduler
            .enqueue(
                &mut db,
                &u1,
                &EnqueueJobInput {
                    space_id: "space-exec".into(),
                    action: "dataspace.upsert".into(),
                    payload: json!({
                        "collection": "tasks",
                        "recordId": "t-after-revoke",
                        "body": { "title": "Should be blocked" }
                    }),
                    trigger_kind: "once".into(),
                    due_at: Some(now2 - 10),
                    deadline_at: None,
                    max_attempts: Some(3),
                    idempotency_key: "exec-upsert-revoke".into(),
                    quota_reservation_id: None,
                },
                now2,
            )
            .unwrap();
        let claimed2 = scheduler.claim_batch(&mut db, now2).unwrap();
        db.execute(
            "UPDATE data_space_members SET revoked_at = ?1 WHERE space_id = 'space-exec' AND user_id = ?2",
            params![now2, &u1],
        )
        .unwrap();
        claimed2
            .into_iter()
            .find(|j| j.job_id == revoked_job.job_id)
            .unwrap()
    };
    let rev_outcome = executor.execute(target).await;
    assert!(matches!(
        rev_outcome,
        JobOutcome::PermanentError(ref msg) if msg == "member_revoked_or_space_deleted"
    ));
}
