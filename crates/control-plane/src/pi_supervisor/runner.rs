//! Pi Worker execution runners:
//! 1. `RustHostToolDispatcher` — verifies live SQLite ACL/session & executes authorized internal
//!    domain tools (`personal`, `social`, `community`, `dataspace`) on behalf of `host.tool_call`
//!    (worker NEVER touches `app.sqlite`!).
//! 2. `PiModelTurnExecutor` — implements `crate::devices::ModelTurnExecutor` so ADR 0023 device
//!    `generate` turns execute via `PiSupervisor::turn_stream` + `models::metering`.
//! 3. `ChatRunPump` — background `chat_runs` consumer listening to `social::subscribe_run_wakeups()`
//!    + startup recovery scan of pending `chat_runs`, enforcing live group audience visibility,
//!      budget reservation, streaming delta persistence, settlement, and cancellation.
use std::{
    collections::HashMap,
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use axum::http::StatusCode;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use tokio::{
    sync::{mpsc, watch},
    task::{JoinHandle, spawn_blocking},
};
use uuid::Uuid;

use crate::{
    ApiError, INTERNAL_ERROR, Snapshot,
    community::reports::attendance_report,
    devices::{
        DeviceBroker, DeviceCall, DeviceOutcome, DeviceToolSpec, DeviceTurn, DispatchRun,
        JournaledDeviceSession, ModelTurnExecutor, ModelTurnRequest,
    },
    models::{
        ModelRuntime,
        metering::{
            BillingSubject, Catalog, CatalogModel, RawUsage, check_model_recovery, notify_change,
            now_ms, reject_call, reserve_call, select_model, settle_call, sha256_hex,
        },
    },
    pi_supervisor::{
        HostToolCallback, PiError, PiSupervisor,
        framing::{
            HostToolCallParams, HostToolCallResult, RunStartParams, RunStreamEvent,
            TurnStreamParams, UsageSummary, WorkerModelConfig, WorkerToolDefinition,
        },
    },
    social::subscribe_run_wakeups,
};

const MAX_TOOL_OUTPUT_BYTES: usize = 24_000;
const MAX_REPLY_BYTES: usize = 32_768;

// ============================================================================
// Authorized Internal Domain Tool Dispatcher (`host.tool_call`)
// ============================================================================

#[derive(Clone, Debug)]
pub struct ToolRunScope {
    pub run_id: String,
    pub room_id: String,
    pub room_kind: String,
    pub requester_id: String,
    pub requester_role: String,
    pub agent_id: String,
    pub audience_version: i64,
    pub allowed_tools: Vec<String>,
}

/// Executes internal domain tools strictly through Rust SQLite ACL checks (worker NEVER touches app.sqlite).
#[allow(private_interfaces)]
pub fn execute_domain_tool(
    state: &Snapshot,
    scope: &ToolRunScope,
    name: &str,
    arguments: &Value,
) -> HostToolCallResult {
    if !scope.allowed_tools.is_empty() && !scope.allowed_tools.iter().any(|t| t == name) {
        return HostToolCallResult {
            ok: false,
            content: None,
            error: Some(format!("工具 {name} 未在本次运行获准。")),
        };
    }

    let db = match state.write_connection() {
        Ok(db) => db,
        Err(_) => {
            return HostToolCallResult {
                ok: false,
                content: None,
                error: Some("服务暂时不可用。".into()),
            };
        }
    };

    // Re-verify live account & room audience before running any tool.
    if let Err(msg) = verify_live_run_scope(&db, scope) {
        return HostToolCallResult {
            ok: false,
            content: None,
            error: Some(msg),
        };
    }

    let res = match name {
        "personal_memories_list" | "list_memories" => tool_list_personal(&db, scope, "memory"),
        "personal_skills_list" | "list_skills" => tool_list_personal(&db, scope, "skill"),
        "personal_plans_list" | "list_plans" => tool_list_personal(&db, scope, "plan"),
        "social_groups_list" | "list_groups" => tool_list_groups(&db, scope),
        "community_events_list" | "list_events" => {
            tool_community_events(&db, state.community, scope)
        }
        "community_polls_list" | "list_polls" => tool_community_polls(&db, state.community, scope),
        "community_appointments_list" | "list_appointments" => {
            tool_community_appointments(&db, state.community, scope)
        }
        "community_attendance_report" | "attendance_report" => {
            tool_community_report(&db, state.community, scope, arguments)
        }
        "dataspace_records_list" => tool_dataspace_list(&db, scope, arguments),
        "dataspace_records_upsert" => tool_dataspace_upsert(&db, scope, arguments),
        _ => Err(format!("不支持的服务端工具：{name}")),
    };

    match res {
        Ok(content) => {
            if content.len() > MAX_TOOL_OUTPUT_BYTES {
                HostToolCallResult {
                    ok: false,
                    content: None,
                    error: Some("工具返回内容过长，请缩小查询范围。".into()),
                }
            } else {
                HostToolCallResult {
                    ok: true,
                    content: Some(content),
                    error: None,
                }
            }
        }
        Err(err) => HostToolCallResult {
            ok: false,
            content: None,
            error: Some(err),
        },
    }
}

fn verify_live_run_scope(db: &Connection, scope: &ToolRunScope) -> Result<(), String> {
    let user_role: Option<String> = db
        .query_row(
            "SELECT CASE WHEN role='admin' THEN 'admin' ELSE 'user' END FROM auth_user WHERE id=?1",
            [&scope.requester_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| "账号校验失败".to_owned())?;
    if user_role.is_none() {
        return Err("账号已失效。".into());
    }
    if !scope.room_id.is_empty() {
        let room: Option<(i64, i64)> = db
            .query_row(
                "SELECT audienceVersion, closed FROM chat_rooms WHERE id=?1",
                [&scope.room_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|_| "会话校验失败".to_owned())?;
        let Some((av, closed)) = room else {
            return Err("会话不存在。".into());
        };
        if closed != 0 || (scope.audience_version > 0 && av != scope.audience_version) {
            return Err("会话成员已变更，工具调用已中止。".into());
        }
        let in_room: bool = db
            .prepare_cached(
                "SELECT 1 FROM chat_members
                 WHERE roomId=?1 AND participantId=?2 AND kind='human' AND endSeq IS NULL",
            )
            .and_then(|mut s| s.exists(params![&scope.room_id, &scope.requester_id]))
            .unwrap_or(false);
        if !in_room {
            return Err("无权访问该会话。".into());
        }
    }
    Ok(())
}

fn is_private_personal_room(scope: &ToolRunScope) -> bool {
    matches!(scope.room_kind.as_str(), "main" | "topic")
        && scope.agent_id == format!("agent:{}", scope.requester_id)
}

fn tool_list_personal(db: &Connection, scope: &ToolRunScope, kind: &str) -> Result<String, String> {
    if !is_private_personal_room(scope) {
        return Err("个人资料工具仅限本人的私人助手会话使用。".into());
    }
    let mut stmt = db
        .prepare(
            "SELECT data FROM personal_entries WHERE owner=?1 AND kind=?2
             ORDER BY coalesce(json_extract(data,'$.updated'), json_extract(data,'$.scheduled')) DESC, rowid DESC
             LIMIT 50",
        )
        .map_err(|_| "读取个人记录失败".to_owned())?;
    let items: Vec<Value> = stmt
        .query_map(params![&scope.requester_id, kind], |r| {
            r.get::<_, String>(0)
        })
        .map_err(|_| "读取个人记录失败".to_owned())?
        .filter_map(Result::ok)
        .filter_map(|raw| serde_json::from_str(&raw).ok())
        .collect();
    serde_json::to_string(&json!({ "kind": kind, "items": items }))
        .map_err(|_| "序列化失败".to_owned())
}

fn tool_list_groups(db: &Connection, scope: &ToolRunScope) -> Result<String, String> {
    let mut stmt = db
        .prepare(
            "SELECT r.id, r.title, r.kind, r.audienceVersion
             FROM chat_rooms r
             JOIN chat_members m ON m.roomId=r.id
             WHERE m.participantId=?1 AND m.kind='human' AND m.endSeq IS NULL
               AND r.closed=0 AND r.kind='group'
             ORDER BY r.updatedAt DESC LIMIT 50",
        )
        .map_err(|_| "查询群聊失败".to_owned())?;
    let groups: Vec<Value> = stmt
        .query_map([&scope.requester_id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "title": r.get::<_, String>(1)?,
                "kind": r.get::<_, String>(2)?,
                "audienceVersion": r.get::<_, i64>(3)?,
            }))
        })
        .map_err(|_| "查询群聊失败".to_owned())?
        .filter_map(Result::ok)
        .collect();
    serde_json::to_string(&json!({ "groups": groups })).map_err(|_| "序列化失败".to_owned())
}

