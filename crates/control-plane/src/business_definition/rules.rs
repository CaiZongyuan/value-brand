//! Cycle-Proof Declarative Rules Engine backed by `durable_jobs` (ADR 0027):
//! - Declarative filter AST with strict depth <= 4 & typed operators
//!   (`eq | ne | gt | gte | lt | lte | in | is_null | is_due | changed_to`)
//! - Edge-triggered `watch_fields` (`!matches(old) && matches(new)`)
//! - Disabled by default (`enabled = false`); enabling requires R2 CSCAP with dry-run preview
//! - Allowed actions: registered R0/R1 commands OR R2 commands (which create a pending
//!   `ApprovalIntent`, NEVER bypassing CSCAP!)
//! - Fenced `"business.rule_execute"` handler verifying:
//!   1) `assert_fencing_token`
//!   2) Live `rule.enabled == true && rule.revision == payload.rule_revision` + live grant epoch
//!   3) Causal chain `depth <= 3` + `(rule_id, record_id)` cycle breaker (auto-pauses after 3 rapid trips!)
//!   4) Hourly rate cap (`max_per_hour`)
use std::{collections::HashSet, sync::Arc};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::task::spawn_blocking;
use uuid::Uuid;

use super::{
    projections::{compare_json_eq, compare_json_values},
    schema::{
        DefinitionStatus, is_fixed_core_target, is_valid_schema_identifier, load_definition,
        parse_datetime_epoch_ms,
    },
};
use crate::{
    PrincipalKind, Snapshot,
    business::{
        BusinessError, BusinessResult, VerifiedActor, canonical_json, gateway,
        json_field_or_empty_obj, sha256_hex, template::DEFAULT_DEFINITION_ID, write_audit_log,
    },
    dataspace::SpaceNotifier,
    jobs::{DurableJob, JobError, JobOutcome, assert_fencing_token},
};

pub const RULE_EXECUTE_JOB_ACTION: &str = "business.rule_execute";
pub const MAX_FILTER_AST_DEPTH: usize = 4;
pub const MAX_RULE_CAUSAL_DEPTH: i64 = 3;
pub const CYCLE_BREAKER_TRIP_LIMIT: i64 = 3;
pub const CYCLE_BREAKER_WINDOW_MS: i64 = 60_000;
pub const DEFAULT_MAX_PER_HOUR: i64 = 60;
pub const MAX_ALLOWED_PER_HOUR: i64 = 1_000;
const DRY_RUN_SAMPLE_LIMIT: usize = 10;

/// Explicitly allowlisted commands that declarative rules may invoke.
/// NEVER includes `approval.confirm`, `definition.*`, `rule.*`, or `template.*`.
pub const ALLOWED_RULE_R1_ACTIONS: &[&str] = &[
    "task.create",
    "task.complete",
    "record.create",
    "record.update",
    "member.update",
    "employee.update",
    "appointment.book",
];

pub const ALLOWED_RULE_R2_ACTIONS: &[&str] = &[
    "member.archive",
    "member.batch_assign",
    "employee.archive",
    "appointment.cancel",
    "record.archive",
];

pub fn is_allowed_rule_action(command_id: &str) -> bool {
    ALLOWED_RULE_R1_ACTIONS.contains(&command_id) || ALLOWED_RULE_R2_ACTIONS.contains(&command_id)
}

pub fn is_r2_rule_action(command_id: &str) -> bool {
    ALLOWED_RULE_R2_ACTIONS.contains(&command_id)
}

// ============================================================================
// Declarative Filter AST (Strict Depth <= 4, Typed Operators)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FilterOp {
    Eq,
    Ne,
    Gt,
    Gte,
    Lt,
    Lte,
    In,
    IsNull,
    IsDue,
    ChangedTo,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FilterAst {
    And {
        conditions: Vec<FilterAst>,
    },
    Or {
        conditions: Vec<FilterAst>,
    },
    Not {
        condition: Box<FilterAst>,
    },
    Predicate {
        field: String,
        op: FilterOp,
        #[serde(default)]
        value: Value,
    },
}

/// Parses and validates a declarative filter AST with strict nesting depth `<= 4`.
/// Accepts both tagged `{ "kind": "and", "conditions": [...] }` and shorthand `{ "and": [...] }`
/// or `{ "field": "status", "op": "eq", "value": "x" }`.
pub fn parse_and_validate_filter_ast(raw: &Value) -> BusinessResult<FilterAst> {
    parse_ast_node(raw, 1)
}

