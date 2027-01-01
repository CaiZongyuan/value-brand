//! Personal execution devices (ADR 0023) & Community execution devices (ADR 0024).
//! Exact parity with `packages/devices/{index,registry,dispatch,community}.ts`,
//! `packages/agent/{device-journal,device}.ts`, `tests/device-smoke.jsonl`,
//! and `packages/devices/tests/community.jsonl`.
pub mod community;
#[cfg(test)]
mod tests;

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    routing::{delete, get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    sync::{Mutex as AsyncMutex, Notify, oneshot, watch},
    task::spawn_blocking,
    time::interval,
};
use uuid::Uuid;

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};

pub const LOCAL_TOOL_NAMES: [&str; 16] = [
    "device_time",
    "device_notes",
    "health_today",
    "calendar_busy",
    "folder_list",
    "folder_read",
    "web_search",
    "read_webpage",
    "mcp_list",
    "mcp_query",
    "linux_shell",
    "linux_python",
    "create_document",
    "create_image",
    "codemode",
    "community_appointment",
];

const BODY_LIMIT: usize = 1024 * 1024;
const ONLINE_WINDOW_MS: i64 = 36_000;
const CLAIM_WINDOW_MS: i64 = 25_000;
const LEASE_WINDOW_MS: i64 = 20_000;
const RUN_LIMIT_MS: i64 = 180_000;
const MAX_TURNS: u32 = 8;

const BAD_REQUEST: ApiError = ApiError(StatusCode::BAD_REQUEST, "设备请求参数有误");
const EXPIRED_LEASE: ApiError = ApiError(
    StatusCode::CONFLICT,
    "任务已结束或设备租约已失效，请重新领取",
);
const OUT_OF_ORDER: ApiError = ApiError(StatusCode::CONFLICT, "执行步骤与当前模型轮次不符。");
const NEEDS_DEVICE: ApiError = ApiError(StatusCode::CONFLICT, "该步骤需要原设备确认并返回结果。");

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn dispatch_receipt(lease: &str, action: &str) -> String {
    sha256_hex(json!([lease, action]).to_string().as_bytes())
}

// ---------- Core Contract Types ----------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DevicePlatform {
    Web,
    Android,
    Ios,
    Desktop,
}

impl DevicePlatform {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::Android => "android",
            Self::Ios => "ios",
            Self::Desktop => "desktop",
        }
    }

    fn from_db(s: &str) -> Self {
        match s {
            "android" => Self::Android,
            "ios" => Self::Ios,
            "desktop" => Self::Desktop,
            _ => Self::Web,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceRegistration {
    pub name: String,
    pub platform: DevicePlatform,
    pub tools: Vec<String>,
    #[serde(default)]
    pub local_only: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub platform: DevicePlatform,
    pub tools: Vec<String>,
    pub last_seen: i64,
    pub online: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_only: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeviceOrigin {
    Local,
    Remote,
}

impl DeviceOrigin {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Remote => "remote",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceGrant {
    pub device_id: String,
    pub origin: DeviceOrigin,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCall {
    pub id: String,
    pub name: String,
    pub args: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceOutcome {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceTurn {
    pub text: String,
    pub calls: Vec<DeviceCall>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceJob {
    pub run_id: String,
    pub room_id: String,
    pub device_id: String,
    pub lease: String,
    pub prompt: String,
    pub tools: Vec<DeviceToolSpec>,
    pub allow_handoff: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum DeviceStep {
    Generate {
        round: u32,
    },
    #[serde(rename_all = "camelCase")]
    Tool {
        call_id: String,
        #[serde(default)]
        local: Option<DeviceOutcome>,
    },
    Finish,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DeviceStepResult {
    Turn { turn: DeviceTurn },
    Result { result: DeviceOutcome },
    Done,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReleaseReason {
    Background,
    Disabled,
    Failed,
}

impl ReleaseReason {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Background => "background",
            Self::Disabled => "disabled",
            Self::Failed => "failed",
        }
    }
}

// ---------- Personal Device Registry (SQLite `device_registrations`) ----------

fn device_info_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DeviceInfo> {
    let tools_raw: String = row.get("tools")?;
    let tools: Vec<String> = serde_json::from_str(&tools_raw).unwrap_or_default();
    let presence: String = row.get("presence")?;
    let last_seen: i64 = row.get("lastSeen")?;
    let local_only: i64 = row.get("localOnly")?;
    let online = presence == "foreground" && last_seen + ONLINE_WINDOW_MS > now_ms();
    Ok(DeviceInfo {
        id: row.get("id")?,
        name: row.get("name")?,
        platform: DevicePlatform::from_db(&row.get::<_, String>("platform")?),
        tools,
        last_seen,
        online,
        local_only: (local_only != 0).then_some(true),
    })
}

#[allow(private_interfaces)]
pub fn registered_device(
    db: &Connection,
    user_id: &str,
    device_id: &str,
) -> Result<DeviceInfo, ApiError> {
    let row: Option<(DeviceInfo, String)> = db
        .query_row(
            "SELECT d.* FROM device_registrations d
             JOIN auth_session s ON s.id=d.sessionId AND s.userId=d.userId
             WHERE d.userId=?1 AND julianday(s.expiresAt)>julianday('now') AND d.id=?2",
            params![user_id, device_id],
            |r| Ok((device_info_from_row(r)?, r.get::<_, String>("presence")?)),
        )
        .optional()?;
    let Some((info, presence)) = row else {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "目标设备未登录或已失效，请重新选择设备",
        ));
    };
    if presence == "disabled" {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "目标设备已停用，请重新选择设备",
        ));
    }
    Ok(info)
}

#[allow(private_interfaces)]
pub fn require_online_device(
    db: &Connection,
    user_id: &str,
    device_id: &str,
    session_id: Option<&str>,
) -> Result<DeviceGrant, ApiError> {
    let device = registered_device(db, user_id, device_id)?;
    let local = match session_id {
        Some(sid) => db
            .prepare_cached("SELECT 1 FROM device_registrations WHERE id=?1 AND sessionId=?2")?
            .exists([device_id, sid])?,
        None => false,
    };
    if device.local_only == Some(true) && !local {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "该设备只执行本机发起的任务",
        ));
    }
    if !device.online {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "目标设备已离线，请重新选择设备",
        ));
    }
    Ok(DeviceGrant {
        device_id: device_id.to_owned(),
        origin: if local {
            DeviceOrigin::Local
        } else {
            DeviceOrigin::Remote
        },
    })
}

#[allow(private_interfaces)]
pub fn bind_device_run(db: &Connection, run_id: &str, grant: &DeviceGrant) -> Result<(), ApiError> {
    db.execute(
        "INSERT INTO device_dispatch (runId, deviceId, state, origin) VALUES (?1, ?2, 'waiting', ?3)",
        params![run_id, &grant.device_id, grant.origin.as_str()],
    )?;
    Ok(())
}

fn check_device_session(
    db: &Connection,
    user_id: &str,
    session_id: &str,
    device_id: &str,
) -> Result<(), ApiError> {
    let ok = db
        .prepare_cached(
            "SELECT 1 FROM device_registrations d
             JOIN auth_session s ON s.id=d.sessionId AND s.userId=d.userId
             WHERE d.userId=?1 AND julianday(s.expiresAt)>julianday('now')
               AND d.sessionId=?2 AND d.id=?3",
        )?
        .exists(params![user_id, session_id, device_id])?;
    if !ok {
        return Err(ApiError(StatusCode::FORBIDDEN, "只能操作当前登录的设备"));
    }
    Ok(())
}

fn heartbeat_device(db: &Connection, device_id: &str, presence: &str) -> Result<(), ApiError> {
    let changed = db.execute(
        "UPDATE device_registrations SET presence=?1, lastSeen=?2 WHERE id=?3 AND presence<>'disabled'",
        params![presence, now_ms(), device_id],
    )?;
    if changed == 0 && presence == "foreground" {
        return Err(ApiError(StatusCode::FORBIDDEN, "请重新启用当前设备"));
    }
    Ok(())
}

// ---------- Durable Device Step Journal (`agent_device_steps`) ----------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredToolReceipt {
    result: DeviceOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_digest: Option<String>,
}