fn tool_community_events(
    db: &Connection,
    community: bool,
    scope: &ToolRunScope,
) -> Result<String, String> {
    if !community {
        return Err("社群模块未启用。".into());
    }
    let mut stmt = db
        .prepare(
            "SELECT e.id, e.title, e.category, e.start, e.location, e.capacity,
                    e.capacity - COALESCE(SUM(b.seats),0) AS remaining,
                    COALESCE(MAX(b.seats) FILTER (WHERE b.userId=?1),0) AS mySeats
             FROM community_events e LEFT JOIN community_bookings b ON b.eventId=e.id
             WHERE e.start > ?2 GROUP BY e.id ORDER BY e.start LIMIT 50",
        )
        .map_err(|_| "读取社群活动失败".to_owned())?;
    let events: Vec<Value> = stmt
        .query_map(params![&scope.requester_id, now_ms()], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "title": r.get::<_, String>(1)?,
                "category": r.get::<_, String>(2)?,
                "start": r.get::<_, i64>(3)?,
                "location": r.get::<_, String>(4)?,
                "capacity": r.get::<_, i64>(5)?,
                "remaining": r.get::<_, i64>(6)?,
                "mySeats": r.get::<_, i64>(7)?,
            }))
        })
        .map_err(|_| "读取社群活动失败".to_owned())?
        .filter_map(Result::ok)
        .collect();
    serde_json::to_string(&json!({ "events": events })).map_err(|_| "序列化失败".to_owned())
}

fn tool_community_polls(
    db: &Connection,
    community: bool,
    scope: &ToolRunScope,
) -> Result<String, String> {
    if !community {
        return Err("社群模块未启用。".into());
    }
    let mut stmt = db
        .prepare(
            "SELECT id, roomId, question, options, closesAt, closedAt
             FROM community_polls WHERE roomId=?1 ORDER BY messageSeq DESC LIMIT 20",
        )
        .map_err(|_| "读取投票失败".to_owned())?;
    let polls: Vec<Value> = stmt
        .query_map([&scope.room_id], |r| {
            let opts_raw: String = r.get(3)?;
            let opts: Value = serde_json::from_str(&opts_raw).unwrap_or_else(|_| json!([]));
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "roomId": r.get::<_, String>(1)?,
                "question": r.get::<_, String>(2)?,
                "options": opts,
                "closesAt": r.get::<_, i64>(4)?,
                "closedAt": r.get::<_, Option<i64>>(5)?,
            }))
        })
        .map_err(|_| "读取投票失败".to_owned())?
        .filter_map(Result::ok)
        .collect();
    serde_json::to_string(&json!({ "polls": polls })).map_err(|_| "序列化失败".to_owned())
}

fn tool_community_appointments(
    db: &Connection,
    community: bool,
    scope: &ToolRunScope,
) -> Result<String, String> {
    if !community {
        return Err("社群模块未启用。".into());
    }
    let mut stmt = db
        .prepare(
            "SELECT id, memberId, coachId, start, status
             FROM community_appointments
             WHERE memberId=?1 OR coachId=?1
             ORDER BY start DESC LIMIT 30",
        )
        .map_err(|_| "读取预约失败".to_owned())?;
    let items: Vec<Value> = stmt
        .query_map([&scope.requester_id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "memberId": r.get::<_, String>(1)?,
                "coachId": r.get::<_, String>(2)?,
                "start": r.get::<_, i64>(3)?,
                "status": r.get::<_, String>(4)?,
            }))
        })
        .map_err(|_| "读取预约失败".to_owned())?
        .filter_map(Result::ok)
        .collect();
    serde_json::to_string(&json!({ "appointments": items })).map_err(|_| "序列化失败".to_owned())
}

fn tool_community_report(
    db: &Connection,
    community: bool,
    scope: &ToolRunScope,
    arguments: &Value,
) -> Result<String, String> {
    if !community {
        return Err("社群模块未启用。".into());
    }
    if scope.requester_role != "admin" || scope.room_kind != "ops" {
        return Err("月度活动报表仅限管理员在运营助手会话中查询。".into());
    }
    let month = arguments.get("month").and_then(Value::as_str);
    let report = attendance_report(db, month).map_err(|e| e.1)?;
    serde_json::to_string(&report).map_err(|_| "序列化失败".to_owned())
}

