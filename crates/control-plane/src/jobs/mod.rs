//! Durable Job Scheduler (ADR 0026):
//! - Single-wakeup `MIN(due_at)` / `MIN(lease_until)` scheduler over `durable_jobs` + `tokio::sync::Notify` (ZERO per-app timers)
//! - Fair claim batch using `ROW_NUMBER() OVER (PARTITION BY space_id ORDER BY due_at, job_id)` per-space cap
//! - Lease expiry sweeper incrementing `fencing_token`
//! - `assert_fencing_token(tx, job_id, fencing_token)` for downstream DataSpace mutations
//! - `uncertain` terminal protection (NEVER blindly retried by lease sweeper or resume)
//! - ACL-enforced HTTP routes: `GET /api/jobs`, `POST /api/jobs`, `POST /api/jobs/{jobId}/{cancel,pause,resume}`.
pub mod executor;
#[cfg(test)]
mod tests;

pub use executor::BusinessJobExecutor;

use std::{
    future::Future,
    pin::Pin,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, RawQuery, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    sync::{Notify, watch},
    task::{JoinHandle, spawn_blocking},
};
use uuid::Uuid;

use crate::{
    ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User,
    dataspace::{canonical_json, is_safe_name, validate_json_value},
};

const MAX_JOB_BODY_BYTES: usize = 256 * 1024;
const DEFAULT_MAX_ATTEMPTS: i64 = 5;
const MAX_ALLOWED_ATTEMPTS: i64 = 20;
const DEFAULT_LEASE_MS: i64 = 30_000;
const DEFAULT_BASE_BACKOFF_MS: i64 = 1_000;
const DEFAULT_MAX_BACKOFF_MS: i64 = 60_000;
const DEFAULT_PER_SPACE_INFLIGHT: i64 = 2;
const DEFAULT_CLAIM_BATCH_SIZE: usize = 16;

// ============================================================================
// Errors
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum JobError {
    BadRequest(String),
    Unauthorized,
    Forbidden(String),
    NotFound(String),
    Conflict { code: &'static str, message: String },
    StaleFencingToken,
    Internal,
}

impl JobError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self::BadRequest(msg.into())
    }

    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self::Forbidden(msg.into())
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::NotFound(msg.into())
    }

    pub fn conflict(code: &'static str, msg: impl Into<String>) -> Self {
        Self::Conflict {
            code,
            message: msg.into(),
        }
    }
}

impl From<ApiError> for JobError {
    fn from(err: ApiError) -> Self {
        match err.0 {
            StatusCode::UNAUTHORIZED => Self::Unauthorized,
            StatusCode::FORBIDDEN => Self::Forbidden(err.1.into()),
            StatusCode::NOT_FOUND => Self::NotFound(err.1.into()),
            StatusCode::CONFLICT => Self::Conflict {
                code: "conflict",
                message: err.1.into(),
            },
            StatusCode::BAD_REQUEST => Self::BadRequest(err.1.into()),
            _ => Self::Internal,
        }
    }
}

impl From<rusqlite::Error> for JobError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Internal
    }
}

impl IntoResponse for JobError {
    fn into_response(self) -> Response {
        match self {
            Self::BadRequest(msg) => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": msg, "code": "bad_request" })),
            )
                .into_response(),
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": UNAUTHORIZED.1, "code": "unauthorized" })),
            )
                .into_response(),
            Self::Forbidden(msg) => (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": msg, "code": "forbidden" })),
            )
                .into_response(),
            Self::NotFound(msg) => (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": msg, "code": "not_found" })),
            )
                .into_response(),
            Self::Conflict { code, message } => (
                StatusCode::CONFLICT,
                Json(json!({ "error": message, "code": code })),
            )
                .into_response(),
            Self::StaleFencingToken => (
                StatusCode::CONFLICT,
                Json(json!({
                    "error": "任务租约或围栏令牌已失效，拒绝陈旧回写。",
                    "code": "stale_fencing_token",
                })),
            )
                .into_response(),
            Self::Internal => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": INTERNAL_ERROR.1, "code": "internal_error" })),
            )
                .into_response(),
        }
    }
}

impl std::fmt::Display for JobError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for JobError {}

// ============================================================================
// Core Types
// ============================================================================

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableJob {
    pub job_id: String,
    pub space_id: String,
    pub account_id: String,
    pub action: String,
    pub payload: Value,
    pub trigger_kind: String,
    pub due_at: i64,
    pub state: String,
    pub attempt: i64,
    pub max_attempts: i64,
    pub lease_owner: Option<String>,
    pub lease_until: Option<i64>,
    pub fencing_token: i64,
    pub deadline_at: Option<i64>,
    pub idempotency_key: String,
    pub quota_reservation_id: Option<String>,
    pub result: Option<Value>,
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub replayed: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnqueueJobInput {
    pub space_id: String,
    pub action: String,
    #[serde(default = "default_empty_obj")]
    pub payload: Value,
    #[serde(default = "default_trigger_kind")]
    pub trigger_kind: String,
    #[serde(default)]
    pub due_at: Option<i64>,
    #[serde(default)]
    pub deadline_at: Option<i64>,
    #[serde(default)]
    pub max_attempts: Option<i64>,
    pub idempotency_key: String,
    #[serde(default)]
    pub quota_reservation_id: Option<String>,
}

fn default_empty_obj() -> Value {
    json!({})
}

fn default_trigger_kind() -> String {
    "once".into()
}

/// Outcome returned by a `JobExecutor` when running a claimed job.
#[derive(Clone, Debug)]
pub enum JobOutcome {
    /// Completed successfully; persist `result_json` if fencing token still matches.
    Succeeded(Value),
    /// Retryable failure (will backoff & re-queue if attempts < max_attempts and before deadline).
    RetryableError(String),
    /// Permanent terminal failure (never retried).
    PermanentError(String),
    /// Mid-flight uncertain external side-effect: transitions to terminal `'uncertain'` and is NEVER blindly retried!
    Uncertain(String),
}

/// Pluggable job execution handler invoked by `JobScheduler`.
pub trait JobExecutor: Send + Sync + 'static {
    fn execute(&self, job: DurableJob) -> Pin<Box<dyn Future<Output = JobOutcome> + Send>>;
}