/// Durable journal backed by `agent_device_steps` (parity with `packages/agent/device-journal.ts`).
pub struct DeviceJournal {
    run_id: String,
    turns: Vec<DeviceTurn>,
    receipts: HashMap<String, StoredToolReceipt>,
    pending: Option<String>,
    finished: bool,
    observed: bool,
}

#[allow(private_interfaces)]
impl DeviceJournal {
    pub fn open(
        db: &Connection,
        run_id: &str,
        binding: &str,
        material: &str,
    ) -> Result<Self, ApiError> {
        db.execute(
            "INSERT OR IGNORE INTO agent_device_steps(runId, step, result) VALUES (?1, 'binding', ?2)",
            params![run_id, binding],
        )?;
        db.execute(
            "INSERT OR IGNORE INTO agent_device_steps(runId, step, result) VALUES (?1, 'material', ?2)",
            params![run_id, material],
        )?;
        let mut stmt =
            db.prepare("SELECT step, result FROM agent_device_steps WHERE runId=? ORDER BY rowid")?;
        let rows: Vec<(String, Option<String>)> = stmt
            .query_map([run_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;

        let mut map: HashMap<String, Option<String>> = HashMap::with_capacity(rows.len());
        let mut turns = Vec::new();
        let mut receipts = HashMap::new();
        let mut pending = None;
        for (step, result) in rows {
            if result.is_none() {
                pending = Some(step.clone());
            } else if step.starts_with("round:") {
                let turn: DeviceTurn = serde_json::from_str(result.as_deref().unwrap_or_default())
                    .map_err(|_| INTERNAL_ERROR)?;
                turns.push(turn);
            } else if let Some(call_id) = step.strip_prefix("tool:") {
                let rec: StoredToolReceipt =
                    serde_json::from_str(result.as_deref().unwrap_or_default())
                        .map_err(|_| INTERNAL_ERROR)?;
                receipts.insert(call_id.to_owned(), rec);
            }
            map.insert(step, result);
        }

        let finished = map.contains_key("finish");
        let observed = map.contains_key("observed");
        let saved_binding = map.get("binding").and_then(|v| v.as_deref());
        let saved_material = map.get("material").and_then(|v| v.as_deref());
        if saved_binding != Some(binding) || (!finished && saved_material != Some(material)) {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "对话、上下文或工具权限已变更，请重新发送。",
            ));
        }

        Ok(Self {
            run_id: run_id.to_owned(),
            turns,
            receipts,
            pending,
            finished,
            observed,
        })
    }

    pub fn ready(&self) -> Result<(), ApiError> {
        if let Some(ref p) = self.pending {
            if p.starts_with("round:") {
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "上次模型调用结果待核对，请联系管理员。",
                ));
            }
            return Err(ApiError(
                StatusCode::CONFLICT,
                "上次工具执行结果待核对，请先核实操作。",
            ));
        }
        Ok(())
    }

    pub fn begin(&mut self, db: &Connection, key: &str) -> Result<(), ApiError> {
        self.ready()?;
        let changed = db.execute(
            "INSERT OR IGNORE INTO agent_device_steps(runId, step, result) VALUES (?1, ?2, NULL)",
            params![&self.run_id, key],
        )?;
        if changed == 0 {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "执行步骤已被领取，请同步进度。",
            ));
        }
        self.pending = Some(key.to_owned());
        Ok(())
    }

    pub fn commit(&mut self, db: &Connection, payload_json: &str) -> Result<(), ApiError> {
        let Some(key) = self.pending.take() else {
            return Err(INTERNAL_ERROR);
        };
        let changed = db.execute(
            "UPDATE agent_device_steps SET result=?1 WHERE runId=?2 AND step=?3 AND result IS NULL",
            params![payload_json, &self.run_id, &key],
        )?;
        if changed == 0 {
            return Err(ApiError(StatusCode::CONFLICT, "步骤已失效。"));
        }
        Ok(())
    }

    pub fn mark(&mut self, db: &Connection, step: &str) -> Result<(), ApiError> {
        self.ready()?;
        db.execute(
            "INSERT OR IGNORE INTO agent_device_steps(runId, step, result) VALUES (?1, ?2, '1')",
            params![&self.run_id, step],
        )?;
        if step == "finish" {
            self.finished = true;
        } else if step == "observed" {
            self.observed = true;
        }
        Ok(())
    }

    pub fn is_finished(&self) -> bool {
        self.finished
    }

    pub fn is_observed(&self) -> bool {
        self.observed
    }

    pub fn turns(&self) -> &[DeviceTurn] {
        &self.turns
    }
}

// ---------- Pluggable ModelTurnExecutor & DeviceSession Trait ----------

/// Context passed into `ModelTurnExecutor::generate_turn` (Wave 3 hooks `PiSupervisor` here).
#[derive(Clone, Debug)]
pub struct ModelTurnRequest {
    pub run_id: String,
    pub room_id: String,
    pub user_id: String,
    pub round: u32,
    pub prompt: String,
    pub history_turns: Vec<DeviceTurn>,
    pub tool_receipts: HashMap<String, DeviceOutcome>,
    pub tools: Vec<DeviceToolSpec>,
    pub handoff: bool,
}

/// Pluggable model & server-tool executor so Wave 3 hooks `PiSupervisor` directly into `generate` turns.
#[allow(private_interfaces)]
pub trait ModelTurnExecutor: Send + Sync {
    fn generate_turn(
        &self,
        req: ModelTurnRequest,
    ) -> Pin<Box<dyn Future<Output = Result<DeviceTurn, ApiError>> + Send>>;

    fn execute_server_tool(
        &self,
        run_id: String,
        call_id: String,
        tool_name: String,
        args: Value,
    ) -> Pin<Box<dyn Future<Output = Result<DeviceOutcome, ApiError>> + Send>>;
}

/// Session interface driving one dispatched device run (mirrors `packages/contracts/device-server.ts`).
#[allow(private_interfaces)]
pub trait DeviceSession: Send + Sync {
    fn tools(&self) -> Vec<DeviceToolSpec>;

    fn step(
        &self,
        step: DeviceStep,
    ) -> Pin<Box<dyn Future<Output = Result<DeviceStepResult, ApiError>> + Send + '_>>;

    fn answer(&self) -> Result<String, ApiError>;

    fn handoff(&self) -> Pin<Box<dyn Future<Output = Result<String, ApiError>> + Send + '_>>;
}