fn tool_dataspace_list(
    db: &Connection,
    scope: &ToolRunScope,
    arguments: &Value,
) -> Result<String, String> {
    let space_id = arguments
        .get("spaceId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "缺少 spaceId".to_owned())?;
    let collection = arguments
        .get("collection")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "缺少 collection".to_owned())?;

    let member: Option<(String, Option<String>)> = db
        .query_row(
            "SELECT m.role, m.subject_id FROM data_space_members m
             JOIN data_spaces s ON s.space_id=m.space_id AND s.deleted_at IS NULL
             WHERE m.space_id=?1 AND m.user_id=?2 AND m.revoked_at IS NULL",
            params![space_id, &scope.requester_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|_| "数据空间权限校验失败".to_owned())?;
    let Some((_role, subject_scope)) = member else {
        return Err("无权访问该数据空间。".into());
    };

    let mut stmt = db
        .prepare(
            "SELECT record_id, subject_id, revision, body_json, updated_at
             FROM app_records
             WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL
               AND (?3 IS NULL OR subject_id=?3)
             ORDER BY updated_at DESC, record_id DESC LIMIT 50",
        )
        .map_err(|_| "查询数据空间记录失败".to_owned())?;
    let records: Vec<Value> = stmt
        .query_map(params![space_id, collection, subject_scope], |r| {
            let body_raw: String = r.get(3)?;
            Ok(json!({
                "recordId": r.get::<_, String>(0)?,
                "subjectId": r.get::<_, Option<String>>(1)?,
                "revision": r.get::<_, i64>(2)?,
                "body": serde_json::from_str::<Value>(&body_raw).unwrap_or(Value::Null),
                "updatedAt": r.get::<_, i64>(4)?,
            }))
        })
        .map_err(|_| "查询数据空间记录失败".to_owned())?
        .filter_map(Result::ok)
        .collect();
    serde_json::to_string(
        &json!({ "spaceId": space_id, "collection": collection, "records": records }),
    )
    .map_err(|_| "序列化失败".to_owned())
}

fn tool_dataspace_upsert(
    db: &Connection,
    scope: &ToolRunScope,
    arguments: &Value,
) -> Result<String, String> {
    let space_id = arguments
        .get("spaceId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "缺少 spaceId".to_owned())?;
    let collection = arguments
        .get("collection")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "缺少 collection".to_owned())?;
    let record_id = arguments
        .get("recordId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "缺少 recordId".to_owned())?;
    let body = arguments
        .get("body")
        .ok_or_else(|| "缺少 body".to_owned())?;

    let member: Option<(String, Option<String>)> = db
        .query_row(
            "SELECT m.role, m.subject_id FROM data_space_members m
             JOIN data_spaces s ON s.space_id=m.space_id AND s.deleted_at IS NULL
             WHERE m.space_id=?1 AND m.user_id=?2 AND m.revoked_at IS NULL",
            params![space_id, &scope.requester_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|_| "数据空间权限校验失败".to_owned())?;
    let Some((role, subject_scope)) = member else {
        return Err("无权访问该数据空间。".into());
    };
    if !matches!(role.as_str(), "owner" | "editor") {
        return Err("只读成员无权写入数据空间。".into());
    }
    let body_json = serde_json::to_string(body).map_err(|_| "记录序列化失败".to_owned())?;
    let now = now_ms();
    let existing: Option<(Option<String>, i64)> = db
        .query_row(
            "SELECT subject_id, revision FROM app_records
             WHERE space_id=?1 AND collection=?2 AND record_id=?3",
            params![space_id, collection, record_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|_| "读取记录失败".to_owned())?;
    let (next_rev, op_kind, eff_subject) = match existing {
        Some((existing_subj, rev)) => {
            if let Some(ref sc) = subject_scope
                && existing_subj.as_deref() != Some(sc.as_str())
            {
                return Err("无权修改其他主体的记录。".into());
            }
            let nr = rev + 1;
            db.execute(
                "UPDATE app_records SET revision=?1, body_json=?2, updated_by=?3, updated_at=?4, deleted_at=NULL
                 WHERE space_id=?5 AND collection=?6 AND record_id=?7",
                params![nr, &body_json, &scope.requester_id, now, space_id, collection, record_id],
            )
            .map_err(|_| "更新记录失败".to_owned())?;
            (nr, "update", existing_subj)
        }
        None => {
            db.execute(
                "INSERT INTO app_records(space_id, collection, record_id, subject_id, unique_key,
                 revision, body_json, updated_by, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, NULL, 1, ?5, ?6, ?7, NULL)",
                params![
                    space_id,
                    collection,
                    record_id,
                    &subject_scope,
                    &body_json,
                    &scope.requester_id,
                    now
                ],
            )
            .map_err(|_| "写入记录失败".to_owned())?;
            (1, "insert", subject_scope)
        }
    };
    let head_seq: i64 = db
        .query_row(
            "UPDATE data_spaces SET head_seq=head_seq+1, updated_at=?1
             WHERE space_id=?2 RETURNING head_seq",
            params![now, space_id],
            |r| r.get(0),
        )
        .map_err(|_| "推进空间游标失败".to_owned())?;
    db.execute(
        "INSERT INTO app_changes(space_id, seq, collection, record_id, subject_id, op, revision, actor_id, body_json, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            space_id,
            head_seq,
            collection,
            record_id,
            eff_subject,
            op_kind,
            next_rev,
            &scope.requester_id,
            &body_json,
            now
        ],
    )
    .map_err(|_| "写入变更日志失败".to_owned())?;
    serde_json::to_string(&json!({
        "ok": true,
        "spaceId": space_id,
        "collection": collection,
        "recordId": record_id,
        "revision": next_rev,
        "seq": head_seq,
    }))
    .map_err(|_| "序列化失败".to_owned())
}

#[allow(private_interfaces)]
pub fn make_host_tool_callback(state: Snapshot, scope: ToolRunScope) -> HostToolCallback {
    Arc::new(move |params: HostToolCallParams| {
        let st = state.clone();
        let sc = scope.clone();
        Box::pin(async move {
            spawn_blocking(move || execute_domain_tool(&st, &sc, &params.name, &params.arguments))
                .await
                .unwrap_or_else(|_| HostToolCallResult {
                    ok: false,
                    content: None,
                    error: Some("工具执行内部错误。".into()),
                })
        })
    })
}

// ============================================================================
// Model Config & Usage Helpers
// ============================================================================

pub(crate) fn build_worker_model_config(
    catalog: &Catalog,
    selected: &CatalogModel,
    api_key_override: Option<String>,
    base_url_override: Option<String>,
    mock_response: Option<String>,
) -> WorkerModelConfig {
    let api_key = api_key_override.or_else(|| catalog.direct_key(selected).map(str::to_owned));
    let base_url = base_url_override.or_else(|| selected.base_url.clone());
    WorkerModelConfig {
        mode: Some(catalog.mode.clone()),
        id: selected.id.clone(),
        label: Some(selected.label.clone()),
        upstream: selected.upstream.clone(),
        api: Some(selected.api.clone()),
        base_url,
        api_key,
        context_window: Some(selected.context_window),
        max_tokens: Some(selected.max_tokens),
        uses_default_max_tokens: selected.uses_default_max_tokens,
        levels: Some(selected.levels.clone()),
        reasoning: Some(selected.levels.iter().any(|l| l != "off")),
        thinking_level_map: selected.thinking_level_map.clone(),
        compat: selected
            .compat
            .as_ref()
            .and_then(|c| serde_json::to_value(c).ok()),
        disable_thinking: catalog
            .disable_thinking
            .as_ref()
            .map(|s| Value::String(s.clone())),
        headers: None,
        mock_response,
        mock_thinking: None,
        mock_tool_calls: None,
        mock_script: None,
        mock_tokens_per_second: None,
    }
}

pub(crate) fn usage_to_raw(u: &UsageSummary) -> RawUsage {
    let non_cached_input = (u.input_tokens - u.cache_read_tokens - u.cache_write_tokens).max(0);
    RawUsage {
        input: non_cached_input,
        output: u.output_tokens.max(0),
        cache_read: u.cache_read_tokens.max(0),
        cache_write: u.cache_write_tokens.max(0),
        total_tokens: u.total_tokens.max(0),
        provider_cost_usd: u.cost_usd,
        cost_from_provider: u.cost_from_provider.unwrap_or(false),
    }
}

pub(crate) fn pi_error_to_api(err: &PiError) -> ApiError {
    match err {
        PiError::Disabled => ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "模型工作进程已停用，请稍后重试。",
        ),
        PiError::Timeout | PiError::StartupTimeout => {
            ApiError(StatusCode::GATEWAY_TIMEOUT, "模型响应超时，请稍后重试。")
        }
        PiError::Rpc { data, .. } => {
            let status = data
                .as_ref()
                .and_then(|d| d.get("status"))
                .and_then(Value::as_u64)
                .and_then(|s| StatusCode::from_u16(s as u16).ok())
                .unwrap_or(StatusCode::BAD_GATEWAY);
            match status {
                StatusCode::UNPROCESSABLE_ENTITY => ApiError(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "内容超出模型限制，请精简后重试。",
                ),
                StatusCode::CONFLICT => ApiError(
                    StatusCode::CONFLICT,
                    "上次模型调用结果待核对，请联系管理员。",
                ),
                StatusCode::SERVICE_UNAVAILABLE => ApiError(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "模型服务繁忙，请稍后重试。",
                ),
                StatusCode::GATEWAY_TIMEOUT => {
                    ApiError(StatusCode::GATEWAY_TIMEOUT, "模型响应超时，请稍后重试。")
                }
                _ => ApiError(
                    StatusCode::BAD_GATEWAY,
                    "模型服务未能完成回复，请稍后重试。",
                ),
            }
        }
        _ => ApiError(
            StatusCode::BAD_GATEWAY,
            "模型服务未能完成回复，请稍后重试。",
        ),
    }
}

// ============================================================================
// PiModelTurnExecutor implementing `crate::devices::ModelTurnExecutor`
// ============================================================================

/// Bridges ADR 0023 `POST /api/device-runs/{runId}/step` (`generate` turns & server tools)
/// directly to `PiSupervisor::turn_stream` + `models::metering`!
pub struct PiModelTurnExecutor {
    state: Snapshot,
    models: Arc<ModelRuntime>,
    supervisor: PiSupervisor,
}

impl PiModelTurnExecutor {
    #[allow(private_interfaces)]
    pub fn new(state: Snapshot, models: Arc<ModelRuntime>, supervisor: PiSupervisor) -> Self {
        Self {
            state,
            models,
            supervisor,
        }
    }
}

#[allow(private_interfaces)]
impl ModelTurnExecutor for PiModelTurnExecutor {
    fn generate_turn(
        &self,
        req: ModelTurnRequest,
    ) -> Pin<Box<dyn Future<Output = Result<DeviceTurn, ApiError>> + Send>> {
        let state = self.state.clone();
        let models = self.models.clone();
        let supervisor = self.supervisor.clone();

        Box::pin(async move {
            let catalog = models.catalog().map_err(|_| {
                ApiError(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "模型目录配置有误，请联系管理员。",
                )
            })?;
            let direct_ver = models.direct_settings().map_or(0, |s| s.version);

            // Reconstruct TurnMessage transcript from prompt + prior turns + tool receipts.
            let mut messages: Vec<Value> = vec![json!({
                "role": "user",
                "content": req.prompt,
            })];
            for prior in &req.history_turns {
                let mut blocks: Vec<Value> = Vec::new();
                if !prior.text.is_empty() {
                    blocks.push(json!({ "type": "text", "text": prior.text }));
                }
                for call in &prior.calls {
                    blocks.push(json!({
                        "type": "toolCall",
                        "id": call.id,
                        "name": call.name,
                        "arguments": call.args,
                    }));
                }
                messages.push(json!({
                    "role": "assistant",
                    "content": blocks,
                }));
                for call in &prior.calls {
                    if let Some(receipt) = req.tool_receipts.get(&call.id) {
                        messages.push(json!({
                            "role": "toolResult",
                            "toolCallId": call.id,
                            "toolName": call.name,
                            "content": receipt.text,
                            "isError": receipt.error.unwrap_or(false),
                        }));
                    }
                }
            }

            let input_bound =
                (serde_json::to_string(&messages).unwrap_or_default().len() as i64) + 256;
            let turn_key = format!("device:round:{}", req.round);
            let st_res = state.clone();
            let cat_res = catalog.clone();
            let run_id_res = req.run_id.clone();
            let user_id_res = req.user_id.clone();
            let turn_key_res = turn_key.clone();
            let (selected, reasoning, reservation) = spawn_blocking(move || {
                let mut db = st_res.write_connection()?;
                let role: String = db
                    .query_row(
                        "SELECT CASE WHEN role='admin' THEN 'admin' ELSE 'user' END FROM auth_user WHERE id=?1",
                        [&user_id_res],
                        |r| r.get(0),
                    )
                    .optional()?
                    .unwrap_or_else(|| "user".into());
                let subj = BillingSubject::user(&user_id_res, role);
                let sel = select_model(&db, &cat_res, &subj, direct_ver, now_ms())
                    .map_err(|_| ApiError(StatusCode::FORBIDDEN, "当前账号无权使用该模型。"))?;
                let model = sel
                    .model
                    .ok_or(ApiError(StatusCode::FORBIDDEN, "当前账号无权使用该模型。"))?;
                let output_limit = model.max_tokens.min(if sel.reasoning == "off" { 2048 } else { 20480 });
                let min_output = if model.api == "openai-responses" { 16 } else { 1 };
                let res = reserve_call(
                    &mut db,
                    &cat_res,
                    &run_id_res,
                    &subj,
                    &model.id,
                    &turn_key_res,
                    input_bound,
                    output_limit,
                    min_output,
                    now_ms(),
                )
                .map_err(|e| match e.status {
                    StatusCode::TOO_MANY_REQUESTS => {
                        ApiError(StatusCode::TOO_MANY_REQUESTS, "剩余额度不足，请稍后重试。")
                    }
                    StatusCode::CONFLICT => {
                        ApiError(StatusCode::CONFLICT, "费用待核对，请联系管理员核实上游回执。")
                    }
                    StatusCode::FORBIDDEN => {
                        ApiError(StatusCode::FORBIDDEN, "当前账号无权使用该模型。")
                    }
                    _ => ApiError(StatusCode::SERVICE_UNAVAILABLE, "模型服务暂不可用。"),
                })?;
                Ok::<_, ApiError>((model, sel.reasoning, res))
            })
            .await
            .map_err(|_| INTERNAL_ERROR)??;

            // Fast deterministic in-process mock when mode == "mock" and worker is disabled.
            if catalog.mode == "mock" && supervisor.is_disabled() {
                let reply_text = format!(
                    "【开发模式 · 回显】{}",
                    req.prompt.chars().take(500).collect::<String>()
                );
                let st_set = state.clone();
                let rid = req.run_id.clone();
                let call_id = reservation.id;
                let _ = spawn_blocking(move || {
                    if let Ok(db) = st_set.write_connection() {
                        let _ = settle_call(
                            &db,
                            call_id,
                            &rid,
                            Some(&RawUsage {
                                input: 16,
                                output: 12,
                                cache_read: 0,
                                cache_write: 0,
                                total_tokens: 28,
                                provider_cost_usd: None,
                                cost_from_provider: false,
                            }),
                            None,
                            true,
                        );
                    }
                })
                .await;
                return Ok(DeviceTurn {
                    text: reply_text,
                    calls: Vec::new(),
                });
            }

            // Resolve New API credentials if needed.
            let (api_key_ov, base_url_ov) = if catalog.mode == "new-api" {
                let Some(gw) = models.new_api_gateway() else {
                    let db = state.write_connection()?;
                    let _ = reject_call(&db, reservation.id, &req.run_id);
                    return Err(ApiError(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "模型网关暂不可用。",
                    ));
                };
                let subj = BillingSubject::user(&req.user_id, "user");
                match gw
                    .prepare_call(
                        &state,
                        &subj,
                        &selected.id,
                        selected.min_quota.unwrap_or(1),
                        reservation.funding.as_ref(),
                    )
                    .await
                {
                    Ok(Some(creds)) => (Some(creds.api_key), Some(creds.base_url)),
                    Ok(None) => {
                        let db = state.write_connection()?;
                        let _ = reject_call(&db, reservation.id, &req.run_id);
                        return Err(ApiError(
                            StatusCode::TOO_MANY_REQUESTS,
                            "模型网关余额不足，请联系管理员。",
                        ));
                    }
                    Err(_) => {
                        let db = state.write_connection()?;
                        let _ = reject_call(&db, reservation.id, &req.run_id);
                        return Err(ApiError(
                            StatusCode::SERVICE_UNAVAILABLE,
                            "模型网关暂不可用。",
                        ));
                    }
                }
            } else {
                (None, None)
            };

            let worker_model =
                build_worker_model_config(&catalog, &selected, api_key_ov, base_url_ov, None);
            let worker_tools: Vec<WorkerToolDefinition> = req
                .tools
                .iter()
                .map(|t| WorkerToolDefinition {
                    name: t.name.clone(),
                    description: t.description.clone(),
                    parameters: t.parameters.clone(),
                    replay: None,
                    max_output_bytes: None,
                })
                .collect();

            let turn_params = TurnStreamParams {
                run_id: format!("{}:round:{}", req.run_id, req.round),
                model: worker_model,
                reasoning: Some(reasoning),
                system_prompt: None,
                messages,
                tools: (!worker_tools.is_empty()).then_some(worker_tools),
                purpose: Some("device".into()),
                clamp_to_context: None,
                max_output_bytes: Some(MAX_REPLY_BYTES),
                max_tokens: Some(reservation.max_tokens),
                timeout_ms: Some(60_000),
                request_id: Some(reservation.attempt_id.clone()),
                headers: None,
                strip_reply_header: Some(true),
            };

            match supervisor.turn_stream(turn_params, None).await {
                Ok(res) => {
                    let raw_usage = usage_to_raw(&res.usage);
                    let st_set = state.clone();
                    let rid = req.run_id.clone();
                    let call_id = reservation.id;
                    let _ = spawn_blocking(move || {
                        if let Ok(db) = st_set.write_connection() {
                            let _ = settle_call(&db, call_id, &rid, Some(&raw_usage), None, true);
                        }
                    })
                    .await;
                    let calls = res
                        .tool_calls
                        .into_iter()
                        .map(|tc| DeviceCall {
                            id: tc.id,
                            name: tc.name,
                            args: tc.arguments,
                            completed: None,
                        })
                        .collect();
                    Ok(DeviceTurn {
                        text: res.text,
                        calls,
                    })
                }
                Err(err) => {
                    let st_set = state.clone();
                    let rid = req.run_id.clone();
                    let call_id = reservation.id;
                    let preflight = matches!(err, PiError::Disabled | PiError::SpawnFailed(_));
                    let _ = spawn_blocking(move || {
                        if let Ok(db) = st_set.write_connection() {
                            if preflight {
                                let _ = reject_call(&db, call_id, &rid);
                            } else {
                                let _ = settle_call(&db, call_id, &rid, None, None, false);
                            }
                        }
                    })
                    .await;
                    Err(pi_error_to_api(&err))
                }
            }
        })
    }

    fn execute_server_tool(
        &self,
        run_id: String,
        _call_id: String,
        tool_name: String,
        args: Value,
    ) -> Pin<Box<dyn Future<Output = Result<DeviceOutcome, ApiError>> + Send>> {
        let state = self.state.clone();
        Box::pin(async move {
            spawn_blocking(move || {
                let scope = {
                    let db = state.read_connection()?;
                    let row: Option<(String, String, String, String, i64, String)> = db
                        .query_row(
                            "SELECT r.roomId, rm.kind, r.requesterId, r.agentId, r.audienceVersion,
                                    CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END
                             FROM chat_runs r
                             JOIN chat_rooms rm ON rm.id=r.roomId
                             JOIN auth_user u ON u.id=r.requesterId
                             WHERE r.id=?1",
                            [&run_id],
                            |r| {
                                Ok((
                                    r.get(0)?,
                                    r.get(1)?,
                                    r.get(2)?,
                                    r.get(3)?,
                                    r.get(4)?,
                                    r.get(5)?,
                                ))
                            },
                        )
                        .optional()?;
                    let Some((
                        room_id,
                        room_kind,
                        requester_id,
                        agent_id,
                        audience_version,
                        requester_role,
                    )) = row
                    else {
                        return Ok(DeviceOutcome {
                            text: "任务不存在或已失效。".into(),
                            error: Some(true),
                        });
                    };
                    ToolRunScope {
                        run_id: run_id.clone(),
                        room_id,
                        room_kind,
                        requester_id,
                        requester_role,
                        agent_id,
                        audience_version,
                        allowed_tools: Vec::new(),
                    }
                };
                let res = execute_domain_tool(&state, &scope, &tool_name, &args);
                if res.ok {
                    Ok(DeviceOutcome {
                        text: res.content.unwrap_or_default(),
                        error: None,
                    })
                } else {
                    Ok(DeviceOutcome {
                        text: res.error.unwrap_or_else(|| "工具执行失败。".into()),
                        error: Some(true),
                    })
                }
            })
            .await
            .map_err(|_| INTERNAL_ERROR)?
        })
    }
}

// ============================================================================
// Background `chat_runs` Consumer (`ChatRunPump`)
// ============================================================================

struct ClaimedChatRun {
    id: String,
    room_id: String,
    room_kind: String,
    requester_id: String,
    requester_role: String,
    agent_id: String,
    source_id: String,
    source_text: String,
    reply_id: String,
    audience_version: i64,
    history: Vec<Value>,
    subject: BillingSubject,
    device: Option<(String, bool)>,
}

pub struct ChatRunPump {
    state: Snapshot,
    models: Arc<ModelRuntime>,
    supervisor: PiSupervisor,
    agent_dir: Option<PathBuf>,
    device_broker: Option<Arc<DeviceBroker>>,
    in_flight: Arc<StdMutex<HashMap<String, watch::Sender<bool>>>>,
}

impl ChatRunPump {
    #[allow(private_interfaces)]
    pub fn new(
        state: Snapshot,
        models: Arc<ModelRuntime>,
        supervisor: PiSupervisor,
        agent_dir: Option<PathBuf>,
    ) -> Arc<Self> {
        Arc::new(Self {
            state,
            models,
            supervisor,
            agent_dir,
            device_broker: None,
            in_flight: Arc::new(StdMutex::new(HashMap::new())),
        })
    }

    #[allow(private_interfaces)]
    pub fn new_with_device_broker(
        state: Snapshot,
        models: Arc<ModelRuntime>,
        supervisor: PiSupervisor,
        agent_dir: Option<PathBuf>,
        device_broker: Arc<DeviceBroker>,
    ) -> Arc<Self> {
        Arc::new(Self {
            state,
            models,
            supervisor,
            agent_dir,
            device_broker: Some(device_broker),
            in_flight: Arc::new(StdMutex::new(HashMap::new())),
        })
    }

    /// Spawn background consumer listening to `social::subscribe_run_wakeups()` + startup recovery scan.
    pub fn spawn(self: &Arc<Self>, mut shutdown: watch::Receiver<bool>) -> JoinHandle<()> {
        let pump = self.clone();
        tokio::spawn(async move {
            let mut rx = subscribe_run_wakeups();
            // Startup recovery scan: re-queue any orphaned `running` runs and process queued runs.
            pump.recover_pending_runs().await;

            loop {
                tokio::select! {
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            return;
                        }
                    }
                    msg = rx.recv() => {
                        match msg {
                            Ok(wakeup) => {
                                pump.spawn_run(wakeup.run_id);
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                pump.recover_pending_runs().await;
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                        }
                    }
                }
            }
        })
    }

    /// Signal an active `chat_runs` execution to cancel (propagates to `PiSupervisor::cancel_run`).
    pub async fn stop_run(&self, run_id: &str) {
        let sender = self.in_flight.lock().unwrap().get(run_id).cloned();
        if let Some(tx) = sender {
            let _ = tx.send(true);
        }
        let _ = self
            .supervisor
            .cancel_run(run_id, Some("run stopped"))
            .await;
    }

    /// Process a single queued `chat_runs` row directly (useful for deterministic tests or wakeups).
    pub async fn process_run_by_id(&self, run_id: &str) {
        self.execute_run(run_id.to_owned()).await;
    }

    pub async fn recover_pending_runs(self: &Arc<Self>) {
        let st = self.state.clone();
        let pending_ids = spawn_blocking(move || -> Vec<String> {
            let Ok(mut db) = st.write_connection() else {
                return Vec::new();
            };
            let Ok(tx) = db.transaction_with_behavior(TransactionBehavior::Immediate) else {
                return Vec::new();
            };
            // Reset crashed `running` runs back to `queued` so both server & device runs recover.
            let _ = tx.execute(
                "UPDATE chat_runs SET status='queued', claim=NULL WHERE status='running'",
                [],
            );
            let ids: Vec<String> = tx
                .prepare(
                    "SELECT r.id FROM chat_runs r
                     WHERE r.status='queued'
                       AND NOT EXISTS (
                         SELECT 1 FROM community_device_jobs j
                         WHERE j.runId=r.id AND j.remaining IS NULL
                       )
                       AND NOT EXISTS (
                         SELECT 1 FROM chat_collaborations c
                         JOIN chat_runs root ON root.id=c.rootId
                         WHERE c.summaryId=r.id AND root.status IN ('queued','running')
                       )
                     ORDER BY r.rowid ASC",
                )
                .and_then(|mut s| {
                    s.query_map([], |r| r.get(0))?
                        .collect::<rusqlite::Result<Vec<_>>>()
                })
                .unwrap_or_default();
            let _ = tx.commit();
            ids
        })
        .await
        .unwrap_or_default();

        for id in pending_ids {
            self.spawn_run(id);
        }
    }

    fn spawn_run(self: &Arc<Self>, run_id: String) {
        let pump = self.clone();
        tokio::spawn(async move {
            pump.execute_run(run_id).await;
        });
    }

    fn claim_chat_run(
        db: &mut Connection,
        run_id: &str,
        has_device_broker: bool,
    ) -> Result<Option<ClaimedChatRun>, ApiError> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Wait for community device ticket check if pending.
        let waiting_community: bool = tx
            .prepare_cached(
                "SELECT 1 FROM community_device_jobs WHERE runId=?1 AND remaining IS NULL",
            )?
            .exists([run_id])?;
        if waiting_community {
            tx.commit()?;
            return Ok(None);
        }
        // Check if this run is bound to a personal execution device (ADR 0023).
        let device_row: Option<String> = tx
            .query_row(
                "SELECT deviceId FROM device_dispatch WHERE runId=?1",
                [run_id],
                |r| r.get(0),
            )
            .optional()?;
        if device_row.is_some() && !has_device_broker {
            tx.commit()?;
            return Ok(None);
        }
        let claim = Uuid::new_v4().to_string();
        let claimed = tx.execute(
            "UPDATE chat_runs SET status='running', claim=?1
             WHERE id=?2 AND status='queued'",
            params![&claim, run_id],
        )?;
        if claimed == 0 {
            tx.commit()?;
            return Ok(None);
        }

        type ClaimMetaRow = (
            String,
            String,
            String,
            String,
            String,
            String,
            String,
            i64,
            i64,
            i64,
        );
        let row: Option<ClaimMetaRow> = tx
            .query_row(
                "SELECT r.roomId, rm.kind, r.requesterId,
                        CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END,
                        r.agentId, r.sourceId, r.replyId, r.audienceVersion,
                        rm.audienceVersion, rm.closed
                 FROM chat_runs r
                 JOIN chat_rooms rm ON rm.id=r.roomId
                 JOIN auth_user u ON u.id=r.requesterId
                 WHERE r.id=?1",
                [run_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                        r.get(9)?,
                    ))
                },
            )
            .optional()?;
        let Some((
            room_id,
            room_kind,
            requester_id,
            requester_role,
            agent_id,
            source_id,
            reply_id,
            run_av,
            room_av,
            closed,
        )) = row
        else {
            tx.commit()?;
            return Ok(None);
        };

        // Audience & membership verification before starting.
        let active_human: bool = tx
            .prepare_cached(
                "SELECT 1 FROM chat_members
                 WHERE roomId=?1 AND participantId=?2 AND kind='human' AND endSeq IS NULL",
            )?
            .exists(params![&room_id, &requester_id])?;
        if closed != 0 || run_av != room_av || !active_human {
            tx.execute(
                "UPDATE chat_runs SET status='stopped' WHERE id=?1",
                [run_id],
            )?;
            tx.execute(
                "UPDATE chat_messages SET status='stopped', version=version+1 WHERE id=?1",
                [&reply_id],
            )?;
            tx.commit()?;
            return Ok(None);
        }

        let (mut source_text, source_seq): (String, i64) = tx.query_row(
            "SELECT text, seq FROM chat_messages WHERE id=?1",
            [&source_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;

        // Inject completed community device ticket receipt if present.
        let ticket_row: Option<(String, i64, Option<i64>)> = tx
            .query_row(
                "SELECT title, remaining, receivedAt FROM community_device_jobs
                 WHERE runId=?1 AND remaining IS NOT NULL",
                [run_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        if let Some((title, remaining, received_at)) = ticket_row {
            let receipt_json = json!({
                "title": title,
                "remaining": remaining,
                "checkedAt": received_at,
            });
            source_text = format!(
                "社群票务查票回执（只读，未预约）{receipt_json}\n请按回执回答余票问题。\n{source_text}"
            );
        }

        let device = if let Some(dev_id) = device_row {
            let allow_handoff: i64 = tx
                .query_row(
                    "SELECT allowHandoff FROM chat_execution WHERE sourceId=?1",
                    [&source_id],
                    |r| r.get(0),
                )
                .optional()?
                .unwrap_or(0);
            Some((dev_id, allow_handoff != 0))
        } else {
            None
        };

        // Compute visible history boundary (max startSeq across active room members + chat_context.afterSeq).
        let shared_from: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(startSeq), 1) FROM chat_members WHERE roomId=?1 AND endSeq IS NULL",
                [&room_id],
                |r| r.get(0),
            )
            .unwrap_or(1);
        let (history_limit, after_seq): (i64, i64) = tx
            .query_row(
                "SELECT historyLimit, afterSeq FROM chat_context WHERE roomId=?1",
                [&room_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .unwrap_or((48, 0));
        let min_seq = shared_from.max(after_seq + 1);

        let mut history = Vec::new();
        if history_limit > 0 {
            let mut hstmt = tx.prepare(
                "SELECT senderId, text FROM chat_messages
                 WHERE conversationId=?1 AND seq>=?2 AND seq<?3 AND status='sent' AND text<>''
                 ORDER BY seq DESC LIMIT ?4",
            )?;
            let mut rows: Vec<(String, String)> = hstmt
                .query_map(params![&room_id, min_seq, source_seq, history_limit], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })?
                .collect::<rusqlite::Result<_>>()?;
            rows.reverse();
            for (sender_id, text) in rows {
                let role = if sender_id.starts_with("agent:") {
                    "assistant"
                } else {
                    "user"
                };
                history.push(json!({ "role": role, "content": text }));
            }
        }

        let subject = if room_kind == "ops" {
            BillingSubject::operations()
        } else if agent_id == "agent:events" {
            BillingSubject::community()
        } else {
            BillingSubject::user(&requester_id, &requester_role)
        };

        tx.commit()?;
        Ok(Some(ClaimedChatRun {
            id: run_id.to_owned(),
            room_id,
            room_kind,
            requester_id,
            requester_role,
            agent_id,
            source_id,
            source_text,
            reply_id,
            audience_version: run_av,
            history,
            subject,
            device,
        }))
    }

    /// Re-check live group audience visibility & run status before updating or committing assistant message!
    fn check_live_visibility(db: &Connection, run: &ClaimedChatRun) -> Result<bool, ApiError> {
        let status: Option<String> = db
            .query_row("SELECT status FROM chat_runs WHERE id=?1", [&run.id], |r| {
                r.get(0)
            })
            .optional()?;
        if status.as_deref() != Some("running") {
            return Ok(false);
        }
        let room: Option<(i64, i64)> = db
            .query_row(
                "SELECT audienceVersion, closed FROM chat_rooms WHERE id=?1",
                [&run.room_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((av, closed)) = room else {
            return Ok(false);
        };
        if closed != 0 || av != run.audience_version {
            return Ok(false);
        }
        let active_req: bool = db
            .prepare_cached(
                "SELECT 1 FROM chat_members
                 WHERE roomId=?1 AND participantId=?2 AND kind='human' AND endSeq IS NULL",
            )?
            .exists(params![&run.room_id, &run.requester_id])?;
        let active_agent: bool = db
            .prepare_cached(
                "SELECT 1 FROM chat_members
                 WHERE roomId=?1 AND participantId=?2 AND kind='agent' AND endSeq IS NULL",
            )?
            .exists(params![&run.room_id, &run.agent_id])?;
        Ok(active_req && active_agent)
    }

    fn persist_delta(
        db: &mut Connection,
        run: &ClaimedChatRun,
        text: &str,
    ) -> Result<bool, ApiError> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !Self::check_live_visibility(&tx, run)? {
            tx.commit()?;
            return Ok(false);
        }
        tx.execute(
            "UPDATE chat_messages SET text=?1, status='streaming', version=version+1
             WHERE id=?2 AND conversationId=?3",
            params![text, &run.reply_id, &run.room_id],
        )?;
        tx.commit()?;
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    fn commit_final(
        db: &mut Connection,
        run: &ClaimedChatRun,
        text: &str,
        model_id: &str,
        reasoning: &str,
        started_at: i64,
        call_id: i64,
        usage: &RawUsage,
    ) -> Result<Option<String>, ApiError> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let visible = Self::check_live_visibility(&tx, run)?;
        let _ = settle_call(&tx, call_id, &run.id, Some(usage), None, visible);
        if !visible {
            tx.execute(
                "UPDATE chat_runs SET status='stopped' WHERE id=?1 AND status='running'",
                [&run.id],
            )?;
            tx.execute(
                "UPDATE chat_messages SET status='stopped', version=version+1
                 WHERE id=?1 AND status<>'sent'",
                [&run.reply_id],
            )?;
            tx.commit()?;
            return Ok(None);
        }
        let now = now_ms();
        tx.execute(
            "UPDATE chat_messages SET text=?1, status='sent', version=version+1
             WHERE id=?2 AND conversationId=?3",
            params![text, &run.reply_id, &run.room_id],
        )?;
        tx.execute("UPDATE chat_runs SET status='done' WHERE id=?1", [&run.id])?;
        tx.execute(
            "UPDATE chat_rooms SET updatedAt=?1 WHERE id=?2",
            params![now, &run.room_id],
        )?;

        // Notify all active human members in the room via `auth_changes`.
        let members: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT participantId FROM chat_members
                 WHERE roomId=?1 AND kind='human' AND endSeq IS NULL",
            )?;
            stmt.query_map([&run.room_id], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        for uid in members {
            let _ = notify_change(&tx, &uid, "conversation", &run.room_id);
        }

        // Persist run insights summary into `agent_runs`.
        let progress = json!({
            "runId": run.id,
            "runtime": "server",
            "model": model_id,
            "reasoning": reasoning,
            "status": "succeeded",
            "contextWindow": 128_000,
            "context": { "instructions": 0, "history": run.history.len(), "input": run.source_text.len(), "tools": 0 },
            "inputTokens": usage.input + usage.cache_read + usage.cache_write,
            "outputTokens": usage.output,
            "totalTokens": usage.total_tokens,
            "durationMs": (now - started_at).max(0),
            "firstTokenMs": null,
            "steps": {},
            "rounds": [],
            "summary": "回复已完成",
        });
        let binding = sha256_hex(
            serde_json::to_string(&json!([
                &run.requester_id,
                &run.room_id,
                &run.agent_id,
                run.audience_version,
                &run.source_id
            ]))
            .unwrap_or_default()
            .as_bytes(),
        );
        let _ = tx.execute(
            "INSERT OR REPLACE INTO agent_runs(runId, requester, subject, mode, startedAt, binding, progress)
             VALUES (?1, ?2, ?3, 'server', ?4, ?5, ?6)",
            params![
                &run.id,
                &run.requester_id,
                &run.subject.id,
                started_at,
                &binding,
                progress.to_string()
            ],
        );

        // Check if a collaboration summary run is waiting on this root run.
        let next_summary: Option<String> = tx
            .query_row(
                "SELECT c.summaryId FROM chat_collaborations c
                 JOIN chat_runs s ON s.id=c.summaryId
                 WHERE c.rootId=?1 AND s.status='queued'",
                [&run.id],
                |r| r.get(0),
            )
            .optional()?;

        tx.commit()?;
        Ok(next_summary)
    }

    fn commit_failure(
        db: &mut Connection,
        run: &ClaimedChatRun,
        call_id: Option<i64>,
        preflight: bool,
        cancelled: bool,
    ) {
        let Ok(tx) = db.transaction_with_behavior(TransactionBehavior::Immediate) else {
            return;
        };
        if let Some(cid) = call_id {
            if preflight {
                let _ = reject_call(&tx, cid, &run.id);
            } else {
                let _ = settle_call(&tx, cid, &run.id, None, None, false);
            }
        }
        let target_status = if cancelled { "stopped" } else { "failed" };
        let _ = tx.execute(
            "UPDATE chat_runs SET status=?1 WHERE id=?2 AND status='running'",
            params![target_status, &run.id],
        );
        let _ = tx.execute(
            "UPDATE chat_messages SET status=?1, version=version+1
             WHERE id=?2 AND status<>'sent'",
            params![target_status, &run.reply_id],
        );
        if let Ok(mut stmt) = tx.prepare(
            "SELECT participantId FROM chat_members
             WHERE roomId=?1 AND kind='human' AND endSeq IS NULL",
        ) && let Ok(rows) = stmt.query_map([&run.room_id], |r| r.get::<_, String>(0))
        {
            for uid in rows.flatten() {
                let _ = notify_change(&tx, &uid, "conversation", &run.room_id);
            }
        }
        let _ = tx.commit();
    }

    async fn execute_run(&self, run_id: String) {
        let started_at = now_ms();
        let st_claim = self.state.clone();
        let rid_claim = run_id.clone();
        let has_broker = self.device_broker.is_some();
        let claimed = match spawn_blocking(move || {
            let mut db = st_claim.write_connection()?;
            Self::claim_chat_run(&mut db, &rid_claim, has_broker)
        })
        .await
        {
            Ok(Ok(Some(c))) => c,
            _ => return,
        };

        let (cancel_tx, cancel_rx) = watch::channel(false);
        self.in_flight
            .lock()
            .unwrap()
            .insert(run_id.clone(), cancel_tx);

        let result_next = if let (Some((device_id, allow_handoff)), Some(broker)) =
            (claimed.device.clone(), self.device_broker.clone())
        {
            self.run_device_claimed(
                &claimed,
                device_id,
                allow_handoff,
                broker,
                started_at,
                cancel_rx,
            )
            .await;
            None
        } else {
            self.run_claimed_inner(&claimed, started_at, cancel_rx)
                .await
        };

        self.in_flight.lock().unwrap().remove(&run_id);

        if let Some(summary_id) = result_next {
            // Trigger queued collaboration summary run.
            Box::pin(self.execute_run(summary_id)).await;
        }
    }

    async fn run_device_claimed(
        &self,
        run: &ClaimedChatRun,
        device_id: String,
        allow_handoff: bool,
        broker: Arc<DeviceBroker>,
        started_at: i64,
        cancel_rx: watch::Receiver<bool>,
    ) {
        let model_id = self
            .models
            .catalog()
            .ok()
            .and_then(|c| c.models.first().map(|m| m.id.clone()))
            .unwrap_or_else(|| "faux-1".into());
        let binding = sha256_hex(
            serde_json::to_string(&json!([
                &run.requester_id,
                &run.room_id,
                &run.agent_id,
                run.audience_version,
                &run.source_id
            ]))
            .unwrap_or_default()
            .as_bytes(),
        );
        let material = sha256_hex(
            serde_json::to_string(&json!([&device_id, &run.source_text]))
                .unwrap_or_default()
                .as_bytes(),
        );

        let st_init = self.state.clone();
        let dev_id_init = device_id.clone();
        let run_id_init = run.id.clone();
        let req_id_init = run.requester_id.clone();
        let subj_id_init = run.subject.id.clone();
        let binding_init = binding.clone();
        let model_id_init = model_id.clone();
        let source_len = run.source_text.len();
        let hist_len = run.history.len();
        let tools_res = spawn_blocking(move || -> Result<Vec<DeviceToolSpec>, ApiError> {
            let db = st_init.write_connection()?;
            let tools_raw: String = db
                .query_row(
                    "SELECT tools FROM device_registrations WHERE id=?1",
                    [&dev_id_init],
                    |r| r.get(0),
                )
                .optional()?
                .unwrap_or_else(|| "[]".into());
            let names: Vec<String> = serde_json::from_str(&tools_raw).unwrap_or_default();
            let specs: Vec<DeviceToolSpec> = names
                .into_iter()
                .map(|name| DeviceToolSpec {
                    description: format!("Local device tool: {name}"),
                    parameters: json!({
                        "type": "object",
                        "properties": {},
                        "additionalProperties": true
                    }),
                    name,
                    local: Some(true),
                })
                .collect();
            let initial_progress = json!({
                "runId": run_id_init,
                "runtime": "device",
                "model": model_id_init,
                "reasoning": "off",
                "status": "running",
                "contextWindow": 128_000,
                "context": { "instructions": 0, "history": hist_len, "input": source_len, "tools": specs.len() },
                "inputTokens": 0,
                "outputTokens": 0,
                "totalTokens": 0,
                "durationMs": 0,
                "firstTokenMs": null,
                "steps": {},
                "rounds": [],
                "summary": "正在设备上执行",
            });
            let _ = db.execute(
                "INSERT OR REPLACE INTO agent_runs(runId, requester, subject, mode, startedAt, binding, progress)
                 VALUES (?1, ?2, ?3, 'device', ?4, ?5, ?6)",
                params![
                    &run_id_init,
                    &req_id_init,
                    &subj_id_init,
                    started_at,
                    &binding_init,
                    initial_progress.to_string(),
                ],
            );
            Ok(specs)
        })
        .await;

        let Ok(Ok(tools)) = tools_res else {
            if let Ok(mut db) = self.state.write_connection() {
                Self::commit_failure(&mut db, run, None, true, false);
            }
            return;
        };

        let executor = Arc::new(PiModelTurnExecutor::new(
            self.state.clone(),
            self.models.clone(),
            self.supervisor.clone(),
        ));
        let Ok(session) = JournaledDeviceSession::open(
            self.state.clone(),
            run.id.clone(),
            run.room_id.clone(),
            run.requester_id.clone(),
            run.source_text.clone(),
            binding,
            material,
            allow_handoff,
            tools,
            executor,
        ) else {
            if let Ok(mut db) = self.state.write_connection() {
                Self::commit_failure(&mut db, run, None, true, false);
            }
            return;
        };

        let dispatch_run = DispatchRun {
            run_id: run.id.clone(),
            room_id: run.room_id.clone(),
            user_id: run.requester_id.clone(),
            device_id,
            prompt: run.source_text.clone(),
            allow_handoff,
        };

        match broker
            .dispatch(
                self.state.clone(),
                dispatch_run,
                Arc::new(session),
                cancel_rx,
            )
            .await
        {
            Ok(answer) => {
                let st_fin = self.state.clone();
                let run_id = run.id.clone();
                let room_id = run.room_id.clone();
                let reply_id = run.reply_id.clone();
                let _ = spawn_blocking(move || {
                    let Ok(mut db) = st_fin.write_connection() else {
                        return;
                    };
                    let Ok(tx) = db.transaction_with_behavior(TransactionBehavior::Immediate) else {
                        return;
                    };
                    let now = now_ms();
                    let _ = tx.execute(
                        "UPDATE chat_messages SET text=?1, status='sent', version=version+1
                         WHERE id=?2 AND conversationId=?3 AND status<>'sent'",
                        params![&answer, &reply_id, &room_id],
                    );
                    let _ = tx.execute(
                        "UPDATE chat_runs SET status='done' WHERE id=?1 AND status IN ('queued','running')",
                        [&run_id],
                    );
                    let _ = tx.execute(
                        "UPDATE chat_rooms SET updatedAt=?1 WHERE id=?2",
                        params![now, &room_id],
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
                        params![now, &run_id],
                    );
                    if let Ok(mut stmt) = tx.prepare(
                        "SELECT participantId FROM chat_members
                         WHERE roomId=?1 AND kind='human' AND endSeq IS NULL",
                    ) && let Ok(rows) = stmt.query_map([&room_id], |r| r.get::<_, String>(0))
                    {
                        for uid in rows.flatten() {
                            let _ = notify_change(&tx, &uid, "conversation", &room_id);
                        }
                    }
                    let _ = tx.commit();
                })
                .await;
            }
            Err(_) => {
                if let Ok(mut db) = self.state.write_connection() {
                    let _ = db.execute(
                        "UPDATE agent_runs
                         SET progress = json_set(progress, '$.status', 'failed', '$.runtime', 'device')
                         WHERE runId=?1",
                        [&run.id],
                    );
                    Self::commit_failure(&mut db, run, None, false, false);
                }
            }
        }
    }

    async fn run_claimed_inner(
        &self,
        run: &ClaimedChatRun,
        started_at: i64,
        mut cancel_rx: watch::Receiver<bool>,
    ) -> Option<String> {
        let Ok(catalog) = self.models.catalog() else {
            if let Ok(mut db) = self.state.write_connection() {
                Self::commit_failure(&mut db, run, None, true, false);
            }
            return None;
        };
        let direct_ver = self.models.direct_settings().map_or(0, |s| s.version);

        // Recovery check + model selection + budget reservation
        let st_res = self.state.clone();
        let cat_res = catalog.clone();
        let run_id_res = run.id.clone();
        let req_id_res = run.requester_id.clone();
        let subj_res = run.subject.clone();
        let input_bound = (run.source_text.len() as i64) + 512;
        let prep = spawn_blocking(move || {
            let mut db = st_res.write_connection()?;
            let release = check_model_recovery(&db, &run_id_res, &req_id_res, false)?;
            let sel = select_model(&db, &cat_res, &subj_res, direct_ver, now_ms())?;
            let model = sel.model.ok_or_else(crate::models::ModelError::denied)?;
            let output_limit =
                model
                    .max_tokens
                    .min(if sel.reasoning == "off" { 2048 } else { 20480 });
            let min_output = if model.api == "openai-responses" {
                16
            } else {
                1
            };
            let reservation = reserve_call(
                &mut db,
                &cat_res,
                &run_id_res,
                &subj_res,
                &model.id,
                "chat:main",
                input_bound,
                output_limit,
                min_output,
                now_ms(),
            )?;
            Ok::<_, crate::models::ModelError>((model, sel.reasoning, reservation, release))
        })
        .await;

        let (selected, reasoning, reservation, release_id) = match prep {
            Ok(Ok(tuple)) => tuple,
            _ => {
                if let Ok(mut db) = self.state.write_connection() {
                    Self::commit_failure(&mut db, run, None, true, false);
                }
                return None;
            }
        };

        // Fast in-process mock when MODEL_GATEWAY=mock and Pi worker is disabled.
        if catalog.mode == "mock" && self.supervisor.is_disabled() {
            let answer = format!(
                "【开发模式 · 回显】{}",
                run.source_text.chars().take(500).collect::<String>()
            );
            let usage = RawUsage {
                input: 16,
                output: (answer.chars().count() as i64).max(1),
                cache_read: 0,
                cache_write: 0,
                total_tokens: 16 + (answer.chars().count() as i64).max(1),
                provider_cost_usd: None,
                cost_from_provider: false,
            };
            if let Ok(mut db) = self.state.write_connection() {
                return Self::commit_final(
                    &mut db,
                    run,
                    &answer,
                    &selected.id,
                    &reasoning,
                    started_at,
                    reservation.id,
                    &usage,
                )
                .ok()
                .flatten();
            }
            return None;
        }

        // Resolve New API credentials if needed.
        let (api_key_ov, base_url_ov) = if catalog.mode == "new-api" {
            let Some(gw) = self.models.new_api_gateway() else {
                if let Ok(mut db) = self.state.write_connection() {
                    Self::commit_failure(&mut db, run, Some(reservation.id), true, false);
                }
                return None;
            };
            match gw
                .prepare_call(
                    &self.state,
                    &run.subject,
                    &selected.id,
                    selected.min_quota.unwrap_or(1),
                    reservation.funding.as_ref(),
                )
                .await
            {
                Ok(Some(creds)) => (Some(creds.api_key), Some(creds.base_url)),
                _ => {
                    if let Ok(mut db) = self.state.write_connection() {
                        Self::commit_failure(&mut db, run, Some(reservation.id), true, false);
                    }
                    return None;
                }
            }
        } else {
            (None, None)
        };

        let worker_model =
            build_worker_model_config(&catalog, &selected, api_key_ov, base_url_ov, None);
        let run_token = Uuid::new_v4().to_string();
        let binding = sha256_hex(
            serde_json::to_string(&json!([
                &run.requester_id,
                &run.room_id,
                &run.agent_id,
                run.audience_version,
                &run.source_id
            ]))
            .unwrap_or_default()
            .as_bytes(),
        );
        let context_digest = sha256_hex(
            serde_json::to_string(&json!([&run.history, &run.source_text]))
                .unwrap_or_default()
                .as_bytes(),
        );

        let allowed_tools = build_scoped_tools(run, self.state.community);
        let tool_names: Vec<String> = allowed_tools.iter().map(|t| t.name.clone()).collect();
        let scope = ToolRunScope {
            run_id: run.id.clone(),
            room_id: run.room_id.clone(),
            room_kind: run.room_kind.clone(),
            requester_id: run.requester_id.clone(),
            requester_role: run.requester_role.clone(),
            agent_id: run.agent_id.clone(),
            audience_version: run.audience_version,
            allowed_tools: tool_names,
        };
        let tool_cb = make_host_tool_callback(self.state.clone(), scope);

        let (evt_tx, mut evt_rx) = mpsc::unbounded_channel::<RunStreamEvent>();
        let st_delta = self.state.clone();
        let run_delta = ClaimedChatRun {
            id: run.id.clone(),
            room_id: run.room_id.clone(),
            room_kind: run.room_kind.clone(),
            requester_id: run.requester_id.clone(),
            requester_role: run.requester_role.clone(),
            agent_id: run.agent_id.clone(),
            source_id: run.source_id.clone(),
            source_text: String::new(),
            reply_id: run.reply_id.clone(),
            audience_version: run.audience_version,
            history: Vec::new(),
            subject: run.subject.clone(),
            device: None,
        };
        let sup_delta = self.supervisor.clone();
        let delta_task = tokio::spawn(async move {
            while let Some(evt) = evt_rx.recv().await {
                if let RunStreamEvent::Delta { text, .. } = evt {
                    let st = st_delta.clone();
                    let rid = run_delta.id.clone();
                    let still_visible = spawn_blocking({
                        let run_c = ClaimedChatRun {
                            id: run_delta.id.clone(),
                            room_id: run_delta.room_id.clone(),
                            room_kind: run_delta.room_kind.clone(),
                            requester_id: run_delta.requester_id.clone(),
                            requester_role: run_delta.requester_role.clone(),
                            agent_id: run_delta.agent_id.clone(),
                            source_id: run_delta.source_id.clone(),
                            source_text: String::new(),
                            reply_id: run_delta.reply_id.clone(),
                            audience_version: run_delta.audience_version,
                            history: Vec::new(),
                            subject: run_delta.subject.clone(),
                            device: None,
                        };
                        move || {
                            let Ok(mut db) = st.write_connection() else {
                                return false;
                            };
                            Self::persist_delta(&mut db, &run_c, &text).unwrap_or(false)
                        }
                    })
                    .await
                    .unwrap_or(false);
                    if !still_visible {
                        let _ = sup_delta
                            .cancel_run(&rid, Some("audience or status changed"))
                            .await;
                        break;
                    }
                }
            }
        });

        // Monitor DB stop/audience changes while the worker executes.
        let sup_watch = self.supervisor.clone();
        let st_watch = self.state.clone();
        let watch_run = ClaimedChatRun {
            id: run.id.clone(),
            room_id: run.room_id.clone(),
            room_kind: run.room_kind.clone(),
            requester_id: run.requester_id.clone(),
            requester_role: run.requester_role.clone(),
            agent_id: run.agent_id.clone(),
            source_id: run.source_id.clone(),
            source_text: String::new(),
            reply_id: run.reply_id.clone(),
            audience_version: run.audience_version,
            history: Vec::new(),
            subject: run.subject.clone(),
            device: None,
        };
        let (done_tx, mut done_rx) = watch::channel(false);
        let monitor_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = done_rx.changed() => if *done_rx.borrow() { return; },
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            let _ = sup_watch.cancel_run(&watch_run.id, Some("stopped")).await;
                            return;
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {
                        let ok = st_watch
                            .read_connection()
                            .ok()
                            .and_then(|db| Self::check_live_visibility(&db, &watch_run).ok())
                            .unwrap_or(false);
                        if !ok {
                            let _ = sup_watch.cancel_run(&watch_run.id, Some("stopped")).await;
                            return;
                        }
                    }
                }
            }
        });

        let start_params = RunStartParams {
            run_id: run.id.clone(),
            run_token,
            agent_dir: self
                .agent_dir
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            sqlite_path: None,
            binding,
            context_digest,
            model: worker_model,
            reasoning: Some(reasoning.clone()),
            instructions: None,
            input: run.source_text.clone(),
            history: (!run.history.is_empty()).then_some(run.history.clone()),
            tools: (!allowed_tools.is_empty()).then_some(allowed_tools),
            max_turns: Some(6),
            max_tool_calls: Some(16),
            max_output_bytes: Some(MAX_REPLY_BYTES),
            max_tool_input_bytes: None,
            max_tool_output_bytes: Some(MAX_TOOL_OUTPUT_BYTES),
            timeout_ms: Some(180_000),
            stream_timeout_ms: Some(60_000),
            partial_interval_ms: Some(40),
            resume_release_id: release_id,
            strip_reply_header: Some(true),
            calendar_request: None,
        };

        let outcome = self
            .supervisor
            .start_run(start_params, Some(evt_tx), Some(tool_cb))
            .await;

        let _ = done_tx.send(true);
        monitor_task.abort();
        let _ = delta_task.await;

        match outcome {
            Ok(res) if res.status == "done" => {
                let text = res.text.unwrap_or_default();
                let usage = usage_to_raw(&res.usage);
                if let Ok(mut db) = self.state.write_connection() {
                    return Self::commit_final(
                        &mut db,
                        run,
                        &text,
                        &selected.id,
                        &reasoning,
                        started_at,
                        reservation.id,
                        &usage,
                    )
                    .ok()
                    .flatten();
                }
                None
            }
            Ok(res) if res.status == "cancelled" => {
                if let Ok(mut db) = self.state.write_connection() {
                    Self::commit_failure(&mut db, run, Some(reservation.id), false, true);
                }
                None
            }
            _ => {
                if let Ok(mut db) = self.state.write_connection() {
                    Self::commit_failure(&mut db, run, Some(reservation.id), false, false);
                }
                None
            }
        }
    }
}