#[derive(Clone, Debug)]
pub struct JobSchedulerConfig {
    pub worker_id: String,
    pub lease_ms: i64,
    pub max_inflight_per_space: i64,
    pub claim_batch_size: usize,
    pub base_backoff_ms: i64,
    pub max_backoff_ms: i64,
}

impl Default for JobSchedulerConfig {
    fn default() -> Self {
        Self {
            worker_id: format!("sched-{}", Uuid::new_v4().simple()),
            lease_ms: DEFAULT_LEASE_MS,
            max_inflight_per_space: DEFAULT_PER_SPACE_INFLIGHT,
            claim_batch_size: DEFAULT_CLAIM_BATCH_SIZE,
            base_backoff_ms: DEFAULT_BASE_BACKOFF_MS,
            max_backoff_ms: DEFAULT_MAX_BACKOFF_MS,
        }
    }
}

fn read_job_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DurableJob> {
    let payload_raw: String = row.get(4)?;
    let result_raw: Option<String> = row.get(16)?;
    Ok(DurableJob {
        job_id: row.get(0)?,
        space_id: row.get(1)?,
        account_id: row.get(2)?,
        action: row.get(3)?,
        payload: serde_json::from_str(&payload_raw).unwrap_or(Value::Null),
        trigger_kind: row.get(5)?,
        due_at: row.get(6)?,
        state: row.get(7)?,
        attempt: row.get(8)?,
        max_attempts: row.get(9)?,
        lease_owner: row.get(10)?,
        lease_until: row.get(11)?,
        fencing_token: row.get(12)?,
        deadline_at: row.get(13)?,
        idempotency_key: row.get(14)?,
        quota_reservation_id: row.get(15)?,
        result: result_raw.and_then(|s| serde_json::from_str(&s).ok()),
        last_error: row.get(17)?,
        created_at: row.get(18)?,
        updated_at: row.get(19)?,
        replayed: false,
    })
}

const SELECT_JOB_COLS: &str = "job_id, space_id, account_id, action, payload_json, trigger_kind,
    due_at, state, attempt, max_attempts, lease_owner, lease_until, fencing_token,
    deadline_at, idempotency_key, quota_reservation_id, result_json, last_error,
    created_at, updated_at";

// ============================================================================
// Fencing Token Verification (Core Safety Invariant)
// ============================================================================

/// Assert inside an active SQLite write transaction that `(job_id, fencing_token)` is STILL the
/// live owner of a `'leased'` or `'running'` durable job.
///
/// Downstream DataSpace mutations (`app_records`, `app_changes`, etc.) MUST call this inside the
/// same `BEGIN IMMEDIATE` transaction before writing rows so a stale worker whose lease expired
/// (or whose job was cancelled/reclaimed) can NEVER corrupt state!
pub fn assert_fencing_token(
    tx: &Transaction<'_>,
    job_id: &str,
    fencing_token: i64,
) -> Result<(), JobError> {
    let valid: bool = tx
        .prepare_cached(
            "SELECT 1 FROM durable_jobs
             WHERE job_id = ?1 AND fencing_token = ?2 AND state IN ('leased', 'running')",
        )?
        .exists(params![job_id, fencing_token])?;
    if !valid {
        return Err(JobError::StaleFencingToken);
    }
    Ok(())
}