/// Default `DeviceSession` implementation backed by `agent_device_steps` + `ModelTurnExecutor`.
pub struct JournaledDeviceSession {
    state: Snapshot,
    run_id: String,
    room_id: String,
    user_id: String,
    prompt: String,
    allow_handoff: bool,
    tools: Vec<DeviceToolSpec>,
    executor: Arc<dyn ModelTurnExecutor>,
    journal: AsyncMutex<DeviceJournal>,
    answer_cache: Mutex<Option<String>>,
}

impl JournaledDeviceSession {
    #[allow(clippy::too_many_arguments, private_interfaces)]
    pub fn open(
        state: Snapshot,
        run_id: String,
        room_id: String,
        user_id: String,
        prompt: String,
        binding: String,
        material: String,
        allow_handoff: bool,
        tools: Vec<DeviceToolSpec>,
        executor: Arc<dyn ModelTurnExecutor>,
    ) -> Result<Self, ApiError> {
        let journal = {
            let db = state.write_connection()?;
            DeviceJournal::open(&db, &run_id, &binding, &material)?
        };
        let cached = if journal.is_finished() && is_final_turn(&journal.turns) {
            Some(collect_answer(&journal.turns))
        } else {
            None
        };
        Ok(Self {
            state,
            run_id,
            room_id,
            user_id,
            prompt,
            allow_handoff,
            tools,
            executor,
            journal: AsyncMutex::new(journal),
            answer_cache: Mutex::new(cached),
        })
    }

    fn is_local_tool(&self, name: &str) -> bool {
        LOCAL_TOOL_NAMES.contains(&name)
            || self
                .tools
                .iter()
                .any(|t| t.name == name && t.local == Some(true))
    }

    async fn run_generate(
        &self,
        journal: &mut DeviceJournal,
        round: u32,
        handoff: bool,
    ) -> Result<DeviceTurn, ApiError> {
        if round >= MAX_TURNS {
            return Err(ApiError(
                StatusCode::UNPROCESSABLE_ENTITY,
                "已达到最大对话轮次。",
            ));
        }
        let idx = round as usize;
        if idx >= journal.turns.len() {
            if idx != journal.turns.len() || is_final_turn(&journal.turns) || journal.finished {
                return Err(OUT_OF_ORDER);
            }
            {
                let db = self.state.write_connection()?;
                journal.begin(&db, &format!("round:{round}"))?;
            }
            let tool_receipts: HashMap<String, DeviceOutcome> = journal
                .receipts
                .iter()
                .map(|(k, v)| (k.clone(), v.result.clone()))
                .collect();
            let req = ModelTurnRequest {
                run_id: self.run_id.clone(),
                room_id: self.room_id.clone(),
                user_id: self.user_id.clone(),
                round,
                prompt: self.prompt.clone(),
                history_turns: journal.turns.clone(),
                tool_receipts,
                tools: if handoff {
                    self.tools
                        .iter()
                        .filter(|t| {
                            t.local != Some(true) && !LOCAL_TOOL_NAMES.contains(&t.name.as_str())
                        })
                        .cloned()
                        .collect()
                } else {
                    self.tools.clone()
                },
                handoff,
            };
            let turn = self.executor.generate_turn(req).await?;
            let encoded = serde_json::to_string(&turn).map_err(|_| INTERNAL_ERROR)?;
            {
                let db = self.state.write_connection()?;
                journal.commit(&db, &encoded)?;
            }
            journal.turns.push(turn);
        }

        let saved = &journal.turns[idx];
        let calls = saved
            .calls
            .iter()
            .map(|c| DeviceCall {
                id: c.id.clone(),
                name: c.name.clone(),
                args: c.args.clone(),
                completed: journal.receipts.contains_key(&c.id).then_some(true),
            })
            .collect();
        Ok(DeviceTurn {
            text: saved.text.clone(),
            calls,
        })
    }

    async fn run_tool(
        &self,
        journal: &mut DeviceJournal,
        call_id: &str,
        supplied: Option<DeviceOutcome>,
    ) -> Result<DeviceOutcome, ApiError> {
        let local_digest = supplied
            .as_ref()
            .map(|o| sha256_hex(serde_json::to_string(o).unwrap_or_default().as_bytes()));
        if let Some(saved) = journal.receipts.get(call_id) {
            if supplied.is_some() && saved.local_digest != local_digest {
                return Err(ApiError(StatusCode::CONFLICT, "工具回执与原结果冲突。"));
            }
            return Ok(saved.result.clone());
        }
        let Some(last_turn) = journal.turns.last() else {
            return Err(OUT_OF_ORDER);
        };
        let Some(call) = last_turn.calls.iter().find(|c| c.id == call_id).cloned() else {
            return Err(OUT_OF_ORDER);
        };
        if journal.finished {
            return Err(OUT_OF_ORDER);
        }

        let result = if self.is_local_tool(&call.name) {
            let Some(local_outcome) = supplied else {
                return Err(NEEDS_DEVICE);
            };
            {
                let db = self.state.write_connection()?;
                journal.begin(&db, &format!("tool:{call_id}"))?;
            }
            if local_outcome.error == Some(true) {
                DeviceOutcome {
                    text: "本人未分享或设备无法提供该资料。".into(),
                    error: Some(true),
                }
            } else {
                local_outcome
            }
        } else {
            if supplied.is_some() {
                return Err(ApiError(
                    StatusCode::FORBIDDEN,
                    "服务端工具不能由设备回填。",
                ));
            }
            {
                let db = self.state.write_connection()?;
                journal.begin(&db, &format!("tool:{call_id}"))?;
            }
            match self
                .executor
                .execute_server_tool(
                    self.run_id.clone(),
                    call.id.clone(),
                    call.name.clone(),
                    call.args.clone(),
                )
                .await
            {
                Ok(out) => out,
                Err(ApiError(_, msg)) => DeviceOutcome {
                    text: msg.to_owned(),
                    error: Some(true),
                },
            }
        };

        let receipt = StoredToolReceipt {
            result: result.clone(),
            local_digest,
        };
        let encoded = serde_json::to_string(&receipt).map_err(|_| INTERNAL_ERROR)?;
        {
            let db = self.state.write_connection()?;
            journal.commit(&db, &encoded)?;
        }
        journal.receipts.insert(call_id.to_owned(), receipt);
        Ok(result)
    }
}

fn is_final_turn(turns: &[DeviceTurn]) -> bool {
    turns.last().is_some_and(|t| t.calls.is_empty())
}