fn parse_ast_node(raw: &Value, depth: usize) -> BusinessResult<FilterAst> {
    if depth > MAX_FILTER_AST_DEPTH {
        return Err(BusinessError::bad_request(
            "filter_ast_depth_exceeded",
            format!("规则过滤条件 AST 嵌套深度不能超过 {MAX_FILTER_AST_DEPTH} 层"),
        ));
    }
    let Some(obj) = raw.as_object() else {
        return Err(BusinessError::bad_request(
            "invalid_filter_ast",
            "filterAst 必须是 JSON 对象",
        ));
    };

    let kind = obj.get("kind").and_then(Value::as_str);

    if kind == Some("and") || (kind.is_none() && obj.contains_key("and")) {
        let items = obj
            .get("conditions")
            .or_else(|| obj.get("and"))
            .and_then(Value::as_array)
            .ok_or_else(|| {
                BusinessError::bad_request("invalid_filter_ast", "and 节点必须包含 conditions 数组")
            })?;
        if items.is_empty() || items.len() > 32 {
            return Err(BusinessError::bad_request(
                "invalid_filter_ast",
                "and 条件数组长度需在 1..=32 之间",
            ));
        }
        let mut parsed = Vec::with_capacity(items.len());
        for item in items {
            parsed.push(parse_ast_node(item, depth + 1)?);
        }
        return Ok(FilterAst::And { conditions: parsed });
    }

    if kind == Some("or") || (kind.is_none() && obj.contains_key("or")) {
        let items = obj
            .get("conditions")
            .or_else(|| obj.get("or"))
            .and_then(Value::as_array)
            .ok_or_else(|| {
                BusinessError::bad_request("invalid_filter_ast", "or 节点必须包含 conditions 数组")
            })?;
        if items.is_empty() || items.len() > 32 {
            return Err(BusinessError::bad_request(
                "invalid_filter_ast",
                "or 条件数组长度需在 1..=32 之间",
            ));
        }
        let mut parsed = Vec::with_capacity(items.len());
        for item in items {
            parsed.push(parse_ast_node(item, depth + 1)?);
        }
        return Ok(FilterAst::Or { conditions: parsed });
    }

    if kind == Some("not") || (kind.is_none() && obj.contains_key("not")) {
        let inner = obj
            .get("condition")
            .or_else(|| obj.get("not"))
            .ok_or_else(|| {
                BusinessError::bad_request("invalid_filter_ast", "not 节点必须包含 condition")
            })?;
        return Ok(FilterAst::Not {
            condition: Box::new(parse_ast_node(inner, depth + 1)?),
        });
    }

    if kind.is_none() || kind == Some("predicate") {
        let field = obj
            .get("field")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| is_valid_schema_identifier(s))
            .ok_or_else(|| {
                BusinessError::bad_request("invalid_filter_ast", "谓词缺少合法的 field 标识")
            })?
            .to_owned();
        let op_raw = obj
            .get("op")
            .ok_or_else(|| BusinessError::bad_request("invalid_filter_ast", "谓词缺少操作符 op"))?;
        let op: FilterOp = serde_json::from_value(op_raw.clone()).map_err(|_| {
            BusinessError::bad_request(
                "invalid_filter_op",
                "操作符仅支持 eq | ne | gt | gte | lt | lte | in | is_null | is_due | changed_to",
            )
        })?;
        let value = obj.get("value").cloned().unwrap_or(Value::Null);
        match op {
            FilterOp::In if !value.is_array() => {
                return Err(BusinessError::bad_request(
                    "invalid_filter_ast",
                    "in 操作符的 value 必须是数组",
                ));
            }
            FilterOp::Gt | FilterOp::Gte | FilterOp::Lt | FilterOp::Lte
                if !(value.is_number() || value.is_string()) =>
            {
                return Err(BusinessError::bad_request(
                    "invalid_filter_ast",
                    "大小比较操作符的 value 必须是数字或字符串",
                ));
            }
            _ => {}
        }
        return Ok(FilterAst::Predicate { field, op, value });
    }

    Err(BusinessError::bad_request(
        "invalid_filter_ast",
        "不支持的 filterAst 节点类型",
    ))
}

fn ast_has_changed_to(ast: &FilterAst) -> bool {
    match ast {
        FilterAst::And { conditions } | FilterAst::Or { conditions } => {
            conditions.iter().any(ast_has_changed_to)
        }
        FilterAst::Not { condition } => ast_has_changed_to(condition),
        FilterAst::Predicate { op, .. } => *op == FilterOp::ChangedTo,
    }
}

/// Evaluates `FilterAst` against a single state snapshot (or transition when `old_body` is supplied).
pub fn eval_filter_ast(
    ast: &FilterAst,
    old_body: Option<&Value>,
    new_body: &Value,
    now: i64,
) -> bool {
    match ast {
        FilterAst::And { conditions } => conditions
            .iter()
            .all(|c| eval_filter_ast(c, old_body, new_body, now)),
        FilterAst::Or { conditions } => conditions
            .iter()
            .any(|c| eval_filter_ast(c, old_body, new_body, now)),
        FilterAst::Not { condition } => !eval_filter_ast(condition, old_body, new_body, now),
        FilterAst::Predicate { field, op, value } => {
            let new_val = new_body.get(field).unwrap_or(&Value::Null);
            let old_val = old_body.and_then(|o| o.get(field)).unwrap_or(&Value::Null);
            match op {
                FilterOp::Eq => compare_json_eq(new_val, value),
                FilterOp::Ne => !compare_json_eq(new_val, value),
                FilterOp::Gt => compare_json_values(new_val, value).is_gt(),
                FilterOp::Gte => compare_json_values(new_val, value).is_ge(),
                FilterOp::Lt => compare_json_values(new_val, value).is_lt(),
                FilterOp::Lte => compare_json_values(new_val, value).is_le(),
                FilterOp::In => value
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|item| compare_json_eq(new_val, item))),
                FilterOp::IsNull => {
                    let want_null = value.as_bool().unwrap_or(true);
                    new_val.is_null() == want_null
                }
                FilterOp::IsDue => {
                    let offset_ms = value.as_i64().unwrap_or(0);
                    parse_datetime_epoch_ms(new_val)
                        .is_some_and(|ts| ts <= now.saturating_add(offset_ms))
                }
                FilterOp::ChangedTo => {
                    !compare_json_eq(old_val, value) && compare_json_eq(new_val, value)
                }
            }
        }
    }
}

/// Evaluates an edge-triggered rule (`!matches(old) && matches(new)` plus `watch_fields` change).
pub fn evaluate_edge_trigger(
    ast: &FilterAst,
    watch_fields: &[String],
    old_body: Option<&Value>,
    new_body: &Value,
    now: i64,
) -> bool {
    if let Some(old) = old_body
        && !watch_fields.is_empty()
    {
        let any_watched_changed = watch_fields.iter().any(|f| {
            let ov = old.get(f).unwrap_or(&Value::Null);
            let nv = new_body.get(f).unwrap_or(&Value::Null);
            !compare_json_eq(ov, nv)
        });
        if !any_watched_changed {
            return false;
        }
    }

    let new_matches = eval_filter_ast(ast, old_body, new_body, now);
    if !new_matches {
        return false;
    }

    match old_body {
        None => true,
        Some(old) => {
            if ast_has_changed_to(ast) {
                // `ChangedTo` already asserted `!eq(old, target) && eq(new, target)`.
                true
            } else {
                let old_matches = eval_filter_ast(ast, None, old, now);
                !old_matches
            }
        }
    }
}

