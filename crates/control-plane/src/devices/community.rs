//! Community execution devices (ADR 0024): independent revocable credentials, pairing,
//! ticket availability job leasing, receipts, and admin management.
//! Exact parity with `packages/devices/{community,community-registry,community-queue}.ts`,
//! `packages/contracts/community-device.ts`, and `packages/devices/tests/community.jsonl`.
use std::{
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode, header},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{sync::Notify, task::spawn_blocking};
use uuid::Uuid;

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};

pub const TICKET_AGENT_ID: &str = "agent:events";
pub const TICKET_TOOL: &str = "ticket_availability";
pub const TICKET_DATA: &str = "public_event";

const BODY_LIMIT: usize = 4096;
const PAIR_TTL_MS: i64 = 600_000;
const LEASE_TTL_MS: i64 = 30_000;
const ONLINE_WINDOW_MS: i64 = 36_000;
const JOB_DEADLINE_MS: i64 = 15 * 60_000;
const BEIJING_OFFSET_MS: i64 = 8 * 3_600_000;

const DISABLED_ERR: ApiError = ApiError(StatusCode::NOT_FOUND, "社群设备服务已停用。");
const ADMIN_ONLY: ApiError = ApiError(StatusCode::FORBIDDEN, "仅社群管理员可操作。");
const BAD_PARAMS: ApiError = ApiError(StatusCode::BAD_REQUEST, "请检查社群设备参数。");

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