fn collect_answer(turns: &[DeviceTurn]) -> String {
    turns
        .iter()
        .map(|t| t.text.as_str())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

#[allow(private_interfaces)]
impl DeviceSession for JournaledDeviceSession {
    fn tools(&self) -> Vec<DeviceToolSpec> {
        self.tools.clone()
    }

    fn step(
        &self,
        step: DeviceStep,
    ) -> Pin<Box<dyn Future<Output = Result<DeviceStepResult, ApiError>> + Send + '_>> {
        Box::pin(async move {
            let mut journal = self.journal.lock().await;
            match step {
                DeviceStep::Generate { round } => {
                    let turn = self.run_generate(&mut journal, round, false).await?;
                    Ok(DeviceStepResult::Turn { turn })
                }
                DeviceStep::Tool { call_id, local } => {
                    let result = self.run_tool(&mut journal, &call_id, local).await?;
                    Ok(DeviceStepResult::Result { result })
                }
                DeviceStep::Finish => {
                    if !is_final_turn(&journal.turns) {
                        return Err(OUT_OF_ORDER);
                    }
                    {
                        let db = self.state.write_connection()?;
                        journal.mark(&db, "finish")?;
                    }
                    *self.answer_cache.lock().unwrap() = Some(collect_answer(&journal.turns));
                    Ok(DeviceStepResult::Done)
                }
            }
        })
    }

    fn answer(&self) -> Result<String, ApiError> {
        self.answer_cache
            .lock()
            .unwrap()
            .clone()
            .ok_or(OUT_OF_ORDER)
    }

    fn handoff(&self) -> Pin<Box<dyn Future<Output = Result<String, ApiError>> + Send + '_>> {
        Box::pin(async move {
            if !self.allow_handoff {
                return Err(ApiError(StatusCode::FORBIDDEN, "本人未允许服务端接续。"));
            }
            let mut journal = self.journal.lock().await;
            while !journal.finished {
                journal.ready()?;
                if is_final_turn(&journal.turns) {
                    let db = self.state.write_connection()?;
                    journal.mark(&db, "finish")?;
                    break;
                }
                let pending_calls: Vec<DeviceCall> = journal
                    .turns
                    .iter()
                    .flat_map(|t| t.calls.iter())
                    .filter(|c| !journal.receipts.contains_key(&c.id))
                    .cloned()
                    .collect();
                if pending_calls.iter().any(|c| self.is_local_tool(&c.name)) {
                    return Err(NEEDS_DEVICE);
                }
                for call in pending_calls {
                    let _ = self.run_tool(&mut journal, &call.id, None).await?;
                }
                let next_round = journal.turns.len() as u32;
                let _ = self.run_generate(&mut journal, next_round, true).await?;
            }
            let ans = collect_answer(&journal.turns);
            *self.answer_cache.lock().unwrap() = Some(ans.clone());
            Ok(ans)
        })
    }
}

// ---------- In-Memory Device Broker & Lease Supervisor ----------

/// Metadata describing a personal device execution run.
#[derive(Clone, Debug)]
pub struct DispatchRun {
    pub run_id: String,
    pub room_id: String,
    pub user_id: String,
    pub device_id: String,
    pub prompt: String,
    pub allow_handoff: bool,
}

