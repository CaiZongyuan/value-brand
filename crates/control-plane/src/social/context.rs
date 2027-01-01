use std::io::Read;

use axum::{
    Json,
    body::Bytes,
    extract::{Path, RawQuery},
};
use flate2::read::DeflateDecoder;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Map, Value, json};

use super::{
    Account, DomainError, JsonResult, SocialDb,
    groups::{integer, parse_body, positive_integer, whitespace},
    now_ms,
};

const MAX_INFLATE_BYTES: usize = 4 * 1024 * 1024;
const MAX_SAFE: i64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContextPolicy {
    pub history_limit: i64,
    pub memory_enabled: bool,
    pub after_seq: i64,
    pub version: i64,
}

impl Default for ContextPolicy {
    fn default() -> Self {
        Self {
            history_limit: 48,
            memory_enabled: true,
            after_seq: 0,
            version: 0,
        }
    }
}

struct ContextChange {
    version: i64,
    history_limit: i64,
    memory_enabled: bool,
    boundary: String,
}

fn parse_context_change(bytes: &[u8]) -> Result<ContextChange, DomainError> {
    let value = parse_body(bytes)?;
    let obj = value
        .as_object()
        .ok_or_else(|| DomainError::bad_request("请提交有效的请求参数"))?;
    if obj.len() != 4 {
        return Err(DomainError::bad_request("请提交有效的请求参数"));
    }
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "version" | "historyLimit" | "memoryEnabled" | "boundary"
        ) {
            return Err(DomainError::bad_request("请提交有效的请求参数"));
        }
    }
    let version = obj
        .get("version")
        .and_then(Value::as_f64)
        .and_then(integer)
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 version"))?;
    let history_limit = obj
        .get("historyLimit")
        .and_then(Value::as_f64)
        .and_then(integer)
        .filter(|n| matches!(n, 0 | 6 | 12 | 24 | 48))
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 historyLimit"))?;
    let memory_enabled = obj
        .get("memoryEnabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| DomainError::bad_request("请求参数有误，请检查 memoryEnabled"))?;
    let boundary = match obj.get("boundary").and_then(Value::as_str) {
        Some(b @ ("keep" | "restart" | "restore")) => b.to_owned(),
        _ => return Err(DomainError::bad_request("请求参数有误，请检查 boundary")),
    };
    Ok(ContextChange {
        version,
        history_limit,
        memory_enabled,
        boundary,
    })
}

pub(crate) fn read_context_policy(
    db: &Connection,
    room_id: &str,
) -> Result<ContextPolicy, DomainError> {
    let row = db
        .prepare_cached(
            "SELECT historyLimit,memoryEnabled,afterSeq,version FROM chat_context WHERE roomId=?1",
        )?
        .query_row([room_id], |row| {
            Ok(ContextPolicy {
                history_limit: row.get(0)?,
                memory_enabled: row.get::<_, i64>(1)? != 0,
                after_seq: row.get(2)?,
                version: row.get(3)?,
            })
        })
        .optional()?;
    Ok(row.unwrap_or_default())
}