/// Convenience helper: execute a downstream DataSpace record upsert strictly guarded by
/// `assert_fencing_token(tx, job_id, fencing_token)` inside the same atomic SQLite transaction.
#[allow(clippy::too_many_arguments)]
pub fn upsert_dataspace_record_fenced(
    tx: &Transaction<'_>,
    job_id: &str,
    fencing_token: i64,
    space_id: &str,
    collection: &str,
    record_id: &str,
    subject_id: Option<&str>,
    body: &Value,
    actor_id: &str,
    now: i64,
) -> Result<i64, JobError> {
    assert_fencing_token(tx, job_id, fencing_token)?;
    let body_json = serde_json::to_string(body).map_err(|_| JobError::Internal)?;
    let existing: Option<(i64, Option<i64>)> = tx
        .prepare_cached(
            "SELECT revision, deleted_at FROM app_records
             WHERE space_id=?1 AND collection=?2 AND record_id=?3",
        )?
        .query_row(params![space_id, collection, record_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;
    let (next_rev, op_kind) = match existing {
        Some((rev, _)) => {
            let next = rev + 1;
            tx.execute(
                "UPDATE app_records
                 SET subject_id=?1, revision=?2, body_json=?3, updated_by=?4, updated_at=?5, deleted_at=NULL
                 WHERE space_id=?6 AND collection=?7 AND record_id=?8",
                params![subject_id, next, &body_json, actor_id, now, space_id, collection, record_id],
            )?;
            (next, "update")
        }
        None => {
            tx.execute(
                "INSERT INTO app_records(space_id, collection, record_id, subject_id, unique_key,
                 revision, body_json, updated_by, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, NULL, 1, ?5, ?6, ?7, NULL)",
                params![
                    space_id, collection, record_id, subject_id, &body_json, actor_id, now
                ],
            )?;
            (1, "insert")
        }
    };
    let head_seq: Option<i64> = tx
        .query_row(
            "UPDATE data_spaces SET head_seq = head_seq + 1, updated_at = ?1
             WHERE space_id = ?2 AND deleted_at IS NULL RETURNING head_seq",
            params![now, space_id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(seq) = head_seq {
        tx.execute(
            "INSERT INTO app_changes(space_id, seq, collection, record_id, subject_id,
             op, revision, actor_id, body_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                space_id, seq, collection, record_id, subject_id, op_kind, next_rev, actor_id,
                &body_json, now
            ],
        )?;
    }
    Ok(next_rev)
}

// ============================================================================
// Scheduler Core Operations & Single-Wakeup Loop
// ============================================================================

#[derive(Clone)]
pub struct JobScheduler {
    config: JobSchedulerConfig,
    wakeup: Arc<Notify>,
}

impl Default for JobScheduler {
    fn default() -> Self {
        Self::new(JobSchedulerConfig::default())
    }
}

impl JobScheduler {
    pub fn new(config: JobSchedulerConfig) -> Self {
        Self {
            config,
            wakeup: Arc::new(Notify::new()),
        }
    }

    pub fn config(&self) -> &JobSchedulerConfig {
        &self.config
    }

    /// Wake the single-wakeup scheduler loop immediately (called on enqueue/reschedule/resume).
    pub fn notify(&self) {
        self.wakeup.notify_one();
    }

    pub fn wakeup_handle(&self) -> Arc<Notify> {
        self.wakeup.clone()
    }

    fn compute_backoff_ms(&self, attempt: i64) -> i64 {
        let shift = (attempt.saturating_sub(1)).clamp(0, 16) as u32;
        let scaled = self
            .config
            .base_backoff_ms
            .saturating_mul(1i64.checked_shl(shift).unwrap_or(i64::MAX));
        scaled.min(self.config.max_backoff_ms)
    }

    /// Compute the single earliest wakeup timestamp across ALL queued jobs (`idx_jobs_due_queued`)
    /// and ALL leased/running leases (`idx_jobs_leased_expiry`).
    pub fn next_wakeup_at(db: &Connection) -> Result<Option<i64>, JobError> {
        let next_due: Option<i64> = db.query_row(
            "SELECT MIN(due_at) FROM durable_jobs WHERE state = 'queued'",
            [],
            |r| r.get(0),
        )?;
        let next_lease: Option<i64> = db.query_row(
            "SELECT MIN(lease_until) FROM durable_jobs WHERE state IN ('leased', 'running')",
            [],
            |r| r.get(0),
        )?;
        Ok(match (next_due, next_lease) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        })
    }

    /// Idempotent enqueue keyed by `(space_id, idempotency_key)`.
    pub fn enqueue(
        &self,
        db: &mut Connection,
        account_id: &str,
        input: &EnqueueJobInput,
        now: i64,
    ) -> Result<DurableJob, JobError> {
        validate_enqueue_input(input)?;
        let payload_json = canonical_json(&input.payload);
        let due_at = input.due_at.unwrap_or(now);
        let max_attempts = input.max_attempts.unwrap_or(DEFAULT_MAX_ATTEMPTS);

        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Option<DurableJob> = tx
            .query_row(
                &format!(
                    "SELECT {SELECT_JOB_COLS} FROM durable_jobs
                     WHERE space_id = ?1 AND idempotency_key = ?2"
                ),
                params![&input.space_id, &input.idempotency_key],
                read_job_row,
            )
            .optional()?;

        if let Some(mut prior) = existing {
            let prior_payload_canon = canonical_json(&prior.payload);
            if prior.action != input.action
                || prior_payload_canon != payload_json
                || prior.trigger_kind != input.trigger_kind
                || prior.account_id != account_id
            {
                return Err(JobError::conflict(
                    "idempotency_key_conflict",
                    "同一幂等键已用于不同的任务参数。",
                ));
            }
            tx.commit()?;
            prior.replayed = true;
            return Ok(prior);
        }

        let job_id = Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO durable_jobs(
                job_id, space_id, account_id, action, payload_json, trigger_kind,
                due_at, state, attempt, max_attempts, lease_owner, lease_until,
                fencing_token, deadline_at, idempotency_key, quota_reservation_id,
                result_json, last_error, created_at, updated_at
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,'queued',0,?8,NULL,NULL,0,?9,?10,?11,NULL,NULL,?12,?12)",
            params![
                &job_id,
                &input.space_id,
                account_id,
                &input.action,
                &payload_json,
                &input.trigger_kind,
                due_at,
                max_attempts,
                input.deadline_at,
                &input.idempotency_key,
                &input.quota_reservation_id,
                now,
            ],
        )?;
        let created = tx.query_row(
            &format!("SELECT {SELECT_JOB_COLS} FROM durable_jobs WHERE job_id = ?1"),
            [&job_id],
            read_job_row,
        )?;
        tx.commit()?;
        self.notify();
        Ok(created)
    }

    /// Sweep expired leases (`state IN ('leased', 'running') AND lease_until <= now`),
    /// atomically incrementing `fencing_token` so stale workers cannot commit!
    /// NEVER touches `'uncertain'` rows (terminal protection).
    pub fn sweep_expired_leases(&self, db: &mut Connection, now: i64) -> Result<usize, JobError> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;

        // Fail queued jobs whose deadline has already passed.
        tx.execute(
            "UPDATE durable_jobs
             SET state = 'failed', last_error = 'deadline_exceeded', updated_at = ?1
             WHERE state = 'queued' AND deadline_at IS NOT NULL AND deadline_at <= ?1",
            [now],
        )?;

        let expired: Vec<(String, i64, i64, Option<i64>)> = {
            let mut stmt = tx.prepare(
                "SELECT job_id, attempt, max_attempts, deadline_at
                 FROM durable_jobs
                 WHERE state IN ('leased', 'running') AND lease_until <= ?1",
            )?;
            stmt.query_map([now], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };

        let mut swept = 0usize;
        for (job_id, attempt, max_attempts, deadline_at) in expired {
            let past_deadline = deadline_at.is_some_and(|d| d <= now);
            let exhausted = attempt >= max_attempts;
            if past_deadline || exhausted {
                let reason = if past_deadline {
                    "deadline_exceeded"
                } else {
                    "lease_expired_max_attempts"
                };
                swept += tx.execute(
                    "UPDATE durable_jobs
                     SET state = 'failed',
                         lease_owner = NULL,
                         lease_until = NULL,
                         fencing_token = fencing_token + 1,
                         last_error = ?1,
                         updated_at = ?2
                     WHERE job_id = ?3 AND state IN ('leased', 'running')",
                    params![reason, now, &job_id],
                )?;
            } else {
                let next_due = now.saturating_add(self.compute_backoff_ms(attempt));
                swept += tx.execute(
                    "UPDATE durable_jobs
                     SET state = 'queued',
                         due_at = ?1,
                         lease_owner = NULL,
                         lease_until = NULL,
                         fencing_token = fencing_token + 1,
                         last_error = 'lease_expired',
                         updated_at = ?2
                     WHERE job_id = ?3 AND state IN ('leased', 'running')",
                    params![next_due, now, &job_id],
                )?;
            }
        }
        tx.commit()?;
        if swept > 0 {
            self.notify();
        }
        Ok(swept)
    }

    /// Fairly claim up to `claim_batch_size` due jobs using `ROW_NUMBER() OVER (PARTITION BY space_id ORDER BY due_at, job_id)`
    /// while strictly enforcing `max_inflight_per_space`.
    pub fn claim_batch(&self, db: &mut Connection, now: i64) -> Result<Vec<DurableJob>, JobError> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let candidate_ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "WITH inflight AS (
                    SELECT space_id, COUNT(*) AS cnt
                    FROM durable_jobs
                    WHERE state IN ('leased', 'running')
                    GROUP BY space_id
                 ),
                 ranked AS (
                    SELECT j.job_id,
                           j.due_at,
                           ROW_NUMBER() OVER (PARTITION BY j.space_id ORDER BY j.due_at ASC, j.job_id ASC) AS rn,
                           COALESCE(i.cnt, 0) AS current_inflight
                    FROM durable_jobs j
                    LEFT JOIN inflight i ON i.space_id = j.space_id
                    WHERE j.state = 'queued'
                      AND j.due_at <= ?1
                      AND (j.deadline_at IS NULL OR j.deadline_at > ?1)
                 )
                 SELECT job_id FROM ranked
                 WHERE current_inflight + rn <= ?2
                 ORDER BY rn ASC, due_at ASC, job_id ASC
                 LIMIT ?3",
            )?;
            stmt.query_map(
                params![
                    now,
                    self.config.max_inflight_per_space,
                    self.config.claim_batch_size as i64
                ],
                |r| r.get(0),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?
        };

        let lease_until = now.saturating_add(self.config.lease_ms);
        let mut claimed = Vec::with_capacity(candidate_ids.len());
        for job_id in candidate_ids {
            let changed = tx.execute(
                "UPDATE durable_jobs
                 SET state = 'leased',
                     attempt = attempt + 1,
                     lease_owner = ?1,
                     lease_until = ?2,
                     fencing_token = fencing_token + 1,
                     updated_at = ?3
                 WHERE job_id = ?4 AND state = 'queued'",
                params![&self.config.worker_id, lease_until, now, &job_id],
            )?;
            if changed == 1 {
                let row = tx.query_row(
                    &format!("SELECT {SELECT_JOB_COLS} FROM durable_jobs WHERE job_id = ?1"),
                    [&job_id],
                    read_job_row,
                )?;
                claimed.push(row);
            }
        }
        tx.commit()?;
        Ok(claimed)
    }

    /// Transition a leased job to `'running'` guarded by `fencing_token`.
    pub fn mark_running(
        &self,
        db: &mut Connection,
        job_id: &str,
        fencing_token: i64,
        now: i64,
    ) -> Result<(), JobError> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        assert_fencing_token(&tx, job_id, fencing_token)?;
        let changed = tx.execute(
            "UPDATE durable_jobs SET state = 'running', updated_at = ?1
             WHERE job_id = ?2 AND fencing_token = ?3 AND state = 'leased'",
            params![now, job_id, fencing_token],
        )?;
        if changed == 0 {
            return Err(JobError::StaleFencingToken);
        }
        tx.commit()?;
        Ok(())
    }

    /// Renew an active lease guarded by `fencing_token`.
    pub fn extend_lease(
        &self,
        db: &mut Connection,
        job_id: &str,
        fencing_token: i64,
        now: i64,
    ) -> Result<i64, JobError> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        assert_fencing_token(&tx, job_id, fencing_token)?;
        let new_until = now.saturating_add(self.config.lease_ms);
        let changed = tx.execute(
            "UPDATE durable_jobs SET lease_until = ?1, updated_at = ?2
             WHERE job_id = ?3 AND fencing_token = ?4 AND state IN ('leased', 'running')",
            params![new_until, now, job_id, fencing_token],
        )?;
        if changed == 0 {
            return Err(JobError::StaleFencingToken);
        }
        tx.commit()?;
        Ok(new_until)
    }

    /// Commit job completion (`JobOutcome`) guarded by `fencing_token`!
    pub fn finish_job(
        &self,
        db: &mut Connection,
        job_id: &str,
        fencing_token: i64,
        outcome: JobOutcome,
        now: i64,
    ) -> Result<(), JobError> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        assert_fencing_token(&tx, job_id, fencing_token)?;

        let (attempt, max_attempts, deadline_at): (i64, i64, Option<i64>) = tx.query_row(
            "SELECT attempt, max_attempts, deadline_at FROM durable_jobs WHERE job_id = ?1",
            [job_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;

        let changed = match outcome {
            JobOutcome::Succeeded(result) => {
                let result_json = serde_json::to_string(&result).map_err(|_| JobError::Internal)?;
                tx.execute(
                    "UPDATE durable_jobs
                     SET state = 'succeeded', lease_owner = NULL, lease_until = NULL,
                         result_json = ?1, last_error = NULL, updated_at = ?2
                     WHERE job_id = ?3 AND fencing_token = ?4 AND state IN ('leased', 'running')",
                    params![result_json, now, job_id, fencing_token],
                )?
            }
            JobOutcome::RetryableError(err) => {
                let past_deadline = deadline_at.is_some_and(|d| d <= now);
                if attempt >= max_attempts || past_deadline {
                    tx.execute(
                        "UPDATE durable_jobs
                         SET state = 'failed', lease_owner = NULL, lease_until = NULL,
                             last_error = ?1, updated_at = ?2
                         WHERE job_id = ?3 AND fencing_token = ?4 AND state IN ('leased', 'running')",
                        params![err, now, job_id, fencing_token],
                    )?
                } else {
                    let next_due = now.saturating_add(self.compute_backoff_ms(attempt));
                    tx.execute(
                        "UPDATE durable_jobs
                         SET state = 'queued', due_at = ?1, lease_owner = NULL, lease_until = NULL,
                             last_error = ?2, updated_at = ?3
                         WHERE job_id = ?4 AND fencing_token = ?5 AND state IN ('leased', 'running')",
                        params![next_due, err, now, job_id, fencing_token],
                    )?
                }
            }
            JobOutcome::PermanentError(err) => tx.execute(
                "UPDATE durable_jobs
                 SET state = 'failed', lease_owner = NULL, lease_until = NULL,
                     last_error = ?1, updated_at = ?2
                 WHERE job_id = ?3 AND fencing_token = ?4 AND state IN ('leased', 'running')",
                params![err, now, job_id, fencing_token],
            )?,
            JobOutcome::Uncertain(reason) => tx.execute(
                "UPDATE durable_jobs
                 SET state = 'uncertain', lease_owner = NULL, lease_until = NULL,
                     fencing_token = fencing_token + 1, last_error = ?1, updated_at = ?2
                 WHERE job_id = ?3 AND fencing_token = ?4 AND state IN ('leased', 'running')",
                params![reason, now, job_id, fencing_token],
            )?,
        };
        if changed == 0 {
            return Err(JobError::StaleFencingToken);
        }
        tx.commit()?;
        self.notify();
        Ok(())
    }

    /// Spawn the single-wakeup background scheduler loop.
    /// Zero per-app timers: sleeps until `MIN(due_at, lease_until)` or `self.wakeup.notified()`.
    #[allow(private_interfaces)]
    pub fn spawn(
        self: &Arc<Self>,
        state: Snapshot,
        executor: Arc<dyn JobExecutor>,
        mut shutdown: watch::Receiver<bool>,
    ) -> JoinHandle<()> {
        let scheduler = self.clone();
        tokio::spawn(async move {
            loop {
                if *shutdown.borrow() {
                    return;
                }
                let st_step = state.clone();
                let sched_step = scheduler.clone();
                let step = spawn_blocking(
                    move || -> Result<(Vec<DurableJob>, Option<i64>), JobError> {
                        let mut db = st_step.write_connection()?;
                        let now = now_ms();
                        sched_step.sweep_expired_leases(&mut db, now)?;
                        let claimed = sched_step.claim_batch(&mut db, now)?;
                        let next_wake = Self::next_wakeup_at(&db)?;
                        Ok((claimed, next_wake))
                    },
                )
                .await;

                let (claimed, next_wake) = match step {
                    Ok(Ok(pair)) => pair,
                    _ => {
                        tokio::select! {
                            _ = shutdown.changed() => if *shutdown.borrow() { return; },
                            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
                        }
                        continue;
                    }
                };

                for job in claimed {
                    let st_job = state.clone();
                    let sched_job = scheduler.clone();
                    let exec_job = executor.clone();
                    tokio::spawn(async move {
                        let job_id = job.job_id.clone();
                        let token = job.fencing_token;
                        let st_run = st_job.clone();
                        let sched_run = sched_job.clone();
                        let job_id_run = job_id.clone();
                        let marked = spawn_blocking(move || {
                            let mut db = st_run.write_connection()?;
                            sched_run.mark_running(&mut db, &job_id_run, token, now_ms())
                        })
                        .await;
                        if !matches!(marked, Ok(Ok(()))) {
                            return;
                        }
                        let outcome = exec_job.execute(job).await;
                        let st_fin = st_job.clone();
                        let sched_fin = sched_job.clone();
                        let _ = spawn_blocking(move || {
                            let mut db = st_fin.write_connection()?;
                            sched_fin.finish_job(&mut db, &job_id, token, outcome, now_ms())
                        })
                        .await;
                    });
                }

                // Single-wakeup wait: sleep ONLY until earliest due/lease timestamp, or indefinitely if idle!
                match next_wake {
                    Some(wake_ms) => {
                        let delay_ms = wake_ms.saturating_sub(now_ms());
                        if delay_ms <= 0 {
                            tokio::task::yield_now().await;
                            continue;
                        }
                        tokio::select! {
                            _ = shutdown.changed() => if *shutdown.borrow() { return; },
                            _ = scheduler.wakeup.notified() => {}
                            _ = tokio::time::sleep(Duration::from_millis(delay_ms as u64)) => {}
                        }
                    }
                    None => {
                        tokio::select! {
                            _ = shutdown.changed() => if *shutdown.borrow() { return; },
                            _ = scheduler.wakeup.notified() => {}
                        }
                    }
                }
            }
        })
    }
}