#[derive(Clone)]
struct InFlightStep {
    key: String,
    result_rx: watch::Receiver<Option<Result<DeviceStepResult, (StatusCode, &'static str)>>>,
}

struct DeliveryInner {
    lease: Option<(String, i64)>,
    wait_until: i64,
    handoff: bool,
    transferring: bool,
    in_flight: Option<InFlightStep>,
    settled: bool,
    settle_tx: Option<oneshot::Sender<Result<String, ApiError>>>,
}

struct ActiveDelivery {
    state: Snapshot,
    run: DispatchRun,
    session: Arc<dyn DeviceSession>,
    tools: Vec<DeviceToolSpec>,
    required_local_tools: Vec<String>,
    deadline: i64,
    inner: Mutex<DeliveryInner>,
    wakeup: Arc<Notify>,
}

/// Thread-safe personal device dispatch broker with `tokio::sync::Notify` wakeups and SQLite
/// durability in `device_dispatch` & `device_registrations`.
pub struct DeviceBroker {
    active: Mutex<HashMap<String, Arc<ActiveDelivery>>>,
    closed: Mutex<bool>,
    wakeup: Arc<Notify>,
}

impl Default for DeviceBroker {
    fn default() -> Self {
        Self::new()
    }
}

#[allow(private_interfaces)]
impl DeviceBroker {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
            closed: Mutex::new(false),
            wakeup: Arc::new(Notify::new()),
        }
    }

    pub fn wakeup(&self) -> Arc<Notify> {
        self.wakeup.clone()
    }

    fn verify_target(
        state: &Snapshot,
        run: &DispatchRun,
    ) -> Result<(DeviceInfo, Option<String>), ApiError> {
        let db = state.read_connection()?;
        let device = registered_device(&db, &run.user_id, &run.device_id)?;
        let row: Option<(String, Option<String>)> = db
            .query_row(
                "SELECT state, origin FROM device_dispatch WHERE runId=?1 AND deviceId=?2",
                params![&run.run_id, &device.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let dispatch_state = row.as_ref().map(|(s, _)| s.clone());
        let origin = row.as_ref().and_then(|(_, o)| o.as_deref());
        let allowed = origin == Some("local")
            || (origin == Some("remote") && device.local_only != Some(true));
        if dispatch_state.as_deref() != Some("finished") && !allowed {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "设备授权已变更，请在获准设备上重新生成",
            ));
        }
        Ok((device, dispatch_state))
    }

    fn record_dispatch_state(
        state: &Snapshot,
        run_id: &str,
        device_id: &str,
        new_state: &str,
        ack: Option<&str>,
    ) {
        if let Ok(db) = state.write_connection() {
            let _ = db.execute(
                "UPDATE device_dispatch SET state=?1, receipt=?2 WHERE runId=?3 AND deviceId=?4",
                params![new_state, ack, run_id, device_id],
            );
        }
    }

    /// Synchronously persist terminal device completion (`device_dispatch`, `chat_messages`,
    /// `chat_runs`, and `agent_runs`) BEFORE `POST /api/device-runs/{runId}/step` returns `done`
    /// so immediate `GET /api/agent/runs/{runId}` reads are 100% race-free.
    fn finalize_device_run(
        state: &Snapshot,
        run_id: &str,
        room_id: &str,
        device_id: &str,
        ack: &str,
        answer: &str,
    ) {
        let Ok(mut db) = state.write_connection() else {
            return;
        };
        let Ok(tx) = db.transaction_with_behavior(TransactionBehavior::Immediate) else {
            return;
        };
        let now = now_ms();
        let _ = tx.execute(
            "UPDATE device_dispatch SET state='finished', receipt=?1 WHERE runId=?2 AND deviceId=?3",
            params![ack, run_id, device_id],
        );
        let _ = tx.execute(
            "UPDATE chat_messages SET text=?1, status='sent', version=version+1
             WHERE runId=?2 AND conversationId=?3 AND status<>'sent'",
            params![answer, run_id, room_id],
        );
        let _ = tx.execute(
            "UPDATE chat_runs SET status='done' WHERE id=?1 AND status IN ('queued','running')",
            [run_id],
        );
        let _ = tx.execute(
            "UPDATE chat_rooms SET updatedAt=?1 WHERE id=?2",
            params![now, room_id],
        );
        let _ = tx.execute(
            "UPDATE agent_runs
             SET progress = json_set(
                 progress,
                 '$.status', 'succeeded',
                 '$.runtime', 'device',
                 '$.durationMs', max(0, ?1 - startedAt),
                 '$.summary', '回复已完成'
             )
             WHERE runId=?2",
            params![now, run_id],
        );
        let _ = tx.commit();
    }

    /// Dispatch a personal device run and await its authoritative final answer (or error).
    pub async fn dispatch(
        self: &Arc<Self>,
        state: Snapshot,
        run: DispatchRun,
        session: Arc<dyn DeviceSession>,
        mut cancel_rx: watch::Receiver<bool>,
    ) -> Result<String, ApiError> {
        if *self.closed.lock().unwrap() {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "任务已停止或对话权限已变更",
            ));
        }
        let (device, previous) = Self::verify_target(&state, &run)?;
        if previous.as_deref() == Some("finished") {
            return session.answer();
        }
        if previous.as_deref() == Some("disabled") {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "目标设备已停用，请重新选择设备",
            ));
        }
        if previous.as_deref() == Some("failed") {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "设备执行失败，请重试或选择服务端",
            ));
        }

        let tools = session.tools();
        let required_local_tools: Vec<String> = LOCAL_TOOL_NAMES
            .iter()
            .filter(|&&name| tools.iter().any(|t| t.name == name))
            .map(|&s| s.to_owned())
            .collect();

        let (settle_tx, settle_rx) = oneshot::channel();
        let now = now_ms();
        let initial_handoff = previous.as_deref() == Some("handoff");
        let delivery = Arc::new(ActiveDelivery {
            state: state.clone(),
            run: run.clone(),
            session,
            tools,
            required_local_tools,
            deadline: now + RUN_LIMIT_MS,
            inner: Mutex::new(DeliveryInner {
                lease: None,
                wait_until: now + CLAIM_WINDOW_MS,
                handoff: initial_handoff,
                transferring: false,
                in_flight: None,
                settled: false,
                settle_tx: Some(settle_tx),
            }),
            wakeup: self.wakeup.clone(),
        });

        {
            let mut active = self.active.lock().unwrap();
            if active.contains_key(&run.device_id) {
                return Err(ApiError(StatusCode::CONFLICT, "目标设备正在执行其他任务"));
            }
            active.insert(run.device_id.clone(), delivery.clone());
        }

        // Notify user's sync stream that a device job is ready.
        if initial_handoff {
            self.maybe_start_handoff(&delivery);
        } else if !device.online && run.allow_handoff {
            self.mark_offline_delivery(&delivery, None);
        } else if let Ok(db) = state.write_connection() {
            let _ = db.execute(
                "INSERT INTO auth_changes(user_id, seq, kind, key)
                 SELECT ?1, coalesce(max(seq), 0) + 1, 'device', ?2 FROM auth_changes WHERE user_id=?1",
                params![&run.user_id, &run.device_id],
            );
        }
        self.wakeup.notify_waiters();

        // Spawn 1s supervision loop for claim/lease/run timeout & cancellation.
        let broker_bg = self.clone();
        let delivery_bg = delivery.clone();
        let supervisor = tokio::spawn(async move {
            let mut tick = interval(Duration::from_secs(1));
            loop {
                tokio::select! {
                    _ = tick.tick() => {
                        if !broker_bg.check_delivery(&delivery_bg) {
                            return;
                        }
                    }
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            broker_bg.settle_delivery(
                                &delivery_bg,
                                Err(ApiError(StatusCode::CONFLICT, "已停止回复")),
                            );
                            return;
                        }
                    }
                }
            }
        });

        let result = settle_rx
            .await
            .unwrap_or(Err(ApiError(StatusCode::CONFLICT, "已停止回复")));
        supervisor.abort();
        result
    }

    fn settle_delivery(&self, delivery: &Arc<ActiveDelivery>, result: Result<String, ApiError>) {
        let tx = {
            let mut guard = delivery.inner.lock().unwrap();
            if guard.settled {
                return;
            }
            guard.settled = true;
            guard.settle_tx.take()
        };
        {
            let mut active = self.active.lock().unwrap();
            if active
                .get(&delivery.run.device_id)
                .is_some_and(|cur| Arc::ptr_eq(cur, delivery))
            {
                active.remove(&delivery.run.device_id);
            }
        }
        delivery.wakeup.notify_waiters();
        if let Some(tx) = tx {
            let _ = tx.send(result);
        }
    }

    fn maybe_start_handoff(self: &Arc<Self>, delivery: &Arc<ActiveDelivery>) {
        {
            let mut guard = delivery.inner.lock().unwrap();
            if !guard.handoff || guard.in_flight.is_some() || guard.transferring || guard.settled {
                return;
            }
            guard.transferring = true;
        }
        let broker = self.clone();
        let d = delivery.clone();
        tokio::spawn(async move {
            if !d.run.allow_handoff {
                broker.settle_delivery(&d, Err(EXPIRED_LEASE));
                return;
            }
            if !broker.check_delivery(&d) {
                return;
            }
            match d.session.handoff().await {
                Ok(answer) => {
                    if broker.check_delivery(&d) {
                        broker.settle_delivery(&d, Ok(answer));
                    }
                }
                Err(err) => broker.settle_delivery(&d, Err(err)),
            }
        });
    }

    fn mark_offline_delivery(self: &Arc<Self>, delivery: &Arc<ActiveDelivery>, ack: Option<&str>) {
        let should_transfer = {
            let mut guard = delivery.inner.lock().unwrap();
            if guard.handoff || guard.settled {
                return;
            }
            if delivery.run.allow_handoff {
                Self::record_dispatch_state(
                    &delivery.state,
                    &delivery.run.run_id,
                    &delivery.run.device_id,
                    "handoff",
                    ack,
                );
                guard.handoff = true;
                guard.lease = None;
                true
            } else {
                if let Some(receipt) = ack {
                    Self::record_dispatch_state(
                        &delivery.state,
                        &delivery.run.run_id,
                        &delivery.run.device_id,
                        "waiting",
                        Some(receipt),
                    );
                }
                if guard.lease.is_some() {
                    guard.wait_until = now_ms() + CLAIM_WINDOW_MS;
                }
                guard.lease = None;
                false
            }
        };
        if should_transfer {
            self.maybe_start_handoff(delivery);
        }
    }

    fn check_delivery(self: &Arc<Self>, delivery: &Arc<ActiveDelivery>) -> bool {
        if delivery.inner.lock().unwrap().settled {
            return false;
        }
        let target = match Self::verify_target(&delivery.state, &delivery.run) {
            Ok((device, _)) => device,
            Err(err) => {
                self.settle_delivery(delivery, Err(err));
                return false;
            }
        };
        let now = now_ms();
        if now >= delivery.deadline {
            self.settle_delivery(
                delivery,
                Err(ApiError(
                    StatusCode::GATEWAY_TIMEOUT,
                    "设备任务执行超时，请重试",
                )),
            );
            return false;
        }
        let (is_handoff, lease_expired_or_offline, wait_expired) = {
            let guard = delivery.inner.lock().unwrap();
            if guard.handoff {
                (true, false, false)
            } else {
                let lease_bad = guard
                    .lease
                    .as_ref()
                    .is_some_and(|(_, exp)| now >= *exp || !target.online);
                let wait_bad = guard.lease.is_none() && now >= guard.wait_until;
                (false, lease_bad, wait_bad)
            }
        };
        if !is_handoff {
            if delivery
                .required_local_tools
                .iter()
                .any(|req| !target.tools.contains(req))
            {
                self.settle_delivery(
                    delivery,
                    Err(ApiError(
                        StatusCode::FORBIDDEN,
                        "设备权限已变更，请重新发送",
                    )),
                );
                return false;
            }
            if lease_expired_or_offline {
                self.mark_offline_delivery(delivery, None);
            } else if wait_expired {
                if !delivery.run.allow_handoff {
                    self.settle_delivery(
                        delivery,
                        Err(ApiError(
                            StatusCode::GATEWAY_TIMEOUT,
                            "等待设备超时，请打开目标设备后重试或选择服务端",
                        )),
                    );
                    return false;
                }
                self.mark_offline_delivery(delivery, None);
            }
        }
        !delivery.inner.lock().unwrap().settled
    }

    pub fn claim(self: &Arc<Self>, device_id: &str) -> Option<DeviceJob> {
        let delivery = self.active.lock().unwrap().get(device_id).cloned()?;
        if !self.check_delivery(&delivery) {
            return None;
        }
        let mut guard = delivery.inner.lock().unwrap();
        if guard.handoff || (guard.lease.is_none() && guard.in_flight.is_some()) || guard.settled {
            return None;
        }
        let (token, _) = guard
            .lease
            .get_or_insert_with(|| (Uuid::new_v4().to_string(), now_ms() + LEASE_WINDOW_MS));
        Some(DeviceJob {
            run_id: delivery.run.run_id.clone(),
            room_id: delivery.run.room_id.clone(),
            device_id: delivery.run.device_id.clone(),
            lease: token.clone(),
            prompt: delivery.run.prompt.clone(),
            tools: delivery.tools.clone(),
            allow_handoff: delivery.run.allow_handoff,
        })
    }

    pub fn offline(self: &Arc<Self>, device_id: &str) {
        if let Some(delivery) = self.active.lock().unwrap().get(device_id).cloned() {
            self.mark_offline_delivery(&delivery, None);
        }
    }

    fn current_delivery(
        &self,
        device_id: &str,
        run_id: &str,
    ) -> Result<Arc<ActiveDelivery>, ApiError> {
        let delivery = self
            .active
            .lock()
            .unwrap()
            .get(device_id)
            .cloned()
            .ok_or(EXPIRED_LEASE)?;
        if delivery.run.run_id != run_id {
            return Err(EXPIRED_LEASE);
        }
        Ok(delivery)
    }

    fn verify_lease(
        self: &Arc<Self>,
        delivery: &Arc<ActiveDelivery>,
        lease: &str,
    ) -> Result<(), ApiError> {
        if !self.check_delivery(delivery) {
            return Err(EXPIRED_LEASE);
        }
        let guard = delivery.inner.lock().unwrap();
        if guard.lease.as_ref().map(|(t, _)| t.as_str()) != Some(lease) {
            return Err(EXPIRED_LEASE);
        }
        Ok(())
    }

    pub fn renew(
        self: &Arc<Self>,
        device_id: &str,
        run_id: &str,
        lease: &str,
    ) -> Result<(), ApiError> {
        let delivery = self.current_delivery(device_id, run_id)?;
        self.verify_lease(&delivery, lease)?;
        let mut guard = delivery.inner.lock().unwrap();
        if let Some((_, ref mut exp)) = guard.lease {
            *exp = now_ms() + LEASE_WINDOW_MS;
        }
        Ok(())
    }

    pub fn release(
        self: &Arc<Self>,
        device_id: &str,
        run_id: &str,
        lease: &str,
        reason: ReleaseReason,
    ) -> Result<(), ApiError> {
        let delivery = self.current_delivery(device_id, run_id)?;
        self.verify_lease(&delivery, lease)?;
        let ack = dispatch_receipt(lease, reason.as_str());
        if reason == ReleaseReason::Background {
            self.mark_offline_delivery(&delivery, Some(&ack));
            return Ok(());
        }
        Self::record_dispatch_state(
            &delivery.state,
            run_id,
            device_id,
            reason.as_str(),
            Some(&ack),
        );
        let msg = if reason == ReleaseReason::Disabled {
            "目标设备已停用，请重新选择设备"
        } else {
            "设备执行失败，请重试或选择服务端"
        };
        self.settle_delivery(&delivery, Err(ApiError(StatusCode::CONFLICT, msg)));
        Ok(())
    }

    pub async fn step(
        self: &Arc<Self>,
        device_id: &str,
        run_id: &str,
        lease: &str,
        input: DeviceStep,
    ) -> Result<DeviceStepResult, ApiError> {
        let delivery = self.current_delivery(device_id, run_id)?;
        self.verify_lease(&delivery, lease)?;
        {
            let mut guard = delivery.inner.lock().unwrap();
            if let Some((_, ref mut exp)) = guard.lease {
                *exp = now_ms() + LEASE_WINDOW_MS;
            }
        }

        let key = serde_json::to_string(&input).map_err(|_| INTERNAL_ERROR)?;
        let mut existing_rx = None;
        let result_tx = {
            let mut guard = delivery.inner.lock().unwrap();
            if let Some(ref active_step) = guard.in_flight {
                if active_step.key != key {
                    return Err(ApiError(StatusCode::CONFLICT, "上一项设备操作仍在执行"));
                }
                existing_rx = Some(active_step.result_rx.clone());
                None
            } else {
                let (tx, rx) = watch::channel(None);
                guard.in_flight = Some(InFlightStep { key, result_rx: rx });
                Some(tx)
            }
        };

        if let Some(mut rx) = existing_rx {
            loop {
                if let Some(res) = rx.borrow().clone() {
                    return res.map_err(|(code, msg)| ApiError(code, msg));
                }
                if rx.changed().await.is_err() {
                    return Err(EXPIRED_LEASE);
                }
            }
        }

        let tx = result_tx.expect("new in-flight step has sender");
        let is_finish = matches!(input, DeviceStep::Finish);
        let outcome: Result<DeviceStepResult, ApiError> = async {
            match delivery.session.step(input).await {
                Ok(res) => {
                    self.verify_lease(&delivery, lease)?;
                    if is_finish {
                        if !matches!(res, DeviceStepResult::Done) {
                            return Err(ApiError(StatusCode::CONFLICT, "设备任务尚未完成"));
                        }
                        let answer = delivery.session.answer()?;
                        Self::finalize_device_run(
                            &delivery.state,
                            run_id,
                            &delivery.run.room_id,
                            device_id,
                            &dispatch_receipt(lease, "finish"),
                            &answer,
                        );
                        self.settle_delivery(&delivery, Ok(answer));
                    }
                    Ok(res)
                }
                Err(err) => {
                    self.verify_lease(&delivery, lease)?;
                    if matches!(err.0, StatusCode::BAD_REQUEST | StatusCode::CONFLICT) {
                        return Err(err);
                    }
                    let cloned = ApiError(err.0, err.1);
                    self.settle_delivery(&delivery, Err(err));
                    Err(cloned)
                }
            }
        }
        .await;

        {
            let mut guard = delivery.inner.lock().unwrap();
            guard.in_flight = None;
        }
        let wire = outcome.as_ref().map(Clone::clone).map_err(|e| (e.0, e.1));
        let _ = tx.send(Some(wire));
        self.maybe_start_handoff(&delivery);
        outcome
    }

    pub fn cancel_run(&self, user_id: &str, run_id: &str) -> bool {
        let target = {
            let active = self.active.lock().unwrap();
            active
                .values()
                .find(|d| d.run.run_id == run_id && d.run.user_id == user_id)
                .cloned()
        };
        if let Some(delivery) = target {
            self.settle_delivery(&delivery, Err(ApiError(StatusCode::CONFLICT, "已停止回复")));
            true
        } else {
            false
        }
    }

    pub fn cancel_device(&self, device_id: &str) {
        let target = self.active.lock().unwrap().get(device_id).cloned();
        if let Some(delivery) = target {
            self.settle_delivery(
                &delivery,
                Err(ApiError(
                    StatusCode::CONFLICT,
                    "目标设备已停用，请重新选择设备",
                )),
            );
        }
    }

    pub fn acknowledged(
        db: &Connection,
        device_id: &str,
        run_id: &str,
        lease: &str,
        action: &str,
    ) -> Result<bool, ApiError> {
        Ok(db
            .prepare_cached(
                "SELECT 1 FROM device_dispatch WHERE runId=?1 AND deviceId=?2 AND receipt=?3",
            )?
            .exists(params![run_id, device_id, dispatch_receipt(lease, action)])?)
    }

    pub fn close(&self) {
        *self.closed.lock().unwrap() = true;
        let deliveries: Vec<Arc<ActiveDelivery>> =
            self.active.lock().unwrap().values().cloned().collect();
        for delivery in deliveries {
            self.settle_delivery(&delivery, Err(ApiError(StatusCode::CONFLICT, "已停止回复")));
        }
    }
}

