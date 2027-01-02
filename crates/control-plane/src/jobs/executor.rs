//! Fenced, pluggable `BusinessJobExecutor` replacing the legacy no-op `DefaultJobExecutor`.
//!
//! Every built-in action validates `assert_fencing_token(tx, job_id, fencing_token)` inside a
//! `BEGIN IMMEDIATE` transaction before mutating state or succeeding, and unknown actions fail
//! permanently instead of silently reporting `ok: true`.
use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, RwLock},
};

use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use tokio::task::spawn_blocking;

use super::{
    DurableJob, JobError, JobExecutor, JobOutcome, assert_fencing_token, now_ms,
    upsert_dataspace_record_fenced,
};
use crate::{
    Snapshot,
    dataspace::{SpaceHint, SpaceNotifier, is_safe_name, notify_auth_change, validate_json_value},
};

pub(crate) type JobActionHandler = Arc<
    dyn Fn(
            Snapshot,
            Arc<SpaceNotifier>,
            DurableJob,
        ) -> Pin<Box<dyn Future<Output = JobOutcome> + Send>>
        + Send
        + Sync,
>;

/// Production `JobExecutor` backed by SQLite fencing verification and pluggable domain handlers.
pub struct BusinessJobExecutor {
    state: Snapshot,
    notifier: Arc<SpaceNotifier>,
    handlers: RwLock<HashMap<String, JobActionHandler>>,
}

impl BusinessJobExecutor {
    pub(crate) fn new(state: Snapshot, notifier: Arc<SpaceNotifier>) -> Self {
        Self {
            state,
            notifier,
            handlers: RwLock::new(HashMap::new()),
        }
    }

    /// Register a custom domain action handler (e.g., Phase 2 dynamic rules or Phase 3 backfills).
    #[allow(dead_code)]
    pub(crate) fn register(&self, action: impl Into<String>, handler: JobActionHandler) {
        if let Ok(mut map) = self.handlers.write() {
            map.insert(action.into(), handler);
        }
    }

    fn custom_handler(&self, action: &str) -> Option<JobActionHandler> {
        self.handlers
            .read()
            .ok()
            .and_then(|map| map.get(action).cloned())
    }
}

impl JobExecutor for BusinessJobExecutor {
    fn execute(&self, job: DurableJob) -> Pin<Box<dyn Future<Output = JobOutcome> + Send>> {
        if let Some(handler) = self.custom_handler(&job.action) {
            return handler(self.state.clone(), self.notifier.clone(), job);
        }
        let state = self.state.clone();
        let notifier = self.notifier.clone();
        Box::pin(async move {
            match job.action.as_str() {
                "dataspace.upsert" => run_dataspace_upsert(state, notifier, job).await,
                "dataspace.notify" | "reminder.deliver" => {
                    run_dataspace_notify(state, notifier, job).await
                }
                "noop.ping" => run_noop_ping(state, job).await,
                other => JobOutcome::PermanentError(format!("unsupported_job_action:{other}")),
            }
        })
    }
}

async fn run_noop_ping(state: Snapshot, job: DurableJob) -> JobOutcome {
    let job_id = job.job_id.clone();
    let token = job.fencing_token;
    let action = job.action.clone();
    let res = spawn_blocking(move || -> Result<(), JobError> {
        let mut db = state.write_connection().map_err(|_| JobError::Internal)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        assert_fencing_token(&tx, &job_id, token)?;
        tx.commit()?;
        Ok(())
    })
    .await;

    match res {
        Ok(Ok(())) => JobOutcome::Succeeded(json!({
            "jobId": job.job_id,
            "action": action,
            "fencingToken": token,
            "ok": true,
        })),
        Ok(Err(JobError::StaleFencingToken)) => {
            JobOutcome::PermanentError("stale_fencing_token".into())
        }
        Ok(Err(err)) => JobOutcome::RetryableError(format!("noop_ping_failed:{err}")),
        Err(_) => JobOutcome::RetryableError("noop_ping_join_error".into()),
    }
}