// ============================================================================
// Input Validation & ACL Helpers
// ============================================================================

fn validate_enqueue_input(input: &EnqueueJobInput) -> Result<(), JobError> {
    if !is_safe_name(&input.space_id, 160) {
        return Err(JobError::bad_request("spaceId 无效"));
    }
    if !is_safe_name(&input.action, 128) {
        return Err(JobError::bad_request("action 无效"));
    }
    if !is_safe_name(&input.idempotency_key, 160) {
        return Err(JobError::bad_request("idempotencyKey 无效"));
    }
    if !matches!(
        input.trigger_kind.as_str(),
        "once" | "interval" | "cron" | "condition" | "delivery"
    ) {
        return Err(JobError::bad_request("triggerKind 不受支持"));
    }
    if let Some(m) = input.max_attempts
        && !(1..=MAX_ALLOWED_ATTEMPTS).contains(&m)
    {
        return Err(JobError::bad_request("maxAttempts 必须在 1 到 20 之间"));
    }
    if let (Some(due), Some(deadline)) = (input.due_at, input.deadline_at)
        && deadline <= due
    {
        return Err(JobError::bad_request("deadlineAt 必须晚于 dueAt"));
    }
    validate_json_value(&input.payload, 0).map_err(|e| JobError::bad_request(e.message))?;
    Ok(())
}