// ---------- Personal Device HTTP Handlers ----------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyBody {}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LeaseCredentials {
    device_id: String,
    lease: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StepInput {
    device_id: String,
    lease: String,
    step: DeviceStep,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReleaseInput {
    device_id: String,
    lease: String,
    reason: ReleaseReason,
}

fn valid_id(value: &str) -> bool {
    let units = value.encode_utf16().count();
    (1..=256).contains(&units) && !value.trim().is_empty() && !value.contains('\0')
}

fn verify_auth_session(
    state: &Snapshot,
    session: &AuthSession,
    user: &User,
) -> Result<(), ApiError> {
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(UNAUTHORIZED);
    }
    Ok(())
}

async fn register_handler(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    body: Bytes,
) -> Result<Json<DeviceInfo>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_auth_session(&state, &session, &user)?;
    let input: DeviceRegistration = serde_json::from_slice(&body).map_err(|_| BAD_REQUEST)?;
    let name = input.name.trim().to_owned();
    let name_units = name.encode_utf16().count();
    if !(1..=64).contains(&name_units)
        || name.contains('\0')
        || input.tools.len() > LOCAL_TOOL_NAMES.len()
        || input
            .tools
            .iter()
            .any(|t| !LOCAL_TOOL_NAMES.contains(&t.as_str()))
    {
        return Err(BAD_REQUEST);
    }
    let mut deduped = Vec::with_capacity(input.tools.len());
    let mut seen = HashSet::new();
    for tool in input.tools {
        if seen.insert(tool.clone()) {
            deduped.push(tool);
        }
    }
    let tools_json = serde_json::to_string(&deduped).map_err(|_| INTERNAL_ERROR)?;
    let local_only = i64::from(input.local_only.unwrap_or(false));
    let platform = input.platform.as_str().to_owned();

    let info = spawn_blocking(move || -> Result<DeviceInfo, ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = tx
            .query_row(
                "INSERT INTO device_registrations
                   (id, userId, sessionId, name, platform, tools, lastSeen, presence, localOnly)
                 SELECT ?1, userId, id, ?2, ?3, ?4, ?5, 'foreground', ?6
                 FROM auth_session
                 WHERE userId=?7 AND id=?8 AND julianday(expiresAt)>julianday('now')
                 ON CONFLICT(sessionId) DO UPDATE SET
                   name=excluded.name,
                   platform=excluded.platform,
                   tools=excluded.tools,
                   lastSeen=excluded.lastSeen,
                   presence=excluded.presence,
                   localOnly=excluded.localOnly
                 RETURNING *",
                params![
                    Uuid::new_v4().to_string(),
                    &name,
                    &platform,
                    &tools_json,
                    now_ms(),
                    local_only,
                    &user.id,
                    &session.session_id
                ],
                device_info_from_row,
            )
            .optional()?
            .ok_or(UNAUTHORIZED)?;
        tx.commit()?;
        Ok(row)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    Ok(Json(info))
}