fn is_word_or_dash(s: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_account_name(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn is_community_token(s: &str) -> bool {
    s.strip_prefix("cd_")
        .is_some_and(|rest| rest.len() == 43 && is_word_or_dash(rest, 43, 43))
}

fn extract_bearer_community_token(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let token = raw.strip_prefix("Bearer ")?;
    is_community_token(token).then_some(token)
}

/// Optional run lifecycle hooks so the chat queue / Wave 3 worker can be notified when a
/// community device receipt completes or terminates a run.
pub trait CommunityRunHooks: Send + Sync {
    fn is_run_allowed(&self, db: &Connection, run_id: &str) -> bool {
        db.query_row(
            "SELECT 1 FROM chat_runs r JOIN chat_rooms rm ON rm.id=r.roomId
             WHERE r.id=? AND r.status='queued' AND rm.closed=0",
            [run_id],
            |_| Ok(()),
        )
        .is_ok()
    }

    fn terminate_run(&self, db: &Connection, run_id: &str, error: Option<&str>) {
        let _ = db.execute(
            "UPDATE chat_runs SET status='failed' WHERE id=? AND status='queued'",
            [run_id],
        );
        if let Some(text) = error {
            let _ = db.execute(
                "UPDATE chat_messages SET status='failed', text=?1, version=version+1 WHERE runId=?2 AND status='streaming'",
                params![text, run_id],
            );
        }
    }

    fn pump(&self) {}
}

#[derive(Default)]
pub struct DefaultCommunityRunHooks;

impl CommunityRunHooks for DefaultCommunityRunHooks {}

/// Thread-safe community device queue & registry coordinator.
pub struct CommunityQueue {
    hooks: Arc<dyn CommunityRunHooks>,
    wakeup: Arc<Notify>,
}

impl Default for CommunityQueue {
    fn default() -> Self {
        Self::new(Arc::new(DefaultCommunityRunHooks))
    }
}

impl CommunityQueue {
    pub fn new(hooks: Arc<dyn CommunityRunHooks>) -> Self {
        Self {
            hooks,
            wakeup: Arc::new(Notify::new()),
        }
    }

    pub fn wakeup(&self) -> Arc<Notify> {
        self.wakeup.clone()
    }

    /// Detect whether a message asks about ticket/seat availability (parity with `ticketQuestion()`).
    pub fn is_ticket_question(text: &str) -> bool {
        let unquoted: String = text
            .lines()
            .filter(|line| !line.trim_start_matches([' ', '\t']).starts_with('>'))
            .collect::<Vec<_>>()
            .join("\n");
        let compact: String = unquoted.chars().filter(|c| !c.is_whitespace()).collect();
        let zh_direct = [
            "查票",
            "余票",
            "余位",
            "余座",
            "剩余席位",
            "剩下席位",
            "剩席位",
            "票还",
            "票够",
            "几张票",
            "票务",
        ];
        if zh_direct.iter().any(|kw| compact.contains(kw)) {
            return true;
        }
        let zh_verbs = ['有', '剩', '查', '要'];
        let zh_nouns = ["门票", "票", "座位", "席位", "名额"];
        for (idx, ch) in compact.char_indices() {
            if zh_verbs.contains(&ch) {
                let tail = &compact[idx + ch.len_utf8()..];
                for noun in zh_nouns {
                    if let Some(pos) = tail.find(noun) {
                        let between = &tail[..pos];
                        if between.chars().all(|c| {
                            matches!(
                                c,
                                '多' | '少'
                                    | '几'
                                    | '一'
                                    | '二'
                                    | '两'
                                    | '三'
                                    | '四'
                                    | '五'
                                    | '六'
                                    | '七'
                                    | '八'
                                    | '九'
                                    | '十'
                                    | '张'
                                    | '个'
                            ) || c.is_ascii_digit()
                        }) {
                            return true;
                        }
                    }
                }
            }
        }
        let lower = unquoted.to_ascii_lowercase();
        if contains_ascii_word(&lower, "ticket") || contains_ascii_word(&lower, "tickets") {
            return true;
        }
        for phrase in [
            "seat available",
            "seats available",
            "seat left",
            "seats left",
        ] {
            if contains_ascii_phrase(&lower, phrase) {
                return true;
            }
        }
        false
    }

    /// Enqueue a ticket availability check job for `run_id` if the message matches an upcoming event.
    #[allow(private_interfaces)]
    pub fn start_job(
        &self,
        db: &Connection,
        community_id: &str,
        run_id: &str,
        text: &str,
        created_at: i64,
    ) -> Result<bool, ApiError> {
        if !Self::is_ticket_question(text) {
            return Ok(false);
        }
        let events = upcoming_events(db, now_ms())?;
        let day_char = extract_weekday_char(text);
        let candidates: Vec<&EventSummary> = events
            .iter()
            .filter(|ev| match day_char {
                None => true,
                Some(target) => {
                    let days_since_epoch = (ev.start + BEIJING_OFFSET_MS).div_euclid(86_400_000);
                    // 1970-01-01 was Thursday (4)
                    let weekday = (days_since_epoch + 4).rem_euclid(7) as usize;
                    const WEEKDAYS: [char; 7] = ['日', '一', '二', '三', '四', '五', '六'];
                    WEEKDAYS[weekday] == target
                }
            })
            .collect();
        let event = candidates
            .iter()
            .find(|e| text.contains(&e.title))
            .or_else(|| {
                candidates.iter().find(|e| {
                    e.title
                        .split('·')
                        .any(|part| part.trim().chars().count() >= 2 && text.contains(part.trim()))
                })
            })
            .or_else(|| candidates.first())
            .copied();
        let Some(event) = event else {
            return Ok(false);
        };
        let now = now_ms();
        let deadline = event.start.min(created_at + JOB_DEADLINE_MS);
        if deadline <= now {
            self.hooks
                .terminate_run(db, run_id, Some("查票请求已过期，请重新发送。"));
            return Ok(true);
        }
        db.execute(
            "INSERT INTO community_device_jobs(runId, communityId, eventId, title, deadline, retryAt)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![run_id, community_id, event.id, event.title, deadline, now],
        )?;
        db.execute(
            "INSERT INTO chat_tool_steps(runId, taskId, name, status) VALUES (?1, -1, ?2, 'running')",
            params![run_id, TICKET_TOOL],
        )?;
        self.wakeup.notify_waiters();
        Ok(true)
    }

    /// Expire overdue community device jobs.
    #[allow(private_interfaces)]
    pub fn expire_jobs(&self, db: &Connection, community_id: &str) -> Result<usize, ApiError> {
        let now = now_ms();
        let mut stmt = db.prepare(
            "SELECT j.runId FROM community_device_jobs j
             JOIN chat_runs r ON r.id=j.runId
             WHERE r.status='queued' AND j.remaining IS NULL AND (j.deadline<=?1 OR j.communityId<>?2)",
        )?;
        let expired: Vec<String> = stmt
            .query_map(params![now, community_id], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let count = expired.len();
        for run_id in expired {
            self.hooks
                .terminate_run(db, &run_id, Some("等待社群设备超时，请重新查票。"));
        }
        Ok(count)
    }

    /// Verify that the grant backing a job's latest attempt is still active and valid.
    #[allow(private_interfaces)]
    pub fn current_grant(
        &self,
        db: &Connection,
        community_id: &str,
        run_id: &str,
    ) -> Result<bool, ApiError> {
        let now = now_ms();
        Ok(db
            .prepare_cached(
                "SELECT 1 FROM community_device_jobs j
                 JOIN community_device_attempts a ON a.runId=j.runId AND a.attempt=j.attempt
                 JOIN community_devices d ON a.deviceId=d.deviceId
                 JOIN community_events e ON j.eventId=e.id
                 WHERE j.runId=?1 AND j.communityId=?2 AND j.communityId=d.communityId
                   AND j.eventId=d.eventId AND j.account=d.account AND d.version=a.version
                   AND d.state='active' AND d.expiresAt>?3 AND d.agentId=?4 AND d.tool=?5
                   AND d.data=?6 AND e.start>?3 AND j.deadline>?3",
            )?
            .exists(params![
                run_id,
                community_id,
                now,
                TICKET_AGENT_ID,
                TICKET_TOOL,
                TICKET_DATA
            ])?)
    }
}

fn contains_ascii_word(haystack: &str, needle: &str) -> bool {
    for (idx, _) in haystack.match_indices(needle) {
        let before_ok = idx == 0 || !haystack.as_bytes()[idx - 1].is_ascii_alphanumeric();
        let after = idx + needle.len();
        let after_ok =
            after == haystack.len() || !haystack.as_bytes()[after].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

fn contains_ascii_phrase(haystack: &str, phrase: &str) -> bool {
    contains_ascii_word(haystack, phrase)
}

fn extract_weekday_char(text: &str) -> Option<char> {
    for prefix in ["周", "星期"] {
        if let Some(pos) = text.find(prefix) {
            let after = &text[pos + prefix.len()..];
            if let Some(ch) = after.chars().next() {
                let normalized = if ch == '天' { '日' } else { ch };
                if matches!(normalized, '日' | '一' | '二' | '三' | '四' | '五' | '六') {
                    return Some(normalized);
                }
            }
        }
    }
    None
}

// ---------- Data Structures ----------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EventSummary {
    id: String,
    title: String,
    start: i64,
}

#[derive(Clone, Debug)]
struct DeviceRow {
    device_id: String,
    community_id: String,
    name: String,
    agent_id: String,
    tool: String,
    data: String,
    event_id: String,
    account: String,
    pair_until: i64,
    token_hash: Option<String>,
    state: String,
    version: i64,
    last_seen: Option<i64>,
    expires_at: i64,
}

impl DeviceRow {
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            device_id: row.get("deviceId")?,
            community_id: row.get("communityId")?,
            name: row.get("name")?,
            agent_id: row.get("agentId")?,
            tool: row.get("tool")?,
            data: row.get("data")?,
            event_id: row.get("eventId")?,
            account: row.get("account")?,
            pair_until: row.get("pairUntil")?,
            token_hash: row.get("tokenHash")?,
            state: row.get("state")?,
            version: row.get("version")?,
            last_seen: row.get("lastSeen")?,
            expires_at: row.get("expiresAt")?,
        })
    }

    fn is_active(&self, community_id: &str, now: i64) -> bool {
        self.community_id == community_id
            && self.state == "active"
            && self.expires_at > now
            && self.agent_id == TICKET_AGENT_ID
            && self.tool == TICKET_TOOL
            && self.data == TICKET_DATA
    }

    fn paired_json(&self) -> Value {
        json!({
            "deviceId": self.device_id,
            "communityId": self.community_id,
            "agentId": self.agent_id,
            "tool": self.tool,
            "data": self.data,
            "eventId": self.event_id,
            "account": self.account,
            "name": self.name,
            "expiresAt": self.expires_at,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommunityGrantInput {
    name: String,
    agent_id: String,
    tool: String,
    data: String,
    event_id: String,
    account: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommunityPairInput {
    code: String,
    token: String,
    account: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyBody {}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TicketLeaseInput {
    run_id: String,
    lease: String,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum TicketResultPayload {
    Remaining(RemainingOnly),
    Error(ErrorOnly),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RemainingOnly {
    remaining: i64,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ErrorOnly {
    error: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TicketReceiptInput {
    run_id: String,
    lease: String,
    result: TicketResultPayload,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GrantActionInput {
    action: String,
    version: i64,
}

struct AttemptRow {
    run_id: String,
    attempt: i64,
    device_id: String,
    version: i64,
    lease: String,
    lease_until: i64,
    received_at: Option<i64>,
    result: Option<String>,
    late: i64,
}

fn upcoming_events(db: &Connection, now: i64) -> Result<Vec<EventSummary>, ApiError> {
    let mut stmt = db.prepare(
        "SELECT id, title, start FROM community_events WHERE start > ? ORDER BY start, id",
    )?;
    let list = stmt
        .query_map([now], |row| {
            Ok(EventSummary {
                id: row.get(0)?,
                title: row.get(1)?,
                start: row.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(list)
}

fn authenticate_community_device(
    db: &Connection,
    community_id: &str,
    headers: &HeaderMap,
    for_receipt: bool,
) -> Result<DeviceRow, ApiError> {
    let token = extract_bearer_community_token(headers)
        .ok_or(ApiError(StatusCode::UNAUTHORIZED, "社群设备凭据无效。"))?;
    let row = db
        .query_row(
            "SELECT * FROM community_devices WHERE communityId=?1 AND tokenHash=?2",
            params![community_id, sha256_hex(token)],
            DeviceRow::from_row,
        )
        .optional()?
        .ok_or(ApiError(StatusCode::UNAUTHORIZED, "社群设备凭据无效。"))?;

    let now = now_ms();
    if !for_receipt && !row.is_active(community_id, now) {
        if row.state == "paused" && row.expires_at > now {
            return Err(ApiError(StatusCode::FORBIDDEN, "社群设备已暂停。"));
        }
        return Err(ApiError(
            StatusCode::UNAUTHORIZED,
            "社群设备授权已失效，请重新配对。",
        ));
    }
    if !for_receipt {
        db.execute(
            "UPDATE community_devices SET lastSeen=?1 WHERE deviceId=?2",
            params![now, &row.device_id],
        )?;
    }
    Ok(row)
}

fn require_community_admin(
    db: &Connection,
    state: &Snapshot,
    session: &AuthSession,
    user: &User,
) -> Result<(), ApiError> {
    if !state.community {
        return Err(ADMIN_ONLY);
    }
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(UNAUTHORIZED);
    }
    let ok = db
        .prepare_cached(
            "SELECT 1 FROM auth_session s JOIN auth_user u ON u.id=s.userId
             WHERE s.id=?1 AND u.id=?2 AND u.role='admin' AND julianday(s.expiresAt)>julianday('now')",
        )?
        .exists([&session.session_id, &user.id])?;
    if !ok || user.role != "admin" {
        return Err(ADMIN_ONLY);
    }
    Ok(())
}

// ---------- Community Device Endpoints (Independent Bearer Token Auth — ADR 0024) ----------

async fn pair_device(State(state): State<Snapshot>, body: Bytes) -> Result<Json<Value>, ApiError> {
    if !state.community {
        return Err(DISABLED_ERR);
    }
    let input: CommunityPairInput = serde_json::from_slice(&body).map_err(|_| BAD_PARAMS)?;
    if !is_word_or_dash(&input.code, 32, 32)
        || !is_community_token(&input.token)
        || !is_account_name(&input.account)
    {
        return Err(BAD_PARAMS);
    }
    let out = spawn_blocking(move || -> Result<Value, ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_ms();
        let row = tx
            .query_row(
                "SELECT * FROM community_devices
                 WHERE communityId=?1 AND pairHash=?2 AND pairUntil>?3 AND expiresAt>?3",
                params![&state.instance_id, sha256_hex(&input.code), now],
                DeviceRow::from_row,
            )
            .optional()?;
        let Some(row) = row else {
            return Err(ApiError(StatusCode::FORBIDDEN, "配对码或票务账号无效。"));
        };
        if row.account != input.account {
            return Err(ApiError(StatusCode::FORBIDDEN, "配对码或票务账号无效。"));
        }
        let token_hash = sha256_hex(&input.token);
        if row.state == "active" && row.token_hash.as_deref() == Some(token_hash.as_str()) {
            tx.commit()?;
            return Ok(row.paired_json());
        }
        let changed = tx.execute(
            "UPDATE OR IGNORE community_devices
             SET state='active', tokenHash=?1, version=version+1
             WHERE deviceId=?2 AND state='pairing'",
            params![&token_hash, &row.device_id],
        )?;
        if changed == 0 {
            return Err(ApiError(StatusCode::CONFLICT, "配对码已使用或授权已撤销。"));
        }
        tx.commit()?;
        Ok(row.paired_json())
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(out))
}

async fn claim_job(
    State(state): State<Snapshot>,
    Extension(queue): Extension<Arc<CommunityQueue>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    if !state.community {
        return Err(DISABLED_ERR);
    }
    let _: EmptyBody = serde_json::from_slice(&body).map_err(|_| BAD_PARAMS)?;
    let job = spawn_blocking(move || -> Result<Option<Value>, ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let device = authenticate_community_device(&tx, &state.instance_id, &headers, false)?;
        let now = now_ms();
        let row: Option<(String, String, i64, i64)> = tx
            .query_row(
                "SELECT j.runId, j.eventId, j.deadline, j.attempt
                 FROM community_device_jobs j
                 JOIN chat_runs r ON r.id=j.runId
                 LEFT JOIN community_device_attempts a ON a.runId=j.runId AND a.attempt=j.attempt
                 WHERE r.status='queued' AND j.remaining IS NULL
                   AND j.communityId=?1 AND j.eventId=?2
                   AND (j.account IS NULL OR j.account=?3)
                   AND j.retryAt<=?4 AND j.deadline>?4 AND r.agentId=?5
                   AND (a.leaseUntil IS NULL OR a.leaseUntil<=?4 OR a.deviceId=?6)
                 ORDER BY (a.deviceId=?6 AND a.leaseUntil>?4) DESC, j.rowid
                 LIMIT 1",
                params![
                    &state.instance_id,
                    &device.event_id,
                    &device.account,
                    now,
                    &device.agent_id,
                    &device.device_id
                ],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((run_id, event_id, deadline, job_attempt)) = row else {
            tx.commit()?;
            return Ok(None);
        };

        let events = upcoming_events(&tx, now)?;
        if !queue.hooks.is_run_allowed(&tx, &run_id) || !events.iter().any(|e| e.id == event_id) {
            queue.hooks.terminate_run(&tx, &run_id, None);
            tx.commit()?;
            queue.hooks.pump();
            return Ok(None);
        }

        let existing: Option<AttemptRow> = tx
            .query_row(
                "SELECT runId, attempt, deviceId, version, lease, leaseUntil, receivedAt, result, coalesce(late, 0)
                 FROM community_device_attempts WHERE runId=?1 AND attempt=?2",
                params![&run_id, job_attempt],
                |r| {
                    Ok(AttemptRow {
                        run_id: r.get(0)?,
                        attempt: r.get(1)?,
                        device_id: r.get(2)?,
                        version: r.get(3)?,
                        lease: r.get(4)?,
                        lease_until: r.get(5)?,
                        received_at: r.get(6)?,
                        result: r.get(7)?,
                        late: r.get(8)?,
                    })
                },
            )
            .optional()?;

        let attempt = match existing {
            Some(a)
                if a.lease_until > now
                    && a.received_at.is_none()
                    && a.version == device.version
                    && a.device_id == device.device_id =>
            {
                a
            }
            _ => {
                let next_attempt = job_attempt + 1;
                let lease = Uuid::new_v4().to_string();
                let lease_until = (now + LEASE_TTL_MS).min(deadline).min(device.expires_at);
                tx.execute(
                    "INSERT INTO community_device_attempts(runId, attempt, deviceId, version, lease, leaseUntil)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        &run_id,
                        next_attempt,
                        &device.device_id,
                        device.version,
                        &lease,
                        lease_until
                    ],
                )?;
                tx.execute(
                    "UPDATE community_device_jobs SET attempt=?1, account=?2 WHERE runId=?3",
                    params![next_attempt, &device.account, &run_id],
                )?;
                AttemptRow {
                    run_id: run_id.clone(),
                    attempt: next_attempt,
                    device_id: device.device_id.clone(),
                    version: device.version,
                    lease,
                    lease_until,
                    received_at: None,
                    result: None,
                    late: 0,
                }
            }
        };

        tx.commit()?;
        Ok(Some(json!({
            "agentId": TICKET_AGENT_ID,
            "tool": TICKET_TOOL,
            "data": TICKET_DATA,
            "communityId": state.instance_id,
            "deviceId": device.device_id,
            "account": device.account,
            "eventId": event_id,
            "runId": run_id,
            "deadline": deadline,
            "attempt": attempt.attempt,
            "lease": attempt.lease,
            "leaseUntil": attempt.lease_until,
        })))
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    Ok(Json(json!({ "job": job })))
}

fn load_attempt(
    db: &Connection,
    device_id: &str,
    run_id: &str,
    lease: &str,
) -> Result<AttemptRow, ApiError> {
    db.query_row(
        "SELECT runId, attempt, deviceId, version, lease, leaseUntil, receivedAt, result, coalesce(late, 0)
         FROM community_device_attempts WHERE runId=?1 AND lease=?2 AND deviceId=?3",
        params![run_id, lease, device_id],
        |r| {
            Ok(AttemptRow {
                run_id: r.get(0)?,
                attempt: r.get(1)?,
                device_id: r.get(2)?,
                version: r.get(3)?,
                lease: r.get(4)?,
                lease_until: r.get(5)?,
                received_at: r.get(6)?,
                result: r.get(7)?,
                late: r.get(8)?,
            })
        },
    )
    .optional()?
    .ok_or(ApiError(StatusCode::CONFLICT, "社群设备租约无效。"))
}

fn attempt_still_valid(
    db: &Connection,
    queue: &CommunityQueue,
    community_id: &str,
    attempt: &AttemptRow,
) -> Result<bool, ApiError> {
    let job: Option<(Option<i64>, i64)> = db
        .query_row(
            "SELECT remaining, attempt FROM community_device_jobs WHERE runId=?",
            [&attempt.run_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((remaining, current_attempt)) = job else {
        return Ok(false);
    };
    Ok(remaining.is_none()
        && current_attempt == attempt.attempt
        && attempt.lease_until > now_ms()
        && queue.current_grant(db, community_id, &attempt.run_id)?
        && queue.hooks.is_run_allowed(db, &attempt.run_id))
}

async fn ping_job(
    State(state): State<Snapshot>,
    Extension(queue): Extension<Arc<CommunityQueue>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    if !state.community {
        return Err(DISABLED_ERR);
    }
    let input: TicketLeaseInput = serde_json::from_slice(&body).map_err(|_| BAD_PARAMS)?;
    if Uuid::parse_str(&input.run_id).is_err() || Uuid::parse_str(&input.lease).is_err() {
        return Err(BAD_PARAMS);
    }
    let lease_until = spawn_blocking(move || -> Result<i64, ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let device = authenticate_community_device(&tx, &state.instance_id, &headers, false)?;
        let attempt = load_attempt(&tx, &device.device_id, &input.run_id, &input.lease)?;
        if attempt.received_at.is_some()
            || !attempt_still_valid(&tx, &queue, &state.instance_id, &attempt)?
        {
            return Err(ApiError(StatusCode::CONFLICT, "社群设备租约已失效。"));
        }
        let deadline: i64 = tx.query_row(
            "SELECT deadline FROM community_device_jobs WHERE runId=?",
            [&input.run_id],
            |r| r.get(0),
        )?;
        let until = (now_ms() + LEASE_TTL_MS)
            .min(deadline)
            .min(device.expires_at);
        tx.execute(
            "UPDATE community_device_attempts SET leaseUntil=?1 WHERE lease=?2",
            params![until, &input.lease],
        )?;
        tx.commit()?;
        Ok(until)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(json!({ "leaseUntil": lease_until })))
}

async fn submit_receipt(
    State(state): State<Snapshot>,
    Extension(queue): Extension<Arc<CommunityQueue>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    if !state.community {
        return Err(DISABLED_ERR);
    }
    let input: TicketReceiptInput = serde_json::from_slice(&body).map_err(|_| BAD_PARAMS)?;
    if Uuid::parse_str(&input.run_id).is_err() || Uuid::parse_str(&input.lease).is_err() {
        return Err(BAD_PARAMS);
    }
    match &input.result {
        TicketResultPayload::Remaining(r) => {
            if !(0..=1_000_000).contains(&r.remaining) {
                return Err(BAD_PARAMS);
            }
        }
        TicketResultPayload::Error(e) => {
            if !matches!(e.error.as_str(), "unavailable" | "invalid") {
                return Err(BAD_PARAMS);
            }
        }
    }
    let encoded = serde_json::to_string(&input.result).map_err(|_| INTERNAL_ERROR)?;

    let queue_c = queue.clone();
    let late = spawn_blocking(move || -> Result<bool, ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let device = authenticate_community_device(&tx, &state.instance_id, &headers, true)?;
        let attempt = load_attempt(&tx, &device.device_id, &input.run_id, &input.lease)?;
        if attempt.received_at.is_some() {
            if attempt.result.as_deref() != Some(encoded.as_str()) {
                return Err(ApiError(StatusCode::CONFLICT, "回执与原结果冲突。"));
            }
            tx.commit()?;
            return Ok(attempt.late != 0);
        }
        let late = !attempt_still_valid(&tx, &queue_c, &state.instance_id, &attempt)?;
        let now = now_ms();
        tx.execute(
            "UPDATE community_device_attempts
             SET receivedAt=?1, result=?2, late=?3, leaseUntil=?1
             WHERE lease=?4",
            params![now, &encoded, i64::from(late), &input.lease],
        )?;
        if !late {
            match &input.result {
                TicketResultPayload::Remaining(r) => {
                    tx.execute(
                        "UPDATE community_device_jobs SET remaining=?1, receivedAt=?2 WHERE runId=?3",
                        params![r.remaining, now, &input.run_id],
                    )?;
                    tx.execute(
                        "UPDATE chat_tool_steps SET status='done' WHERE runId=?1 AND taskId=-1",
                        [&input.run_id],
                    )?;
                }
                TicketResultPayload::Error(e)
                    if e.error == "unavailable" && attempt.attempt < 3 =>
                {
                    tx.execute(
                        "UPDATE community_device_jobs SET retryAt=?1 WHERE runId=?2",
                        params![now + 5_000 * attempt.attempt, &input.run_id],
                    )?;
                }
                TicketResultPayload::Error(_) => {
                    queue_c.hooks.terminate_run(
                        &tx,
                        &input.run_id,
                        Some("社群设备未能核实余票，请稍后重试。"),
                    );
                }
            }
        }
        tx.commit()?;
        Ok(late)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    queue.wakeup.notify_waiters();
    queue.hooks.pump();
    Ok(Json(json!({ "late": late })))
}

// ---------- Admin Management Endpoints (Personal Admin Session Auth — ADR 0024) ----------

async fn admin_overview(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    let page = spawn_blocking(move || -> Result<Value, ApiError> {
        let db = state.read_connection()?;
        require_community_admin(&db, &state, &session, &user)?;
        let now = now_ms();

        let mut dev_stmt =
            db.prepare("SELECT * FROM community_devices WHERE communityId=? ORDER BY rowid DESC")?;
        let device_rows: Vec<DeviceRow> = dev_stmt
            .query_map([&state.instance_id], DeviceRow::from_row)?
            .collect::<rusqlite::Result<_>>()?;
        let devices: Vec<Value> = device_rows
            .into_iter()
            .map(|row| {
                let expired =
                    row.expires_at <= now || (row.state == "pairing" && row.pair_until <= now);
                let visible_state = if expired && row.state != "revoked" {
                    "expired"
                } else {
                    row.state.as_str()
                };
                let online = row.is_active(&state.instance_id, now)
                    && row.last_seen.is_some_and(|t| t + ONLINE_WINDOW_MS > now);
                let mut obj = row.paired_json();
                obj["version"] = json!(row.version);
                obj["state"] = json!(visible_state);
                obj["lastSeen"] = json!(row.last_seen);
                obj["online"] = json!(online);
                obj
            })
            .collect();

        let events = upcoming_events(&db, now)?;

        let mut pend_stmt = db.prepare(
            "SELECT j.runId, j.eventId, j.deadline,
                    CASE WHEN a.leaseUntil > ?1 THEN a.deviceId END AS deviceId
             FROM community_device_jobs j
             JOIN chat_runs r ON r.id=j.runId
             LEFT JOIN community_device_attempts a ON a.runId=j.runId AND a.attempt=j.attempt
             WHERE r.status='queued' AND j.remaining IS NULL AND j.communityId=?2 AND j.deadline>?1
             ORDER BY j.rowid",
        )?;
        let pending: Vec<Value> = pend_stmt
            .query_map(params![now, &state.instance_id], |r| {
                Ok(json!({
                    "runId": r.get::<_, String>(0)?,
                    "eventId": r.get::<_, String>(1)?,
                    "deadline": r.get::<_, i64>(2)?,
                    "deviceId": r.get::<_, Option<String>>(3)?,
                }))
            })?
            .collect::<rusqlite::Result<_>>()?;

        let mut rec_stmt = db.prepare(
            "SELECT a.runId, a.deviceId, a.attempt, a.receivedAt, coalesce(a.late, 0), a.result
             FROM community_device_attempts a
             JOIN community_device_jobs j ON j.runId=a.runId
             WHERE j.communityId=?1 AND a.receivedAt IS NOT NULL
             ORDER BY a.receivedAt DESC, a.rowid DESC
             LIMIT 20",
        )?;
        let receipts: Vec<Value> = rec_stmt
            .query_map([&state.instance_id], |r| {
                let raw_result: String = r.get(5)?;
                Ok(json!({
                    "runId": r.get::<_, String>(0)?,
                    "deviceId": r.get::<_, String>(1)?,
                    "attempt": r.get::<_, i64>(2)?,
                    "receivedAt": r.get::<_, i64>(3)?,
                    "late": r.get::<_, i64>(4)? != 0,
                    "result": serde_json::from_str::<Value>(&raw_result).unwrap_or(Value::Null),
                }))
            })?
            .collect::<rusqlite::Result<_>>()?;

        Ok(json!({
            "devices": devices,
            "events": events,
            "pending": pending,
            "receipts": receipts,
        }))
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(page))
}

async fn admin_register(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    let input: CommunityGrantInput = serde_json::from_slice(&body).map_err(|_| BAD_PARAMS)?;
    let name = input.name.trim().to_owned();
    let name_units = name.encode_utf16().count();
    if !(1..=64).contains(&name_units)
        || name.chars().any(char::is_control)
        || input.agent_id != TICKET_AGENT_ID
        || input.tool != TICKET_TOOL
        || input.data != TICKET_DATA
        || !is_word_or_dash(&input.event_id, 1, 64)
        || !is_account_name(&input.account)
    {
        return Err(BAD_PARAMS);
    }

    let pairing = spawn_blocking(move || -> Result<Value, ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_community_admin(&tx, &state, &session, &user)?;
        let now = now_ms();
        let events = upcoming_events(&tx, now)?;
        let Some(event) = events.into_iter().find(|e| e.id == input.event_id) else {
            return Err(ApiError(StatusCode::CONFLICT, "请选择开放预约的活动。"));
        };
        let conflict = tx
            .prepare_cached(
                "SELECT 1 FROM community_devices
                 WHERE communityId=?1 AND eventId=?2 AND account<>?3
                   AND (state IN ('active','paused') OR (state='pairing' AND pairUntil>?4))
                   AND expiresAt>?4",
            )?
            .exists(params![&state.instance_id, &input.event_id, &input.account, now])?;
        if conflict {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "该活动已绑定其他票务账号，请先撤销原授权。",
            ));
        }

        let device_id = Uuid::new_v4().to_string();
        let mut raw_code = [0u8; 24];
        getrandom::fill(&mut raw_code).map_err(|_| INTERNAL_ERROR)?;
        let code = URL_SAFE_NO_PAD.encode(raw_code);
        let pair_until = (now + PAIR_TTL_MS).min(event.start);

        tx.execute(
            "INSERT INTO community_devices
               (deviceId, communityId, name, adminId, agentId, tool, data, eventId, account, pairHash, pairUntil, expiresAt)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                &device_id,
                &state.instance_id,
                &name,
                &user.id,
                &input.agent_id,
                &input.tool,
                &input.data,
                &input.event_id,
                &input.account,
                sha256_hex(&code),
                pair_until,
                event.start
            ],
        )?;
        tx.commit()?;
        Ok(json!({
            "deviceId": device_id,
            "code": code,
            "pairUntil": pair_until,
        }))
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(pairing))
}

async fn admin_change(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(queue): Extension<Arc<CommunityQueue>>,
    Path(device_id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    let input: GrantActionInput = serde_json::from_slice(&body).map_err(|_| BAD_PARAMS)?;
    let next_state = match input.action.as_str() {
        "pause" => "paused",
        "resume" => "active",
        "revoke" => "revoked",
        _ => return Err(BAD_PARAMS),
    };
    if input.version <= 0 {
        return Err(BAD_PARAMS);
    }
    let expected_prev = if input.action == "pause" {
        "active"
    } else {
        "paused"
    };

    let queue_c = queue.clone();
    spawn_blocking(move || -> Result<(), ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_community_admin(&tx, &state, &session, &user)?;
        let changed = tx.execute(
            "UPDATE community_devices
             SET state=?1, version=version+1, lastSeen=NULL
             WHERE communityId=?2 AND deviceId=?3 AND version=?4 AND state<>'revoked'
               AND (?5='revoke' OR (state=?6 AND expiresAt>?7))",
            params![
                next_state,
                &state.instance_id,
                &device_id,
                input.version,
                &input.action,
                expected_prev,
                now_ms()
            ],
        )?;
        if changed == 0 {
            return Err(ApiError(StatusCode::CONFLICT, "授权已变化，请刷新后再试。"));
        }
        tx.execute(
            "UPDATE community_device_attempts SET leaseUntil=0 WHERE deviceId=?1 AND receivedAt IS NULL",
            [&device_id],
        )?;
        tx.commit()?;
        Ok(())
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    queue_c.wakeup.notify_waiters();
    queue_c.hooks.pump();
    Ok(Json(json!({ "ok": true })))
}

/// Community execution device routes (mounted BEFORE personal session auth; authenticated via
/// independent revocable `Authorization: Bearer cd_...` token per ADR 0024).
#[allow(private_interfaces)]
pub fn device_router(queue: Arc<CommunityQueue>) -> Router<Snapshot> {
    Router::new()
        .route("/api/community-device/pair", post(pair_device))
        .route("/api/community-device/claim", post(claim_job))
        .route("/api/community-device/ping", post(ping_job))
        .route("/api/community-device/receipt", post(submit_receipt))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(Extension(queue))
}

/// Community device admin management routes (mounted behind personal admin session auth).
#[allow(private_interfaces)]
pub fn admin_router(queue: Arc<CommunityQueue>) -> Router<Snapshot> {
    Router::new()
        .route(
            "/api/community/admin/devices",
            get(admin_overview).post(admin_register),
        )
        .route("/api/community/admin/devices/{id}", post(admin_change))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(Extension(queue))
}