// ============================================================================
// Rule Models & Persistence Queries
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusinessRuleRecord {
    pub rule_id: String,
    pub definition_id: String,
    pub object_id: String,
    pub name: String,
    pub event_kind: String,
    pub watch_fields: Vec<String>,
    pub filter_ast: FilterAst,
    pub action_command_id: String,
    pub action_template: Value,
    pub enabled: bool,
    pub revision: i64,
    pub max_per_hour: i64,
    pub cycle_trips: i64,
    pub paused_reason: Option<String>,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusinessRuleRunRecord {
    pub run_key: String,
    pub rule_id: String,
    pub rule_revision: i64,
    pub event_id: String,
    pub record_id: String,
    pub depth: i64,
    pub status: String,
    pub job_id: Option<String>,
    pub error: Option<String>,
    pub created_at: i64,
}

fn map_rule_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<BusinessRuleRecord> {
    let watch_raw: String = r.get(5)?;
    let filter_raw: String = r.get(6)?;
    let action_raw: String = r.get(8)?;
    let enabled_int: i64 = r.get(9)?;
    let watch_fields: Vec<String> = serde_json::from_str(&watch_raw).unwrap_or_default();
    let filter_ast: FilterAst = serde_json::from_str(&filter_raw).unwrap_or(FilterAst::Predicate {
        field: "id".into(),
        op: FilterOp::IsNull,
        value: Value::Bool(false),
    });
    let action_template = json_field_or_empty_obj(&action_raw);
    Ok(BusinessRuleRecord {
        rule_id: r.get(0)?,
        definition_id: r.get(1)?,
        object_id: r.get(2)?,
        name: r.get(3)?,
        event_kind: r.get(4)?,
        watch_fields,
        filter_ast,
        action_command_id: r.get(7)?,
        action_template,
        enabled: enabled_int != 0,
        revision: r.get(10)?,
        max_per_hour: r.get(11)?,
        cycle_trips: r.get(12)?,
        paused_reason: r.get(13)?,
        created_by: r.get(14)?,
        created_at: r.get(15)?,
        updated_at: r.get(16)?,
    })
}

pub(crate) fn load_rule(
    conn: &Connection,
    rule_id: &str,
) -> BusinessResult<Option<BusinessRuleRecord>> {
    conn.prepare_cached(
        "SELECT rule_id, definition_id, object_id, name, event_kind,
                watch_fields_json, filter_ast_json, action_command_id, action_template_json,
                enabled, revision, max_per_hour, cycle_trips, paused_reason,
                created_by, created_at, updated_at
         FROM business_rules
         WHERE rule_id=?1",
    )?
    .query_row([rule_id], map_rule_row)
    .optional()
    .map_err(Into::into)
}

pub(crate) fn list_rules(
    conn: &Connection,
    input: &Value,
) -> BusinessResult<Vec<BusinessRuleRecord>> {
    let object_id = input
        .get("objectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let enabled_filter = input.get("enabled").and_then(Value::as_bool);

    let mut stmt = conn.prepare_cached(
        "SELECT rule_id, definition_id, object_id, name, event_kind,
                watch_fields_json, filter_ast_json, action_command_id, action_template_json,
                enabled, revision, max_per_hour, cycle_trips, paused_reason,
                created_by, created_at, updated_at
         FROM business_rules
         ORDER BY created_at DESC, rule_id ASC",
    )?;
    let all: Vec<BusinessRuleRecord> = stmt
        .query_map([], map_rule_row)?
        .collect::<rusqlite::Result<_>>()?;
    Ok(all
        .into_iter()
        .filter(|r| {
            if let Some(oid) = object_id
                && r.object_id != oid
            {
                return false;
            }
            if let Some(en) = enabled_filter
                && r.enabled != en
            {
                return false;
            }
            true
        })
        .collect())
}

pub(crate) fn list_rule_runs(
    conn: &Connection,
    input: &Value,
) -> BusinessResult<Vec<BusinessRuleRunRecord>> {
    let rule_id = input
        .get("ruleId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let status = input
        .get("status")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let limit = input
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(100)
        .clamp(1, 200) as usize;

    let mut stmt = conn.prepare_cached(
        "SELECT run_key, rule_id, rule_revision, event_id, record_id, depth,
                status, job_id, error, created_at
         FROM business_rule_runs
         ORDER BY created_at DESC, run_key DESC
         LIMIT 500",
    )?;
    let all: Vec<BusinessRuleRunRecord> = stmt
        .query_map([], |r| {
            Ok(BusinessRuleRunRecord {
                run_key: r.get(0)?,
                rule_id: r.get(1)?,
                rule_revision: r.get(2)?,
                event_id: r.get(3)?,
                record_id: r.get(4)?,
                depth: r.get(5)?,
                status: r.get(6)?,
                job_id: r.get(7)?,
                error: r.get(8)?,
                created_at: r.get(9)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(all
        .into_iter()
        .filter(|run| {
            if let Some(rid) = rule_id
                && run.rule_id != rid
            {
                return false;
            }
            if let Some(st) = status
                && run.status != st
            {
                return false;
            }
            true
        })
        .take(limit)
        .collect())
}

// ============================================================================
// Rule Command Planning & Execution (`rule.create`, `rule.enable`, `rule.disable`)
// ============================================================================

pub(crate) fn prepare_rule_create(conn: &Connection, input: &Value) -> BusinessResult<Value> {
    if input.get("enabled").and_then(Value::as_bool) == Some(true) {
        return Err(BusinessError::bad_request(
            "rule_must_enable_via_cscap",
            "规则创建时默认禁用（enabled=false），启用规则必须走 R2 CSCAP rule.enable 审批流程",
        ));
    }
    let definition_id = input
        .get("definitionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_DEFINITION_ID)
        .to_owned();
    let object_id = input
        .get("objectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| BusinessError::bad_request("invalid_input", "缺少 objectId"))?
        .to_owned();
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 120)
        .ok_or_else(|| BusinessError::bad_request("invalid_input", "缺少合法规则名称 name"))?
        .to_owned();
    let event_kind = input
        .get("eventKind")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("record.updated")
        .to_owned();
    if !matches!(
        event_kind.as_str(),
        "record.created" | "record.updated" | "record.archived" | "record.upserted"
    ) {
        return Err(BusinessError::bad_request(
            "invalid_event_kind",
            "eventKind 仅支持 record.created | record.updated | record.archived | record.upserted",
        ));
    }

    let (_, doc) = load_definition(conn, &definition_id)?;
    let obj_exists = doc
        .find_object(&object_id)
        .is_some_and(|o| o.status == DefinitionStatus::Active)
        || is_fixed_core_target(&object_id);
    if !obj_exists {
        return Err(BusinessError::not_found(
            "object_not_found",
            format!("规则绑定的业务对象「{object_id}」不存在或已归档"),
        ));
    }

    let watch_fields: Vec<String> = input
        .get("watchFields")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    for wf in &watch_fields {
        if !is_valid_schema_identifier(wf) {
            return Err(BusinessError::bad_request(
                "invalid_watch_field",
                format!("watchFields 包含非法字段名「{wf}」"),
            ));
        }
    }

    let filter_raw = input
        .get("filterAst")
        .ok_or_else(|| BusinessError::bad_request("invalid_input", "缺少 filterAst"))?;
    let filter_ast = parse_and_validate_filter_ast(filter_raw)?;

    let action_command_id = input
        .get("actionCommandId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| BusinessError::bad_request("invalid_input", "缺少 actionCommandId"))?
        .to_owned();
    if !is_allowed_rule_action(&action_command_id) {
        return Err(BusinessError::forbidden(
            "disallowed_rule_action",
            format!("规则动作命令「{action_command_id}」不在安全白名单中"),
        ));
    }

    let action_template = input
        .get("actionTemplate")
        .cloned()
        .filter(Value::is_object)
        .ok_or_else(|| {
            BusinessError::bad_request("invalid_input", "actionTemplate 必须是 JSON 对象")
        })?;

    let max_per_hour = input
        .get("maxPerHour")
        .and_then(Value::as_i64)
        .unwrap_or(DEFAULT_MAX_PER_HOUR);
    if !(1..=MAX_ALLOWED_PER_HOUR).contains(&max_per_hour) {
        return Err(BusinessError::bad_request(
            "invalid_max_per_hour",
            format!("maxPerHour 需在 1..={MAX_ALLOWED_PER_HOUR} 之间"),
        ));
    }

    let rule_id = match input
        .get("ruleId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(id) => {
            if !is_valid_schema_identifier(id) {
                return Err(BusinessError::bad_request("invalid_rule_id", "ruleId 无效"));
            }
            if load_rule(conn, id)?.is_some() {
                return Err(BusinessError::conflict(
                    "rule_already_exists",
                    format!("规则「{id}」已存在"),
                ));
            }
            id.to_owned()
        }
        None => format!("rule_{}", Uuid::new_v4().simple()),
    };

    Ok(json!({
        "commandId": "rule.create",
        "ruleId": rule_id,
        "definitionId": definition_id,
        "objectId": object_id,
        "name": name,
        "eventKind": event_kind,
        "watchFields": watch_fields,
        "filterAst": filter_ast,
        "actionCommandId": action_command_id,
        "actionTemplate": action_template,
        "maxPerHour": max_per_hour,
        "enabled": false,
    }))
}

pub(crate) fn execute_rule_create(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    plan: &Value,
    now: i64,
) -> BusinessResult<BusinessRuleRecord> {
    let rule_id = plan
        .get("ruleId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 ruleId"))?;
    let definition_id = plan
        .get("definitionId")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_DEFINITION_ID);
    let object_id = plan
        .get("objectId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 objectId"))?;
    let name = plan
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 name"))?;
    let event_kind = plan
        .get("eventKind")
        .and_then(Value::as_str)
        .unwrap_or("record.updated");
    let watch_json = serde_json::to_string(plan.get("watchFields").unwrap_or(&json!([])))
        .unwrap_or_else(|_| "[]".into());
    let filter_json = serde_json::to_string(plan.get("filterAst").unwrap_or(&json!({})))
        .unwrap_or_else(|_| "{}".into());
    let action_command_id = plan
        .get("actionCommandId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 actionCommandId"))?;
    let action_template_json =
        serde_json::to_string(plan.get("actionTemplate").unwrap_or(&json!({})))
            .unwrap_or_else(|_| "{}".into());
    let max_per_hour = plan
        .get("maxPerHour")
        .and_then(Value::as_i64)
        .unwrap_or(DEFAULT_MAX_PER_HOUR);

    tx.execute(
        "INSERT INTO business_rules(
            rule_id, definition_id, object_id, name, event_kind,
            watch_fields_json, filter_ast_json, action_command_id, action_template_json,
            enabled, revision, max_per_hour, cycle_trips, paused_reason,
            created_by, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, 1, ?10, 0, NULL, ?11, ?12, ?12)",
        params![
            rule_id,
            definition_id,
            object_id,
            name,
            event_kind,
            watch_json,
            filter_json,
            action_command_id,
            action_template_json,
            max_per_hour,
            &actor.user_id,
            now,
        ],
    )?;

    load_rule(tx, rule_id)?.ok_or_else(BusinessError::internal)
}

#[derive(Clone, Debug)]
pub struct PreparedRuleEnable {
    pub rule: BusinessRuleRecord,
    pub dry_run_total_scanned: usize,
    pub dry_run_matched_count: usize,
    pub sample_matched_record_ids: Vec<String>,
    pub warnings: Vec<String>,
    pub canonical_plan: Value,
    pub preview_data: Value,
}

/// R2 CSCAP dry-run match preview before enabling a rule (`rule.enable`).
pub(crate) fn prepare_rule_enable(
    conn: &Connection,
    input: &Value,
    now: i64,
) -> BusinessResult<PreparedRuleEnable> {
    let rule_id = input
        .get("ruleId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| BusinessError::bad_request("invalid_input", "缺少 ruleId"))?;
    let rule = load_rule(conn, rule_id)?.ok_or_else(|| {
        BusinessError::not_found("rule_not_found", format!("未找到规则「{rule_id}」"))
    })?;

    let (_, doc) = load_definition(conn, &rule.definition_id)?;
    let space_id = doc.effective_space_id();

    let mut total_scanned = 0usize;
    let mut matched_count = 0usize;
    let mut sample_ids = Vec::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT record_id, body_json
             FROM app_records
             WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL
             ORDER BY record_id ASC",
        )?;
        let rows = stmt.query_map(params![space_id, &rule.object_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (rec_id, body_raw) = row?;
            total_scanned += 1;
            let body = json_field_or_empty_obj(&body_raw);
            if eval_filter_ast(&rule.filter_ast, None, &body, now) {
                matched_count += 1;
                if sample_ids.len() < DRY_RUN_SAMPLE_LIMIT {
                    sample_ids.push(rec_id);
                }
            }
        }
    }

    let mut warnings = Vec::new();
    if is_r2_rule_action(&rule.action_command_id) {
        warnings.push(format!(
            "该规则动作「{}」属于 R2 高风险命令，触发时将自动生成待审 CSCAP 审批单（不会绕过人工确认）",
            rule.action_command_id
        ));
    }
    if rule.paused_reason.is_some() {
        warnings.push(format!(
            "该规则曾被自动熔断暂停（原因：{}），重新启用将重置熔断计数",
            rule.paused_reason.as_deref().unwrap_or("unknown")
        ));
    }

    let canonical_plan = json!({
        "commandId": "rule.enable",
        "ruleId": rule.rule_id,
        "expectedRevision": rule.revision,
    });
    let preview_data = json!({
        "ruleId": rule.rule_id,
        "name": rule.name,
        "objectId": rule.object_id,
        "actionCommandId": rule.action_command_id,
        "dryRunTotalScanned": total_scanned,
        "dryRunMatchedCount": matched_count,
        "sampleMatchedRecordIds": sample_ids,
        "maxPerHour": rule.max_per_hour,
    });

    Ok(PreparedRuleEnable {
        rule,
        dry_run_total_scanned: total_scanned,
        dry_run_matched_count: matched_count,
        sample_matched_record_ids: sample_ids,
        warnings,
        canonical_plan,
        preview_data,
    })
}

pub(crate) fn execute_rule_enable(
    tx: &Transaction<'_>,
    plan: &Value,
    now: i64,
) -> BusinessResult<BusinessRuleRecord> {
    let rule_id = plan
        .get("ruleId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 ruleId"))?;
    let updated = tx.execute(
        "UPDATE business_rules
         SET enabled=1, revision=revision+1, cycle_trips=0, paused_reason=NULL, updated_at=?1
         WHERE rule_id=?2",
        params![now, rule_id],
    )?;
    if updated != 1 {
        return Err(BusinessError::not_found("rule_not_found", "未找到对应规则"));
    }
    load_rule(tx, rule_id)?.ok_or_else(BusinessError::internal)
}

pub(crate) fn execute_rule_disable(
    tx: &Transaction<'_>,
    plan: &Value,
    now: i64,
) -> BusinessResult<BusinessRuleRecord> {
    let rule_id = plan
        .get("ruleId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 ruleId"))?;
    let reason = plan
        .get("reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("disabled_by_user");
    let updated = tx.execute(
        "UPDATE business_rules
         SET enabled=0, revision=revision+1, paused_reason=?1, updated_at=?2
         WHERE rule_id=?3",
        params![reason, now, rule_id],
    )?;
    if updated != 1 {
        return Err(BusinessError::not_found("rule_not_found", "未找到对应规则"));
    }
    load_rule(tx, rule_id)?.ok_or_else(BusinessError::internal)
}

// ============================================================================
// Enqueue Triggered Rules into `durable_jobs` (Single-Tx Idempotent)
// ============================================================================

fn compute_actor_grant_hash(conn: &Connection, user_id: &str) -> BusinessResult<String> {
    let auth_role: String = conn
        .prepare_cached("SELECT role FROM auth_user WHERE id=?1")?
        .query_row([user_id], |r| r.get(0))
        .optional()?
        .unwrap_or_else(|| "MISSING".into());
    let (epoch_sum, active_bindings): (i64, i64) = conn.query_row(
        "SELECT coalesce(sum(grant_epoch), 0), count(*)
         FROM business_role_bindings
         WHERE subject_kind='user' AND subject_id=?1 AND revoked_at IS NULL",
        [user_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let emp_status: String = conn
        .prepare_cached("SELECT status FROM business_employees WHERE account_id=?1")?
        .query_row([user_id], |r| r.get(0))
        .optional()?
        .unwrap_or_else(|| "NONE".into());
    Ok(sha256_hex(
        format!("{user_id}|{auth_role}|e{epoch_sum}|b{active_bindings}|emp:{emp_status}")
            .as_bytes(),
    ))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn enqueue_matching_rules_in_tx(
    tx: &Transaction<'_>,
    space_id: &str,
    object_id: &str,
    event_kind: &str,
    event_id: &str,
    record_id: &str,
    subject_id: Option<&str>,
    old_body: Option<&Value>,
    new_body: &Value,
    causal_depth: i64,
    now: i64,
) -> BusinessResult<Vec<String>> {
    let rules: Vec<BusinessRuleRecord> = {
        let mut stmt = tx.prepare_cached(
            "SELECT rule_id, definition_id, object_id, name, event_kind,
                    watch_fields_json, filter_ast_json, action_command_id, action_template_json,
                    enabled, revision, max_per_hour, cycle_trips, paused_reason,
                    created_by, created_at, updated_at
             FROM business_rules
             WHERE object_id=?1 AND enabled=1 AND (event_kind=?2 OR event_kind='record.upserted')
             ORDER BY rule_id ASC",
        )?;
        let rows = stmt.query_map(params![object_id, event_kind], map_rule_row)?;
        rows.collect::<rusqlite::Result<_>>()?
    };

    let mut enqueued_job_ids = Vec::new();
    let next_depth = causal_depth + 1;

    for rule in rules {
        if !evaluate_edge_trigger(
            &rule.filter_ast,
            &rule.watch_fields,
            old_body,
            new_body,
            now,
        ) {
            continue;
        }

        // Deterministic idempotency key per ADR 0027: `rule:{ruleId}:r{ruleRev}:ev:{eventId}:a{idx}`
        let run_key = format!(
            "rule:{}:r{}:ev:{}:a0",
            rule.rule_id, rule.revision, event_id
        );
        let existing_job: Option<String> = tx
            .prepare_cached(
                "SELECT job_id FROM durable_jobs WHERE space_id=?1 AND idempotency_key=?2",
            )?
            .query_row(params![space_id, &run_key], |r| r.get(0))
            .optional()?;
        if existing_job.is_some() {
            continue;
        }

        let grant_hash = compute_actor_grant_hash(tx, &rule.created_by)?;
        let job_id = Uuid::new_v4().to_string();
        let payload = json!({
            "runKey": run_key,
            "ruleId": rule.rule_id,
            "ruleRevision": rule.revision,
            "eventId": event_id,
            "eventKind": event_kind,
            "spaceId": space_id,
            "objectId": object_id,
            "recordId": record_id,
            "subjectId": subject_id,
            "recordBody": new_body,
            "depth": next_depth,
            "grantHash": grant_hash,
        });
        let payload_json = canonical_json(&payload);

        tx.execute(
            "INSERT INTO durable_jobs(
                job_id, space_id, account_id, action, payload_json, trigger_kind,
                due_at, state, attempt, max_attempts, lease_owner, lease_until,
                fencing_token, deadline_at, idempotency_key, quota_reservation_id,
                result_json, last_error, created_at, updated_at
             ) VALUES (?1,?2,?3,?4,?5,'condition',?6,'queued',0,3,NULL,NULL,0,NULL,?7,NULL,NULL,NULL,?6,?6)",
            params![
                &job_id,
                space_id,
                &rule.created_by,
                RULE_EXECUTE_JOB_ACTION,
                &payload_json,
                now,
                &run_key,
            ],
        )?;

        tx.execute(
            "INSERT OR IGNORE INTO business_rule_runs(
                run_key, rule_id, rule_revision, event_id, record_id, depth,
                status, job_id, error, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'queued', ?7, NULL, ?8)",
            params![
                &run_key,
                &rule.rule_id,
                rule.revision,
                event_id,
                record_id,
                next_depth,
                &job_id,
                now,
            ],
        )?;

        enqueued_job_ids.push(job_id);
    }

    Ok(enqueued_job_ids)
}

// ============================================================================
// Safe Declarative Template Substitution
// ============================================================================

fn lookup_placeholder(path: &str, ctx: &Value) -> Option<Value> {
    let mut current = ctx;
    for part in path.trim().split('.') {
        current = current.get(part)?;
    }
    Some(current.clone())
}

fn value_as_display_str(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

pub fn render_action_template(template: &Value, ctx: &Value) -> Value {
    match template {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k.clone(), render_action_template(v, ctx));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|i| render_action_template(i, ctx))
                .collect(),
        ),
        Value::String(s) => {
            let trimmed = s.trim();
            // Whole-value placeholder preserves original JSON type (numbers, booleans, nulls).
            if trimmed.starts_with("{{")
                && trimmed.ends_with("}}")
                && trimmed.matches("{{").count() == 1
            {
                let path = &trimmed[2..trimmed.len() - 2];
                return lookup_placeholder(path, ctx).unwrap_or(Value::Null);
            }
            // Inline string interpolation for `"Follow up {{record.memberName}}"`.
            let mut result = String::with_capacity(s.len());
            let mut rest = s.as_str();
            while let Some(start) = rest.find("{{") {
                result.push_str(&rest[..start]);
                let after_open = &rest[start + 2..];
                if let Some(end) = after_open.find("}}") {
                    let path = &after_open[..end];
                    if let Some(val) = lookup_placeholder(path, ctx) {
                        result.push_str(&value_as_display_str(&val));
                    }
                    rest = &after_open[end + 2..];
                } else {
                    result.push_str(&rest[start..]);
                    rest = "";
                    break;
                }
            }
            result.push_str(rest);
            Value::String(result)
        }
        other => other.clone(),
    }
}

fn load_live_rule_actor(
    tx: &Transaction<'_>,
    instance_id: &str,
    user_id: &str,
    rule_id: &str,
) -> BusinessResult<Option<VerifiedActor>> {
    let auth_role: Option<String> = tx
        .prepare_cached(
            "SELECT CASE WHEN role='admin' THEN 'admin' ELSE 'user' END
             FROM auth_user WHERE id=?1",
        )?
        .query_row([user_id], |r| r.get(0))
        .optional()?;
    let Some(auth_role) = auth_role else {
        return Ok(None);
    };

    let mut business_roles = HashSet::new();
    {
        let mut stmt = tx.prepare_cached(
            "SELECT role FROM business_role_bindings
             WHERE subject_kind='user' AND subject_id=?1 AND revoked_at IS NULL",
        )?;
        let rows = stmt.query_map([user_id], |r| r.get::<_, String>(0))?;
        for r in rows {
            business_roles.insert(r?);
        }
    }
    if let Some(emp_role) = tx
        .prepare_cached(
            "SELECT role FROM business_employees WHERE account_id=?1 AND status='active'",
        )?
        .query_row([user_id], |r| r.get::<_, String>(0))
        .optional()?
    {
        business_roles.insert(emp_role);
    }

    Ok(Some(VerifiedActor {
        instance_id: instance_id.to_owned(),
        user_id: user_id.to_owned(),
        session_id: format!("pi:rule:{rule_id}"),
        auth_role,
        business_roles,
        principal: PrincipalKind::PiServerRun {
            run_id: format!("rule:{rule_id}"),
        },
    }))
}

#[allow(clippy::too_many_arguments)]
fn record_rule_run_status(
    tx: &Transaction<'_>,
    run_key: &str,
    rule_id: &str,
    rule_revision: i64,
    event_id: &str,
    record_id: &str,
    depth: i64,
    status: &str,
    job_id: &str,
    error: Option<&str>,
    now: i64,
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO business_rule_runs(
            run_key, rule_id, rule_revision, event_id, record_id, depth,
            status, job_id, error, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(run_key) DO UPDATE SET
            status=excluded.status,
            job_id=excluded.job_id,
            error=excluded.error",
        params![
            run_key,
            rule_id,
            rule_revision,
            event_id,
            record_id,
            depth,
            status,
            job_id,
            error,
            now,
        ],
    )?;
    Ok(())
}

// ============================================================================
// Fenced `BusinessJobExecutor` Handler (`business.rule_execute`)
// ============================================================================

pub(crate) async fn run_rule_execute_job(
    state: Snapshot,
    _notifier: Arc<SpaceNotifier>,
    job: DurableJob,
) -> JobOutcome {
    let rule_id = match job.payload.get("ruleId").and_then(Value::as_str) {
        Some(v) => v.to_owned(),
        None => return JobOutcome::PermanentError("invalid_rule_payload:ruleId".into()),
    };
    let rule_revision = job
        .payload
        .get("ruleRevision")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let event_id = job
        .payload
        .get("eventId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let object_id = job
        .payload
        .get("objectId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let record_id = job
        .payload
        .get("recordId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let subject_id = job
        .payload
        .get("subjectId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let record_body = job
        .payload
        .get("recordBody")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let depth = job
        .payload
        .get("depth")
        .and_then(Value::as_i64)
        .unwrap_or(1);
    let expected_grant_hash = job
        .payload
        .get("grantHash")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let run_key = job
        .payload
        .get("runKey")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| job.idempotency_key.clone());

    let job_id = job.job_id.clone();
    let fencing_token = job.fencing_token;
    let instance_id = state.instance_id.clone();

    let res = spawn_blocking(move || -> Result<Value, JobError> {
        let mut db = state.write_connection().map_err(|_| JobError::Internal)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = crate::jobs::now_ms();

        // Check 1: Always verify live fencing token inside BEGIN IMMEDIATE first!
        assert_fencing_token(&tx, &job_id, fencing_token)?;

        // Idempotency check on `business_rule_runs`: never double-execute same `run_key`.
        let prior_status: Option<String> = tx
            .prepare_cached("SELECT status FROM business_rule_runs WHERE run_key=?1")?
            .query_row([&run_key], |r| r.get(0))
            .optional()?;
        if matches!(
            prior_status.as_deref(),
            Some("executed" | "approval_created")
        ) {
            tx.commit()?;
            return Ok(json!({
                "executed": false,
                "replayed": true,
                "status": prior_status,
                "runKey": run_key,
            }));
        }

        // Check 2: Verify live `rule.enabled == true && rule.revision == payload.rule_revision` + live grant epoch!
        let live_rule = load_rule(&tx, &rule_id).map_err(|_| JobError::Internal)?;
        let Some(rule) = live_rule else {
            tx.commit()?;
            return Ok(json!({
                "executed": false,
                "skipped": true,
                "status": "skipped_disabled",
                "reason": "rule_deleted",
            }));
        };
        if !rule.enabled || rule.revision != rule_revision {
            record_rule_run_status(
                &tx,
                &run_key,
                &rule.rule_id,
                rule_revision,
                &event_id,
                &record_id,
                depth,
                "skipped_disabled",
                &job_id,
                Some("rule_disabled_or_revision_changed"),
                now,
            )?;
            tx.commit()?;
            return Ok(json!({
                "executed": false,
                "skipped": true,
                "status": "skipped_disabled",
                "reason": "rule_disabled_or_revision_changed",
                "ruleId": rule.rule_id,
            }));
        }

        let live_grant_hash =
            compute_actor_grant_hash(&tx, &rule.created_by).map_err(|_| JobError::Internal)?;
        if !expected_grant_hash.is_empty() && live_grant_hash != expected_grant_hash {
            record_rule_run_status(
                &tx,
                &run_key,
                &rule.rule_id,
                rule_revision,
                &event_id,
                &record_id,
                depth,
                "skipped_disabled",
                &job_id,
                Some("grant_epoch_changed"),
                now,
            )?;
            tx.commit()?;
            return Ok(json!({
                "executed": false,
                "skipped": true,
                "status": "skipped_disabled",
                "reason": "grant_epoch_changed",
            }));
        }

        // Check 3: Causal chain `depth <= 3` + `(rule_id, record_id)` cycle breaker (auto-pauses after 3 rapid trips!)
        let recent_same_record: i64 = tx.query_row(
            "SELECT count(*) FROM business_rule_runs
             WHERE rule_id=?1 AND record_id=?2
               AND status IN ('executed', 'approval_created')
               AND created_at >= ?3",
            params![&rule.rule_id, &record_id, now - CYCLE_BREAKER_WINDOW_MS],
            |r| r.get(0),
        )?;

        if depth > MAX_RULE_CAUSAL_DEPTH || recent_same_record >= CYCLE_BREAKER_TRIP_LIMIT {
            let reason = if depth > MAX_RULE_CAUSAL_DEPTH {
                "max_causal_depth_exceeded"
            } else {
                "record_cycle_breaker"
            };
            let new_trips = rule.cycle_trips + 1;
            let auto_paused = new_trips >= CYCLE_BREAKER_TRIP_LIMIT;
            if auto_paused {
                tx.execute(
                    "UPDATE business_rules
                     SET cycle_trips=?1, enabled=0, revision=revision+1,
                         paused_reason='cycle_breaker_tripped', updated_at=?2
                     WHERE rule_id=?3",
                    params![new_trips, now, &rule.rule_id],
                )?;
            } else {
                tx.execute(
                    "UPDATE business_rules
                     SET cycle_trips=?1, updated_at=?2
                     WHERE rule_id=?3",
                    params![new_trips, now, &rule.rule_id],
                )?;
            }
            record_rule_run_status(
                &tx,
                &run_key,
                &rule.rule_id,
                rule_revision,
                &event_id,
                &record_id,
                depth,
                "skipped_cycle",
                &job_id,
                Some(reason),
                now,
            )?;
            tx.commit()?;
            return Ok(json!({
                "executed": false,
                "skipped": true,
                "status": "skipped_cycle",
                "reason": reason,
                "depth": depth,
                "cycleTrips": new_trips,
                "autoPaused": auto_paused,
            }));
        }

        // Check 4: Hourly rate cap (`max_per_hour`)
        let hourly_runs: i64 = tx.query_row(
            "SELECT count(*) FROM business_rule_runs
             WHERE rule_id=?1
               AND status IN ('executed', 'approval_created')
               AND created_at >= ?2",
            params![&rule.rule_id, now - 3_600_000],
            |r| r.get(0),
        )?;
        if hourly_runs >= rule.max_per_hour {
            record_rule_run_status(
                &tx,
                &run_key,
                &rule.rule_id,
                rule_revision,
                &event_id,
                &record_id,
                depth,
                "skipped_rate_limit",
                &job_id,
                Some("max_per_hour_exceeded"),
                now,
            )?;
            tx.commit()?;
            return Ok(json!({
                "executed": false,
                "skipped": true,
                "status": "skipped_rate_limit",
                "reason": "max_per_hour_exceeded",
                "maxPerHour": rule.max_per_hour,
            }));
        }

        // Build live verified rule actor & verify command authorization.
        let actor_opt = load_live_rule_actor(&tx, &instance_id, &rule.created_by, &rule.rule_id)
            .map_err(|_| JobError::Internal)?;
        let Some(actor) = actor_opt else {
            record_rule_run_status(
                &tx,
                &run_key,
                &rule.rule_id,
                rule_revision,
                &event_id,
                &record_id,
                depth,
                "skipped_disabled",
                &job_id,
                Some("creator_account_missing"),
                now,
            )?;
            tx.commit()?;
            return Ok(json!({
                "executed": false,
                "skipped": true,
                "status": "skipped_disabled",
                "reason": "creator_account_missing",
            }));
        };
        if gateway::authorize_command_actor(&actor, &rule.action_command_id).is_err() {
            record_rule_run_status(
                &tx,
                &run_key,
                &rule.rule_id,
                rule_revision,
                &event_id,
                &record_id,
                depth,
                "skipped_disabled",
                &job_id,
                Some("creator_role_revoked"),
                now,
            )?;
            tx.commit()?;
            return Ok(json!({
                "executed": false,
                "skipped": true,
                "status": "skipped_disabled",
                "reason": "creator_role_revoked",
            }));
        }

        // Render declarative action template safely.
        let mut record_ctx = record_body.as_object().cloned().unwrap_or_default();
        record_ctx.insert("recordId".into(), json!(record_id));
        record_ctx.insert("objectId".into(), json!(object_id));
        record_ctx.insert("subjectId".into(), json!(subject_id));
        let ctx = json!({
            "record": Value::Object(record_ctx),
            "event": {
                "eventId": event_id,
                "objectId": object_id,
                "recordId": record_id,
            },
            "rule": {
                "ruleId": rule.rule_id,
                "name": rule.name,
                "revision": rule.revision,
            },
        });
        let rendered_input = render_action_template(&rule.action_template, &ctx);

        // Execute R0/R1 directly or propose R2 CSCAP ApprovalIntent (NEVER bypassing CSCAP!).
        match gateway::execute_rule_action_in_tx(
            &tx,
            &actor,
            &rule.action_command_id,
            &rendered_input,
            &run_key,
            depth,
            now,
        ) {
            Ok(outcome) => {
                let status_label = if outcome.approval_id.is_some() {
                    "approval_created"
                } else {
                    "executed"
                };
                record_rule_run_status(
                    &tx,
                    &run_key,
                    &rule.rule_id,
                    rule_revision,
                    &event_id,
                    &record_id,
                    depth,
                    status_label,
                    &job_id,
                    None,
                    now,
                )?;
                let _ = write_audit_log(
                    &tx,
                    &rule.action_command_id,
                    outcome.risk_tier.as_str(),
                    &actor,
                    "rule",
                    outcome.approval_id.as_deref(),
                    outcome.receipt_id.as_deref(),
                    &outcome.target_kind,
                    &outcome.target_id,
                    &format!("[规则 {}] {}", rule.name, outcome.summary),
                    &outcome.diff,
                    status_label,
                    now,
                );
                tx.commit()?;
                Ok(json!({
                    "executed": status_label == "executed",
                    "status": status_label,
                    "runKey": run_key,
                    "ruleId": rule.rule_id,
                    "actionCommandId": rule.action_command_id,
                    "depth": depth,
                    "approvalId": outcome.approval_id,
                    "data": outcome.data,
                }))
            }
            Err(err) => {
                let err_str = format!("{}:{}", err.code, err.message);
                record_rule_run_status(
                    &tx,
                    &run_key,
                    &rule.rule_id,
                    rule_revision,
                    &event_id,
                    &record_id,
                    depth,
                    "failed",
                    &job_id,
                    Some(&err_str),
                    now,
                )?;
                tx.commit()?;
                Err(JobError::Forbidden(err_str))
            }
        }
    })
    .await;

    match res {
        Ok(Ok(data)) => JobOutcome::Succeeded(data),
        Ok(Err(JobError::StaleFencingToken)) => {
            JobOutcome::PermanentError("stale_fencing_token".into())
        }
        Ok(Err(JobError::Forbidden(msg))) => JobOutcome::PermanentError(msg),
        Ok(Err(err)) => JobOutcome::RetryableError(format!("rule_execute_failed:{err}")),
        Err(_) => JobOutcome::RetryableError("rule_execute_join_error".into()),
    }
}