fn verify_live_session(
    db: &Connection,
    state: &Snapshot,
    user: &User,
    session: &AuthSession,
) -> Result<User, JobError> {
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(JobError::Unauthorized);
    }
    let row: Option<(String, String, String)> = db
        .query_row(
            "SELECT u.name, u.email, CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END
             FROM auth_session s JOIN auth_user u ON u.id=s.userId
             WHERE s.id=?1 AND s.userId=?2 AND julianday(s.expiresAt)>julianday('now')",
            params![&session.session_id, &user.id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((name, email, role)) = row else {
        return Err(JobError::Unauthorized);
    };
    Ok(User {
        id: user.id.clone(),
        name,
        email,
        role,
    })
}

/// Verify caller has read or write permission on `space_id`.
/// - If `space_id` exists in `data_spaces`: requires active row in `data_space_members` (`revoked_at IS NULL`)
///   with `role IN ('owner', 'editor')` for writes.
/// - If `space_id` is `personal:<uid>`: only `<uid>` (or admin for read/cancel).
/// - Otherwise returns `403 Forbidden`.
fn authorize_space(
    db: &Connection,
    user: &User,
    space_id: &str,
    write: bool,
) -> Result<(), JobError> {
    if let Some(owner_uid) = space_id.strip_prefix("personal:") {
        if owner_uid == user.id || (!write && user.role == "admin") {
            return Ok(());
        }
        return Err(JobError::forbidden("无权访问该空间的持久任务"));
    }
    let space_exists: bool = db
        .prepare_cached("SELECT 1 FROM data_spaces WHERE space_id = ?1 AND deleted_at IS NULL")?
        .exists([space_id])?;
    if !space_exists {
        return Err(JobError::forbidden("数据空间不存在或无权访问"));
    }
    let role: Option<String> = db
        .query_row(
            "SELECT role FROM data_space_members
             WHERE space_id = ?1 AND user_id = ?2 AND revoked_at IS NULL",
            params![space_id, &user.id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(role) = role else {
        return Err(JobError::forbidden("无权访问该空间的持久任务"));
    };
    if write && !matches!(role.as_str(), "owner" | "editor") {
        return Err(JobError::forbidden("只读成员无权创建或修改持久任务"));
    }
    Ok(())
}

/// Verify caller can control (cancel/pause/resume) a job: job owner (`account_id`), space owner, or instance admin.
fn authorize_job_control(db: &Connection, user: &User, job: &DurableJob) -> Result<(), JobError> {
    if user.role == "admin" || job.account_id == user.id {
        return Ok(());
    }
    let is_space_owner: bool = db
        .prepare_cached(
            "SELECT 1 FROM data_space_members
             WHERE space_id = ?1 AND user_id = ?2 AND role = 'owner' AND revoked_at IS NULL",
        )?
        .exists(params![&job.space_id, &user.id])?;
    if is_space_owner {
        return Ok(());
    }
    Err(JobError::forbidden(
        "仅任务发起人、空间拥有者或管理员可操作该任务",
    ))
}

// ============================================================================
// HTTP Routes (`/api/jobs*`)
// ============================================================================

async fn list_jobs(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    RawQuery(query): RawQuery,
) -> Result<Json<Value>, JobError> {
    let mut space_id: Option<String> = None;
    let mut state_filter: Option<String> = None;
    let mut limit: i64 = 50;
    for (k, v) in form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes()) {
        match k.as_ref() {
            "spaceId" if !v.is_empty() => space_id = Some(v.into_owned()),
            "state" if !v.is_empty() => state_filter = Some(v.into_owned()),
            "limit" => {
                limit = v
                    .parse::<i64>()
                    .ok()
                    .filter(|&n| (1..=200).contains(&n))
                    .ok_or_else(|| JobError::bad_request("limit 参数必须在 1 到 200 之间"))?;
            }
            _ => {}
        }
    }

    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    let jobs = spawn_blocking(move || -> Result<Vec<DurableJob>, JobError> {
        let db = st.read_connection()?;
        let live = verify_live_session(&db, &st, &u, &s)?;
        if let Some(ref sid) = space_id {
            authorize_space(&db, &live, sid, false)?;
            let mut stmt = db.prepare(&format!(
                "SELECT {SELECT_JOB_COLS} FROM durable_jobs
                 WHERE space_id = ?1 AND (?2 IS NULL OR state = ?2)
                 ORDER BY created_at DESC, job_id DESC LIMIT ?3"
            ))?;
            let rows = stmt
                .query_map(params![sid, &state_filter, limit], read_job_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            return Ok(rows);
        }

        // Scoped strictly to caller's own jobs or spaces where caller is an active member.
        let mut stmt = db.prepare(&format!(
            "SELECT {SELECT_JOB_COLS} FROM durable_jobs j
             WHERE (j.account_id = ?1
                    OR EXISTS (SELECT 1 FROM data_space_members m
                               WHERE m.space_id = j.space_id AND m.user_id = ?1 AND m.revoked_at IS NULL))
               AND (?2 IS NULL OR j.state = ?2)
             ORDER BY j.created_at DESC, j.job_id DESC LIMIT ?3"
        ))?;
        let rows = stmt
            .query_map(params![&live.id, &state_filter, limit], read_job_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })
    .await
    .map_err(|_| JobError::Internal)??;

    Ok(Json(json!({ "jobs": jobs })))
}

async fn create_job(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    scheduler: Option<Extension<Arc<JobScheduler>>>,
    body: Bytes,
) -> Result<Json<DurableJob>, JobError> {
    let input: EnqueueJobInput =
        serde_json::from_slice(&body).map_err(|_| JobError::bad_request("任务参数格式有误"))?;
    validate_enqueue_input(&input)?;
    let sched = scheduler
        .map(|Extension(s)| s)
        .unwrap_or_else(|| Arc::new(JobScheduler::default()));

    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    let job = spawn_blocking(move || -> Result<DurableJob, JobError> {
        let mut db = st.write_connection()?;
        let live = verify_live_session(&db, &st, &u, &s)?;
        authorize_space(&db, &live, &input.space_id, true)?;
        sched.enqueue(&mut db, &live.id, &input, now_ms())
    })
    .await
    .map_err(|_| JobError::Internal)??;

    Ok(Json(job))
}

async fn control_job(
    state: Snapshot,
    user: User,
    session: AuthSession,
    job_id: String,
    action: &'static str,
    scheduler: Option<Extension<Arc<JobScheduler>>>,
) -> Result<Json<DurableJob>, JobError> {
    let sched = scheduler
        .map(|Extension(s)| s)
        .unwrap_or_else(|| Arc::new(JobScheduler::default()));

    let updated = spawn_blocking(move || -> Result<DurableJob, JobError> {
        let mut db = state.write_connection()?;
        let live = verify_live_session(&db, &state, &user, &session)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let job: DurableJob = tx
            .query_row(
                &format!("SELECT {SELECT_JOB_COLS} FROM durable_jobs WHERE job_id = ?1"),
                [&job_id],
                read_job_row,
            )
            .optional()?
            .ok_or_else(|| JobError::not_found("任务不存在"))?;
        authorize_job_control(&tx, &live, &job)?;

        let now = now_ms();
        match action {
            "cancel" => match job.state.as_str() {
                "cancelled" => {
                    tx.commit()?;
                    return Ok(job);
                }
                "queued" | "paused" | "leased" | "running" => {
                    tx.execute(
                        "UPDATE durable_jobs
                         SET state = 'cancelled',
                             lease_owner = NULL,
                             lease_until = NULL,
                             fencing_token = fencing_token + 1,
                             updated_at = ?1
                         WHERE job_id = ?2",
                        params![now, &job_id],
                    )?;
                }
                _ => {
                    return Err(JobError::conflict(
                        "invalid_state_transition",
                        "已结束或待核对的任务无法取消。",
                    ));
                }
            },
            "pause" => match job.state.as_str() {
                "paused" => {
                    tx.commit()?;
                    return Ok(job);
                }
                "queued" => {
                    tx.execute(
                        "UPDATE durable_jobs SET state = 'paused', updated_at = ?1 WHERE job_id = ?2",
                        params![now, &job_id],
                    )?;
                }
                _ => {
                    return Err(JobError::conflict(
                        "invalid_state_transition",
                        "仅排队中的任务可以暂停。",
                    ));
                }
            },
            "resume" => match job.state.as_str() {
                "queued" => {
                    tx.commit()?;
                    return Ok(job);
                }
                "paused" => {
                    tx.execute(
                        "UPDATE durable_jobs SET state = 'queued', updated_at = ?1 WHERE job_id = ?2",
                        params![now, &job_id],
                    )?;
                }
                "uncertain" => {
                    return Err(JobError::conflict(
                        "uncertain_job_protected",
                        "任务处于不确定状态，禁止盲目重试，请先人工核对外部副作用。",
                    ));
                }
                _ => {
                    return Err(JobError::conflict(
                        "invalid_state_transition",
                        "仅已暂停的任务可以恢复。",
                    ));
                }
            },
            _ => return Err(JobError::Internal),
        }

        let updated = tx.query_row(
            &format!("SELECT {SELECT_JOB_COLS} FROM durable_jobs WHERE job_id = ?1"),
            [&job_id],
            read_job_row,
        )?;
        tx.commit()?;
        if action == "resume" {
            sched.notify();
        }
        Ok(updated)
    })
    .await
    .map_err(|_| JobError::Internal)??;

    Ok(Json(updated))
}

async fn cancel_job_handler(
    State(state): State<Snapshot>,
    Path(job_id): Path<String>,
    user: User,
    Extension(session): Extension<AuthSession>,
    scheduler: Option<Extension<Arc<JobScheduler>>>,
) -> Result<Json<DurableJob>, JobError> {
    control_job(state, user, session, job_id, "cancel", scheduler).await
}

async fn pause_job_handler(
    State(state): State<Snapshot>,
    Path(job_id): Path<String>,
    user: User,
    Extension(session): Extension<AuthSession>,
    scheduler: Option<Extension<Arc<JobScheduler>>>,
) -> Result<Json<DurableJob>, JobError> {
    control_job(state, user, session, job_id, "pause", scheduler).await
}

async fn resume_job_handler(
    State(state): State<Snapshot>,
    Path(job_id): Path<String>,
    user: User,
    Extension(session): Extension<AuthSession>,
    scheduler: Option<Extension<Arc<JobScheduler>>>,
) -> Result<Json<DurableJob>, JobError> {
    control_job(state, user, session, job_id, "resume", scheduler).await
}

/// Mount all Durable Job routes onto `Router<Snapshot>`.
#[allow(dead_code)]
pub(crate) fn router() -> Router<Snapshot> {
    Router::new()
        .route("/api/jobs", get(list_jobs).post(create_job))
        .route("/api/jobs/{jobId}/cancel", post(cancel_job_handler))
        .route("/api/jobs/{jobId}/pause", post(pause_job_handler))
        .route("/api/jobs/{jobId}/resume", post(resume_job_handler))
        .layer(DefaultBodyLimit::max(MAX_JOB_BODY_BYTES))
}

/// Mount all Durable Job routes wired to a shared `JobScheduler` instance (for live wakeup notifications).
#[allow(dead_code)]
pub(crate) fn router_with_scheduler(scheduler: Arc<JobScheduler>) -> Router<Snapshot> {
    router().layer(Extension(scheduler))
}