async fn list_handler(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
) -> Result<Json<Vec<DeviceInfo>>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_auth_session(&state, &session, &user)?;
    let list = spawn_blocking(move || -> Result<Vec<DeviceInfo>, ApiError> {
        let db = state.read_connection()?;
        let mut stmt = db.prepare(
            "SELECT d.* FROM device_registrations d
             JOIN auth_session s ON s.id=d.sessionId AND s.userId=d.userId
             WHERE d.userId=?1 AND julianday(s.expiresAt)>julianday('now')
               AND (d.localOnly=0 OR d.sessionId=?2)
             ORDER BY d.lastSeen DESC",
        )?;
        let rows = stmt
            .query_map(params![&user.id, &session.session_id], device_info_from_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(list))
}

async fn delete_device_handler(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(broker): Extension<Arc<DeviceBroker>>,
    Path(device_id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_auth_session(&state, &session, &user)?;
    let device_id_c = device_id.clone();
    let deleted = spawn_blocking(move || -> Result<bool, ApiError> {
        let db = state.write_connection()?;
        let changed = db.execute(
            "DELETE FROM device_registrations WHERE id=?1 AND userId=?2",
            params![&device_id_c, &user.id],
        )?;
        Ok(changed > 0)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    if !deleted {
        return Err(ApiError(StatusCode::NOT_FOUND, "设备不存在"));
    }
    broker.cancel_device(&device_id);
    Ok(StatusCode::NO_CONTENT)
}

async fn claim_handler(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(broker): Extension<Arc<DeviceBroker>>,
    Path(device_id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_auth_session(&state, &session, &user)?;
    let _: EmptyBody = serde_json::from_slice(&body).map_err(|_| BAD_REQUEST)?;
    let state_chk = state.clone();
    let device_id_c = device_id.clone();
    spawn_blocking(move || -> Result<(), ApiError> {
        let db = state.write_connection()?;
        check_device_session(&db, &user.id, &session.session_id, &device_id_c)?;
        heartbeat_device(&db, &device_id_c, "foreground")
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    let mut job = broker.claim(&device_id);
    if job.is_none() {
        let wakeup = broker.wakeup();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let notified = wakeup.notified();
            job = broker.claim(&device_id);
            if job.is_some() {
                break;
            }
            let st_q = state_chk.clone();
            let dev_q = device_id.clone();
            let has_pending = spawn_blocking(move || -> bool {
                let Ok(db) = st_q.read_connection() else {
                    return false;
                };
                db.prepare_cached(
                    "SELECT 1 FROM device_dispatch d
                     JOIN chat_runs r ON r.id=d.runId
                     WHERE d.deviceId=?1 AND d.state IN ('waiting','handoff')
                       AND r.status IN ('queued','running')
                     LIMIT 1",
                )
                .and_then(|mut s| s.exists([&dev_q]))
                .unwrap_or(false)
            })
            .await
            .unwrap_or(false);
            if !has_pending || tokio::time::Instant::now() >= deadline {
                break;
            }
            let _ = tokio::time::timeout_at(deadline, notified).await;
        }
    }
    Ok(Json(json!({ "job": job })))
}

async fn offline_handler(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(broker): Extension<Arc<DeviceBroker>>,
    Path(device_id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_auth_session(&state, &session, &user)?;
    let _: EmptyBody = serde_json::from_slice(&body).map_err(|_| BAD_REQUEST)?;
    let device_id_c = device_id.clone();
    spawn_blocking(move || -> Result<(), ApiError> {
        let db = state.write_connection()?;
        check_device_session(&db, &user.id, &session.session_id, &device_id_c)?;
        heartbeat_device(&db, &device_id_c, "offline")
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    broker.offline(&device_id);
    Ok(Json(json!({ "ok": true })))
}

async fn ping_handler(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(broker): Extension<Arc<DeviceBroker>>,
    Path(run_id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_auth_session(&state, &session, &user)?;
    let input: LeaseCredentials = serde_json::from_slice(&body).map_err(|_| BAD_REQUEST)?;
    if !valid_id(&input.device_id) || !valid_id(&input.lease) {
        return Err(BAD_REQUEST);
    }
    let state_c = state.clone();
    let dev_c = input.device_id.clone();
    spawn_blocking(move || -> Result<(), ApiError> {
        let db = state_c.read_connection()?;
        check_device_session(&db, &user.id, &session.session_id, &dev_c)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    broker.renew(&input.device_id, &run_id, &input.lease)?;

    let dev_c = input.device_id;
    spawn_blocking(move || -> Result<(), ApiError> {
        let db = state.write_connection()?;
        heartbeat_device(&db, &dev_c, "foreground")
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    Ok(Json(json!({ "ok": true })))
}

async fn step_handler(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(broker): Extension<Arc<DeviceBroker>>,
    Path(run_id): Path<String>,
    body: Bytes,
) -> Result<Json<DeviceStepResult>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_auth_session(&state, &session, &user)?;
    let input: StepInput = serde_json::from_slice(&body).map_err(|_| BAD_REQUEST)?;
    if !valid_id(&input.device_id) || !valid_id(&input.lease) {
        return Err(BAD_REQUEST);
    }
    if let DeviceStep::Tool {
        ref call_id,
        ref local,
    } = input.step
    {
        let units = call_id.encode_utf16().count();
        if !(1..=512).contains(&units) || call_id.contains('\0') {
            return Err(BAD_REQUEST);
        }
        if let Some(loc) = local
            && loc.text.encode_utf16().count() > 100_000
        {
            return Err(BAD_REQUEST);
        }
    }

    let is_finish = matches!(input.step, DeviceStep::Finish);
    let state_c = state.clone();
    let dev_c = input.device_id.clone();
    let run_c = run_id.clone();
    let lease_c = input.lease.clone();
    let already_acked = spawn_blocking(move || -> Result<bool, ApiError> {
        let db = state_c.read_connection()?;
        check_device_session(&db, &user.id, &session.session_id, &dev_c)?;
        if is_finish {
            DeviceBroker::acknowledged(&db, &dev_c, &run_c, &lease_c, "finish")
        } else {
            Ok(false)
        }
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    if already_acked {
        return Ok(Json(DeviceStepResult::Done));
    }

    let dev_hb = input.device_id.clone();
    let state_hb = state.clone();
    let result = broker
        .step(&input.device_id, &run_id, &input.lease, input.step)
        .await?;
    let _ = spawn_blocking(move || -> Result<(), ApiError> {
        let db = state_hb.write_connection()?;
        heartbeat_device(&db, &dev_hb, "foreground")
    })
    .await;
    Ok(Json(result))
}

async fn release_handler(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(broker): Extension<Arc<DeviceBroker>>,
    Path(run_id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_auth_session(&state, &session, &user)?;
    let input: ReleaseInput = serde_json::from_slice(&body).map_err(|_| BAD_REQUEST)?;
    if !valid_id(&input.device_id) || !valid_id(&input.lease) {
        return Err(BAD_REQUEST);
    }

    let state_c = state.clone();
    let dev_c = input.device_id.clone();
    let run_c = run_id.clone();
    let lease_c = input.lease.clone();
    let reason_str = input.reason.as_str().to_owned();
    let already_acked = spawn_blocking(move || -> Result<bool, ApiError> {
        let db = state_c.read_connection()?;
        check_device_session(&db, &user.id, &session.session_id, &dev_c)?;
        DeviceBroker::acknowledged(&db, &dev_c, &run_c, &lease_c, &reason_str)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    if !already_acked {
        broker.release(&input.device_id, &run_id, &input.lease, input.reason)?;
        if input.reason != ReleaseReason::Failed {
            let presence = if input.reason == ReleaseReason::Disabled {
                "disabled"
            } else {
                "offline"
            };
            let dev_hb = input.device_id;
            spawn_blocking(move || -> Result<(), ApiError> {
                let db = state.write_connection()?;
                heartbeat_device(&db, &dev_hb, presence)
            })
            .await
            .map_err(|_| INTERNAL_ERROR)??;
        }
    }
    Ok(Json(json!({ "ok": true })))
}

async fn run_status_handler(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_auth_session(&state, &session, &user)?;
    let status = spawn_blocking(move || -> Result<Value, ApiError> {
        let db = state.read_connection()?;
        let row: Option<(String, String, Option<String>)> = db
            .query_row(
                "SELECT dd.deviceId, dd.state, dd.origin
                 FROM device_dispatch dd
                 JOIN device_registrations dr ON dr.id=dd.deviceId
                 WHERE dd.runId=?1 AND dr.userId=?2",
                params![&run_id, &user.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((device_id, dispatch_state, origin)) = row else {
            return Err(ApiError(StatusCode::NOT_FOUND, "设备任务不存在"));
        };
        let steps_count: i64 = db.query_row(
            "SELECT count(*) FROM agent_device_steps WHERE runId=?",
            [&run_id],
            |r| r.get(0),
        )?;
        Ok(json!({
            "runId": run_id,
            "deviceId": device_id,
            "state": dispatch_state,
            "origin": origin,
            "steps": steps_count,
        }))
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(status))
}

async fn cancel_run_handler(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(broker): Extension<Arc<DeviceBroker>>,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_auth_session(&state, &session, &user)?;
    let cancelled = broker.cancel_run(&user.id, &run_id);
    Ok(Json(json!({ "ok": true, "cancelled": cancelled })))
}

/// Authenticated personal device & device-run router (mounted behind personal session auth).
#[allow(private_interfaces)]
pub fn personal_router(broker: Arc<DeviceBroker>) -> Router<Snapshot> {
    Router::new()
        .route("/api/devices/register", post(register_handler))
        .route("/api/devices", get(list_handler))
        .route("/api/devices/{deviceId}", delete(delete_device_handler))
        .route("/api/devices/{deviceId}/claim", post(claim_handler))
        .route("/api/devices/{deviceId}/offline", post(offline_handler))
        .route("/api/device-runs/{runId}", get(run_status_handler))
        .route("/api/device-runs/{runId}/ping", post(ping_handler))
        .route("/api/device-runs/{runId}/step", post(step_handler))
        .route("/api/device-runs/{runId}/release", post(release_handler))
        .route("/api/device-runs/{runId}/cancel", post(cancel_run_handler))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(Extension(broker))
}

/// Combined authenticated router (personal devices + community device admin routes).
/// Note: mount `community::device_router(queue)` separately BEFORE personal session auth so
/// community devices authenticate solely with their independent revocable Bearer token (ADR 0024).
#[allow(private_interfaces)]
pub fn router(
    broker: Arc<DeviceBroker>,
    community_queue: Arc<community::CommunityQueue>,
) -> Router<Snapshot> {
    personal_router(broker).merge(community::admin_router(community_queue))
}