fn build_scoped_tools(run: &ClaimedChatRun, community: bool) -> Vec<WorkerToolDefinition> {
    let empty_schema = json!({ "type": "object", "properties": {}, "additionalProperties": false });
    let mut tools = vec![WorkerToolDefinition {
        name: "social_groups_list".into(),
        description: "查询当前账号所在的群聊列表。".into(),
        parameters: empty_schema.clone(),
        replay: Some("safe".into()),
        max_output_bytes: None,
    }];
    if matches!(run.room_kind.as_str(), "main" | "topic")
        && run.agent_id == format!("agent:{}", run.requester_id)
    {
        tools.push(WorkerToolDefinition {
            name: "personal_memories_list".into(),
            description: "读取当前账号已保存的个人记忆。".into(),
            parameters: empty_schema.clone(),
            replay: Some("safe".into()),
            max_output_bytes: None,
        });
        tools.push(WorkerToolDefinition {
            name: "personal_skills_list".into(),
            description: "读取当前账号已保存的个人技能。".into(),
            parameters: empty_schema.clone(),
            replay: Some("safe".into()),
            max_output_bytes: None,
        });
        tools.push(WorkerToolDefinition {
            name: "personal_plans_list".into(),
            description: "读取当前账号的个人计划。".into(),
            parameters: empty_schema.clone(),
            replay: Some("safe".into()),
            max_output_bytes: None,
        });
    }
    if community {
        tools.push(WorkerToolDefinition {
            name: "community_events_list".into(),
            description: "查询即将举行的社群活动和剩余名额。".into(),
            parameters: empty_schema.clone(),
            replay: Some("safe".into()),
            max_output_bytes: None,
        });
        tools.push(WorkerToolDefinition {
            name: "community_polls_list".into(),
            description: "查询当前会话的社群投票。".into(),
            parameters: empty_schema.clone(),
            replay: Some("safe".into()),
            max_output_bytes: None,
        });
        tools.push(WorkerToolDefinition {
            name: "community_appointments_list".into(),
            description: "查询本人的教练预约记录。".into(),
            parameters: empty_schema.clone(),
            replay: Some("safe".into()),
            max_output_bytes: None,
        });
        if run.room_kind == "ops" && run.requester_role == "admin" {
            tools.push(WorkerToolDefinition {
                name: "community_attendance_report".into(),
                description: "查询指定月份的社群活动到场率月报（YYYY-MM）。".into(),
                parameters: json!({
                    "type": "object",
                    "properties": { "month": { "type": "string" } },
                    "additionalProperties": false
                }),
                replay: Some("safe".into()),
                max_output_bytes: None,
            });
        }
    }
    tools.push(WorkerToolDefinition {
        name: "dataspace_records_list".into(),
        description: "按权限查询授权数据空间中的记录。".into(),
        parameters: json!({
            "type": "object",
            "properties": {
                "spaceId": { "type": "string" },
                "collection": { "type": "string" }
            },
            "required": ["spaceId", "collection"],
            "additionalProperties": false
        }),
        replay: Some("safe".into()),
        max_output_bytes: None,
    });
    tools
}