impl SocialDb<'_> {
    fn context_policy(
        &self,
        room_id: &str,
        change: Option<ContextChange>,
    ) -> Result<Value, DomainError> {
        let access = self.access(room_id)?;
        let private = matches!(access.room.kind.as_str(), "main" | "topic")
            && access.room.owner_id == self.user.id
            && access.members.len() == 2
            && access.members.iter().any(|m| {
                m.kind == "agent" && m.participant_id == format!("agent:{}", self.user.id)
            });
        if !private {
            return Err(DomainError::forbidden("只能管理本人主对话或话题的上下文"));
        }
        let current = read_context_policy(self.db, room_id)?;
        let Some(change) = change else {
            return Ok(json!(current));
        };
        if current.version != change.version {
            return Err(DomainError::conflict("对话设置已更新，请刷新后重试"));
        }
        let after_seq = match change.boundary.as_str() {
            "restart" => access.room.last_seq,
            "restore" => 0,
            _ => current.after_seq,
        };
        let next = ContextPolicy {
            history_limit: change.history_limit,
            memory_enabled: change.memory_enabled,
            after_seq,
            version: current.version + 1,
        };
        self.db
            .prepare_cached(
                "INSERT INTO chat_context(roomId,historyLimit,memoryEnabled,afterSeq,version)
                 VALUES (?1,?2,?3,?4,?5)
                 ON CONFLICT(roomId) DO UPDATE SET
                   historyLimit=excluded.historyLimit,
                   memoryEnabled=excluded.memoryEnabled,
                   afterSeq=excluded.afterSeq,
                   version=excluded.version",
            )?
            .execute(params![
                room_id,
                next.history_limit,
                i64::from(next.memory_enabled),
                next.after_seq,
                next.version,
            ])?;
        self.notify(&self.user.id, "context", room_id)?;
        Ok(json!(next))
    }

    fn conversation_insights(
        &self,
        room_id: &str,
        before: Option<i64>,
        limit: i64,
        thinking: bool,
    ) -> Result<Value, DomainError> {
        let access = self.access(room_id)?;
        let start = access.seat.start_seq;
        let mut stmt = self.db.prepare_cached(
            "SELECT reply.seq, reply.createdAt, r.id, a.progress, a.startedAt
             FROM chat_messages reply
             JOIN chat_runs r ON r.id=reply.runId AND r.replyId=reply.id AND r.roomId=reply.conversationId
             JOIN chat_messages source ON source.id=r.sourceId AND source.conversationId=r.roomId
             JOIN agent_runs a ON a.runId=r.id AND a.requester=r.requesterId
             WHERE reply.conversationId=?1 AND reply.seq>=?2 AND reply.seq<?3
               AND r.requesterId=?4 AND source.seq>=?2
             ORDER BY reply.seq DESC LIMIT ?5",
        )?;
        let rows: Vec<(i64, i64, String, String, i64)> = stmt
            .query_map(
                params![
                    room_id,
                    start,
                    before.unwrap_or(MAX_SAFE),
                    self.user.id,
                    limit + 1
                ],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )?
            .collect::<rusqlite::Result<_>>()?;
        let more = rows.len() as i64 > limit;
        let mut runs = Vec::new();
        for (reply_seq, created_at, run_id, progress_json, started_at) in
            rows.into_iter().take(limit as usize)
        {
            let mut projected = public_run(&progress_json, started_at, false)?;
            if let Some(obj) = projected.as_object_mut() {
                obj.insert("runId".to_owned(), json!(run_id));
                obj.insert("replySeq".to_owned(), json!(reply_seq));
                obj.insert("createdAt".to_owned(), json!(created_at));
            }
            if thinking {
                attach_thinking(self.db, &run_id, &mut projected)?;
            }
            runs.push(projected);
        }
        Ok(json!({ "runs": runs, "more": more }))
    }

    fn agent_run_detail(&self, run_id: &str, include_content: bool) -> Result<Value, DomainError> {
        // Check chat visibility window if this run belongs to a conversation.
        let chat_row = self
            .db
            .prepare_cached(
                "SELECT r.roomId, source.seq, reply.seq
                 FROM chat_runs r
                 JOIN chat_messages source ON source.id=r.sourceId AND source.conversationId=r.roomId
                 JOIN chat_messages reply ON reply.id=r.replyId AND reply.conversationId=r.roomId
                 WHERE r.id=?1 AND r.requesterId=?2",
            )?
            .query_row([run_id, &self.user.id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .optional()?;
        if let Some((room_id, source_seq, reply_seq)) = chat_row {
            let Ok(access) = self.access(&room_id) else {
                return Err(DomainError::not_found("执行记录不存在。"));
            };
            if source_seq < access.seat.start_seq || reply_seq < access.seat.start_seq {
                return Err(DomainError::not_found("执行记录不存在。"));
            }
        }
        let row = self
            .db
            .prepare_cached(
                "SELECT startedAt,progress,subject FROM agent_runs WHERE runId=?1 AND requester=?2",
            )?
            .query_row([run_id, &self.user.id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .optional()?
            .ok_or_else(|| DomainError::not_found("执行记录不存在。"))?;
        let (started_at, progress_json, subject) = row;
        let mut info = public_run(&progress_json, started_at, true)?;
        reconcile_reviewed_calls(self.db, &progress_json, &subject, &mut info)?;
        if include_content && info["runId"].as_str() == Some(run_id) {
            attach_round_details(self.db, run_id, &mut info)?;
        }
        Ok(info)
    }
}

fn valid_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn public_run(progress_json: &str, started_at: i64, details: bool) -> Result<Value, DomainError> {
    let raw: Value = serde_json::from_str(progress_json)
        .map_err(|_| DomainError::from(crate::INTERNAL_ERROR))?;
    let now = now_ms();
    let status = raw["status"].as_str().unwrap_or("failed");
    let duration_ms = if status == "running" {
        (now - started_at).max(0)
    } else {
        raw["durationMs"].as_i64().unwrap_or(0).max(0)
    };

    let mut tools = Vec::new();
    if let Some(steps) = raw.get("steps").and_then(Value::as_object) {
        for step in steps.values() {
            let name = step["name"].as_str().unwrap_or_default();
            if !valid_tool_name(name) {
                continue;
            }
            let step_started = step["startedAt"].as_i64().unwrap_or(started_at);
            let offset_ms = step["offsetMs"]
                .as_i64()
                .unwrap_or_else(|| (step_started - started_at).max(0));
            let step_duration = step["durationMs"]
                .as_i64()
                .unwrap_or_else(|| (now - step_started).max(0));
            let mut item = Map::new();
            item.insert("name".into(), json!(name));
            item.insert(
                "status".into(),
                json!(step["status"].as_str().unwrap_or("failed")),
            );
            item.insert("durationMs".into(), json!(step_duration.max(0)));
            item.insert("offsetMs".into(), json!(offset_ms.max(0)));
            for key in ["round", "inputBytes", "outputBytes", "resultCount"] {
                if let Some(v) = step.get(key).and_then(Value::as_i64).filter(|&n| n >= 0) {
                    item.insert(key.into(), json!(v));
                }
            }
            if let Some(domains) = step.get("domains").and_then(Value::as_array) {
                let clean: Vec<Value> = domains.iter().take(5).cloned().collect();
                item.insert("domains".into(), Value::Array(clean));
            }
            tools.push(Value::Object(item));
        }
    }

    let rounds = raw.get("rounds").and_then(Value::as_array).map(|items| {
        items
            .iter()
            .map(|r| {
                let mut out = Map::new();
                let r_status = r["status"].as_str().unwrap_or("failed");
                let offset_ms = r["offsetMs"].as_i64().unwrap_or(0).max(0);
                let mut r_duration = r["durationMs"].as_i64().unwrap_or(0).max(0);
                let mut thinking_ms = r["thinkingMs"].as_i64();
                if r_status == "running" {
                    r_duration = (duration_ms - offset_ms).max(0);
                    if let Some(since) = r["thinkingSince"].as_i64() {
                        thinking_ms = Some(thinking_ms.unwrap_or(0) + (now - since).max(0));
                    }
                }
                out.insert("index".into(), json!(r["index"].as_i64().unwrap_or(0)));
                out.insert("status".into(), json!(r_status));
                out.insert("offsetMs".into(), json!(offset_ms));
                out.insert("durationMs".into(), json!(r_duration));
                if let Some(ft) = r["firstTokenMs"].as_i64().filter(|&n| n >= 0) {
                    out.insert("firstTokenMs".into(), json!(ft));
                }
                if let Some(tm) = thinking_ms.filter(|&n| n >= 0) {
                    out.insert("thinkingMs".into(), json!(tm));
                }
                if let Some(active) = r["thinkingActive"].as_bool() {
                    out.insert("thinkingActive".into(), json!(active));
                }
                if r["summarySource"].as_str() == Some("personal.responses.summary_text")
                    && let Some(summary) = r["publicSummary"].as_str()
                {
                    out.insert("publicSummary".into(), json!(summary));
                }
                out.insert("context".into(), r["context"].clone());
                if details && let Some(round_items) = r.get("items") {
                    out.insert("items".into(), round_items.clone());
                }
                out.insert(
                    "toolNames".into(),
                    r.get("toolNames").cloned().unwrap_or_else(|| json!([])),
                );
                out.insert("inputTokens".into(), r["inputTokens"].clone());
                out.insert("outputTokens".into(), r["outputTokens"].clone());
                for key in ["cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] {
                    if let Some(v) = r.get(key).and_then(Value::as_i64).filter(|&n| n >= 0) {
                        out.insert(key.into(), json!(v));
                    }
                }
                if let Some(cost) = r
                    .get("costUsd")
                    .and_then(Value::as_f64)
                    .filter(|&c| c >= 0.0)
                {
                    out.insert("costUsd".into(), json!(cost));
                }
                Value::Object(out)
            })
            .collect::<Vec<_>>()
    });

    let mut out = Map::new();
    out.insert("runId".into(), raw["runId"].clone());
    if let Some(runtime) = raw.get("runtime").and_then(Value::as_str) {
        out.insert("runtime".into(), json!(runtime));
    }
    out.insert("model".into(), json!(raw["model"].as_str().unwrap_or("")));
    out.insert(
        "reasoning".into(),
        json!(raw["reasoning"].as_str().unwrap_or("off")),
    );
    out.insert("status".into(), json!(status));
    out.insert(
        "contextWindow".into(),
        json!(raw["contextWindow"].as_i64().unwrap_or(0)),
    );
    out.insert("context".into(), raw["context"].clone());
    out.insert("inputTokens".into(), raw["inputTokens"].clone());
    out.insert("outputTokens".into(), raw["outputTokens"].clone());
    out.insert("totalTokens".into(), raw["totalTokens"].clone());
    out.insert("durationMs".into(), json!(duration_ms));
    out.insert("firstTokenMs".into(), raw["firstTokenMs"].clone());
    out.insert("tools".into(), Value::Array(tools));
    if let Some(rounds) = rounds {
        out.insert("rounds".into(), Value::Array(rounds));
    }
    if let Some(sources) = raw.get("sources").filter(|v| v.is_object()) {
        out.insert("sources".into(), sources.clone());
    }
    if let Some(summary) = raw.get("summary").and_then(Value::as_str) {
        out.insert("summary".into(), json!(summary));
    }
    if let Some(code) = raw.get("errorCode").and_then(Value::as_str) {
        out.insert("errorCode".into(), json!(code));
    }
    Ok(Value::Object(out))
}

fn reconcile_reviewed_calls(
    db: &Connection,
    progress_json: &str,
    subject: &str,
    info: &mut Value,
) -> Result<(), DomainError> {
    let error_code = info
        .get("errorCode")
        .and_then(Value::as_str)
        .map(str::to_owned);
    if !matches!(
        error_code.as_deref(),
        Some("settlement_unknown" | "model_error")
    ) {
        return Ok(());
    }
    let Some(run_id) = info["runId"].as_str().map(str::to_owned) else {
        return Ok(());
    };
    let raw: Value = serde_json::from_str(progress_json).unwrap_or_default();
    let mut stmt = db.prepare_cached(
        "SELECT id,state,inputTokens,outputTokens,costMicros,totalTokens,hasResult,reviewedAt
         FROM agent_model_calls WHERE runId=?1 AND subject=?2",
    )?;
    struct CallRow {
        id: i64,
        state: String,
        input_tokens: i64,
        output_tokens: i64,
        cost_micros: Option<i64>,
        total_tokens: i64,
        has_result: i64,
        reviewed_at: Option<i64>,
    }
    let calls: Vec<CallRow> = stmt
        .query_map([&run_id, subject], |row| {
            Ok(CallRow {
                id: row.get(0)?,
                state: row.get(1)?,
                input_tokens: row.get::<_, Option<i64>>(2)?.unwrap_or(0),
                output_tokens: row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                cost_micros: row.get(4)?,
                total_tokens: row.get::<_, Option<i64>>(5)?.unwrap_or(0),
                has_result: row.get(6)?,
                reviewed_at: row.get(7)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    if let (Some(info_rounds), Some(raw_rounds)) = (
        info.get_mut("rounds").and_then(Value::as_array_mut),
        raw.get("rounds").and_then(Value::as_array),
    ) {
        for round in info_rounds.iter_mut() {
            let idx = round["index"].as_i64();
            let call_id = raw_rounds
                .iter()
                .find(|r| r["index"].as_i64() == idx)
                .and_then(|r| r["callId"].as_i64());
            if let Some(call) = calls
                .iter()
                .find(|c| Some(c.id) == call_id && c.reviewed_at.is_some() && c.state == "settled")
            {
                round["inputTokens"] = json!(call.input_tokens);
                round["outputTokens"] = json!(call.output_tokens);
                if let Some(micros) = call.cost_micros {
                    round["costUsd"] = json!(micros as f64 / 1_000_000.0);
                }
            }
        }
    }
    if calls.iter().any(|c| c.reviewed_at.is_some())
        && calls
            .iter()
            .all(|c| c.state == "settled" || c.state == "rejected")
        && let Some(obj) = info.as_object_mut()
    {
        if error_code.as_deref() == Some("settlement_unknown") {
            obj.remove("errorCode");
        }
        obj.insert(
            "inputTokens".into(),
            json!(calls.iter().map(|c| c.input_tokens).sum::<i64>()),
        );
        obj.insert(
            "outputTokens".into(),
            json!(calls.iter().map(|c| c.output_tokens).sum::<i64>()),
        );
        obj.insert(
            "totalTokens".into(),
            json!(calls.iter().map(|c| c.total_tokens).sum::<i64>()),
        );
        if calls
            .iter()
            .any(|c| c.reviewed_at.is_some() && c.has_result == 0 && c.state == "settled")
        {
            obj.insert("summary".into(), json!("模型调用已计费，结果缺失。"));
        }
    }
    Ok(())
}

fn inflate_json(blob: &[u8]) -> Option<Value> {
    let decoder = DeflateDecoder::new(blob);
    let mut out = Vec::new();
    let mut limited = decoder.take((MAX_INFLATE_BYTES + 1) as u64);
    limited.read_to_end(&mut out).ok()?;
    if out.len() > MAX_INFLATE_BYTES {
        return None;
    }
    serde_json::from_slice(&out).ok()
}

fn merge_thinking(round: &mut Value, thinking_raw: &str) {
    if let (Some(round_obj), Ok(Value::Object(t_obj))) = (
        round.as_object_mut(),
        serde_json::from_str::<Value>(thinking_raw),
    ) {
        for key in ["thinkingText", "thinkingTruncated", "thinkingWithheld"] {
            if let Some(val) = t_obj.get(key) {
                round_obj.insert(key.to_owned(), val.clone());
            }
        }
    }
}

fn attach_thinking(db: &Connection, run_id: &str, info: &mut Value) -> Result<(), DomainError> {
    if !db.table_exists(None, "agent_round_content")? {
        return Ok(());
    }
    let mut stmt = db.prepare_cached(
        "SELECT position, thinking FROM agent_round_content WHERE runId=?1 AND thinking IS NOT NULL",
    )?;
    let rows: Vec<(i64, String)> = stmt
        .query_map([run_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    if let Some(rounds) = info.get_mut("rounds").and_then(Value::as_array_mut) {
        for (pos, thinking_raw) in rows {
            if let Some(round) = rounds.iter_mut().find(|r| r["index"].as_i64() == Some(pos)) {
                merge_thinking(round, &thinking_raw);
            }
        }
    }
    Ok(())
}

fn attach_round_details(
    db: &Connection,
    run_id: &str,
    info: &mut Value,
) -> Result<(), DomainError> {
    if !db.table_exists(None, "agent_round_content")? {
        return Ok(());
    }
    let mut stmt = db.prepare_cached(
        "SELECT position, request, response, thinking FROM agent_round_content WHERE runId=?1",
    )?;
    struct RoundContentRow {
        pos: i64,
        req_blob: Vec<u8>,
        res_blob: Option<Vec<u8>>,
        thinking_raw: Option<String>,
    }
    let rows: Vec<RoundContentRow> = stmt
        .query_map([run_id], |row| {
            Ok(RoundContentRow {
                pos: row.get(0)?,
                req_blob: row.get(1)?,
                res_blob: row.get(2)?,
                thinking_raw: row.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    if let Some(rounds) = info.get_mut("rounds").and_then(Value::as_array_mut) {
        for r in rows {
            if let Some(round) = rounds
                .iter_mut()
                .find(|x| x["index"].as_i64() == Some(r.pos))
            {
                if let Some(items) = inflate_json(&r.req_blob) {
                    round["items"] = items;
                }
                if let Some(resp) = r.res_blob.as_deref().and_then(inflate_json) {
                    round["response"] = resp;
                }
                if let Some(ref t) = r.thinking_raw {
                    merge_thinking(round, t);
                }
            }
        }
    }
    Ok(())
}

// --- HTTP Handlers ---

pub(super) async fn get_context_handler(account: Account, Path(id): Path<String>) -> JsonResult {
    account
        .run_read(move |ctx| ctx.context_policy(&id, None))
        .await
        .map(Json)
}

pub(super) async fn update_context_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let change = parse_context_change(&body)?;
    account
        .run_write(move |ctx| ctx.context_policy(&id, Some(change)))
        .await
        .map(Json)
}

pub(super) async fn insights_handler(
    account: Account,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
) -> JsonResult {
    let raw = query.unwrap_or_default();
    let pairs = form_urlencoded::parse(raw.as_bytes());
    let first = |name: &str| pairs.clone().find(|(k, _)| k == name).map(|(_, v)| v);
    let before = first("before")
        .map(|v| {
            v.trim_matches(whitespace)
                .parse::<f64>()
                .ok()
                .and_then(positive_integer)
                .ok_or_else(|| DomainError::bad_request("请检查分页范围"))
        })
        .transpose()?;
    let limit = first("limit")
        .map(|v| {
            v.trim_matches(whitespace)
                .parse::<f64>()
                .ok()
                .and_then(positive_integer)
                .filter(|&n| (1..=48).contains(&n))
                .ok_or_else(|| DomainError::bad_request("请检查分页范围"))
        })
        .transpose()?
        .unwrap_or(24);
    let thinking = first("thinking").as_deref() == Some("1");
    account
        .run_read(move |ctx| ctx.conversation_insights(&id, before, limit, thinking))
        .await
        .map(Json)
}

pub(super) async fn agent_run_handler(
    account: Account,
    Path(run_id): Path<String>,
    RawQuery(query): RawQuery,
) -> JsonResult {
    let include_content = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "content")
        .is_some_and(|(_, v)| v == "1");
    account
        .run_read(move |ctx| ctx.agent_run_detail(&run_id, include_content))
        .await
        .map(Json)
}