async fn run_dataspace_upsert(
    state: Snapshot,
    notifier: Arc<SpaceNotifier>,
    job: DurableJob,
) -> JobOutcome {
    let collection = match job
        .payload
        .get("collection")
        .and_then(Value::as_str)
        .filter(|s| is_safe_name(s, 128))
    {
        Some(v) => v.to_owned(),
        None => return JobOutcome::PermanentError("invalid_payload:missing_collection".into()),
    };
    let record_id = match job
        .payload
        .get("recordId")
        .and_then(Value::as_str)
        .filter(|s| is_safe_name(s, 256))
    {
        Some(v) => v.to_owned(),
        None => return JobOutcome::PermanentError("invalid_payload:missing_recordId".into()),
    };
    let body = match job.payload.get("body") {
        Some(v) => {
            if validate_json_value(v, 0).is_err() {
                return JobOutcome::PermanentError("invalid_payload:invalid_body".into());
            }
            v.clone()
        }
        None => return JobOutcome::PermanentError("invalid_payload:missing_body".into()),
    };
    let requested_subject = match job.payload.get("subjectId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if is_safe_name(s, 128) => Some(s.clone()),
        _ => return JobOutcome::PermanentError("invalid_payload:invalid_subjectId".into()),
    };

    let job_id = job.job_id.clone();
    let fencing_token = job.fencing_token;
    let space_id = job.space_id.clone();
    let account_id = job.account_id.clone();

    let res = spawn_blocking(move || -> Result<(i64, i64, Option<String>), JobError> {
        let mut db = state.write_connection().map_err(|_| JobError::Internal)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;

        // Always verify live fencing token first inside the write transaction.
        assert_fencing_token(&tx, &job_id, fencing_token)?;

        // Re-verify live DataSpace & actor authorization before mutating any record.
        let member: Option<(String, Option<String>)> = tx
            .prepare_cached(
                "SELECT m.role, m.subject_id
                 FROM data_space_members m
                 JOIN data_spaces s ON s.space_id = m.space_id
                 WHERE m.space_id = ?1 AND m.user_id = ?2
                   AND m.revoked_at IS NULL AND s.deleted_at IS NULL",
            )?
            .query_row(params![&space_id, &account_id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;

        let Some((role, member_subject)) = member else {
            return Err(JobError::Forbidden(
                "member_revoked_or_space_deleted".into(),
            ));
        };
        if !matches!(role.as_str(), "owner" | "editor") {
            return Err(JobError::Forbidden("forbidden_viewer".into()));
        }

        // Subject-scoped members may only write records scoped to their own subject.
        let effective_subject = match (&member_subject, requested_subject) {
            (Some(ms), Some(req)) if ms != &req => {
                return Err(JobError::Forbidden("subject_scope_violation".into()));
            }
            (Some(ms), _) => Some(ms.clone()),
            (None, req) => req,
        };

        let now = now_ms();
        let next_rev = upsert_dataspace_record_fenced(
            &tx,
            &job_id,
            fencing_token,
            &space_id,
            &collection,
            &record_id,
            effective_subject.as_deref(),
            &body,
            &account_id,
            now,
        )?;

        let head_seq: i64 = tx
            .prepare_cached("SELECT head_seq FROM data_spaces WHERE space_id = ?1")?
            .query_row([&space_id], |r| r.get(0))?;

        let _ = notify_auth_change(&tx, &account_id, "dataSpace", &space_id);
        tx.commit()?;
        Ok((next_rev, head_seq, effective_subject))
    })
    .await;

    match res {
        Ok(Ok((revision, head_seq, effective_subject))) => {
            notifier.publish(SpaceHint {
                space_id: job.space_id.clone(),
                head_seq,
                subject_id: effective_subject,
                kind: "dataSpace".into(),
            });
            JobOutcome::Succeeded(json!({
                "jobId": job.job_id,
                "action": job.action,
                "spaceId": job.space_id,
                "revision": revision,
                "headSeq": head_seq,
                "fencingToken": job.fencing_token,
                "ok": true,
            }))
        }
        Ok(Err(JobError::StaleFencingToken)) => {
            JobOutcome::PermanentError("stale_fencing_token".into())
        }
        Ok(Err(JobError::Forbidden(msg))) => JobOutcome::PermanentError(msg),
        Ok(Err(err)) => JobOutcome::RetryableError(format!("dataspace_upsert_failed:{err}")),
        Err(_) => JobOutcome::RetryableError("dataspace_upsert_join_error".into()),
    }
}

async fn run_dataspace_notify(
    state: Snapshot,
    notifier: Arc<SpaceNotifier>,
    job: DurableJob,
) -> JobOutcome {
    let target_user = job
        .payload
        .get("targetUserId")
        .and_then(Value::as_str)
        .filter(|s| is_safe_name(s, 128))
        .unwrap_or(&job.account_id)
        .to_owned();
    let job_id = job.job_id.clone();
    let fencing_token = job.fencing_token;
    let space_id = job.space_id.clone();
    let account_id = job.account_id.clone();

    let res = spawn_blocking(move || -> Result<(i64, Option<String>), JobError> {
        let mut db = state.write_connection().map_err(|_| JobError::Internal)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;

        assert_fencing_token(&tx, &job_id, fencing_token)?;

        let member: Option<(i64, Option<String>)> = tx
            .prepare_cached(
                "SELECT s.head_seq, m.subject_id
                 FROM data_space_members m
                 JOIN data_spaces s ON s.space_id = m.space_id
                 WHERE m.space_id = ?1 AND m.user_id = ?2
                   AND m.revoked_at IS NULL AND s.deleted_at IS NULL",
            )?
            .query_row(params![&space_id, &account_id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;
        let Some((head_seq, subject_id)) = member else {
            return Err(JobError::Forbidden(
                "member_revoked_or_space_deleted".into(),
            ));
        };

        // If targeting another user in the space, ensure target is also an active member.
        if target_user != account_id {
            let target_active: bool = tx
                .prepare_cached(
                    "SELECT 1 FROM data_space_members
                     WHERE space_id = ?1 AND user_id = ?2 AND revoked_at IS NULL",
                )?
                .exists(params![&space_id, &target_user])?;
            if !target_active {
                return Err(JobError::Forbidden("target_member_not_active".into()));
            }
        }

        notify_auth_change(&tx, &target_user, "durableJob", &job_id)?;
        tx.commit()?;
        Ok((head_seq, subject_id))
    })
    .await;

    match res {
        Ok(Ok((head_seq, subject_id))) => {
            notifier.publish(SpaceHint {
                space_id: job.space_id.clone(),
                head_seq,
                subject_id,
                kind: "durableJob".into(),
            });
            JobOutcome::Succeeded(json!({
                "jobId": job.job_id,
                "action": job.action,
                "delivered": true,
                "fencingToken": job.fencing_token,
                "ok": true,
            }))
        }
        Ok(Err(JobError::StaleFencingToken)) => {
            JobOutcome::PermanentError("stale_fencing_token".into())
        }
        Ok(Err(JobError::Forbidden(msg))) => JobOutcome::PermanentError(msg),
        Ok(Err(err)) => JobOutcome::RetryableError(format!("notify_failed:{err}")),
        Err(_) => JobOutcome::RetryableError("notify_join_error".into()),
    }
}
