use std::collections::{HashMap, HashSet};

use axum::{
    Json,
    extract::{Path, RawQuery, State},
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Map, Value, json};
use tokio::task::spawn_blocking;
use uuid::Uuid;

use super::{
    BusinessError, BusinessResult, RequestPrincipal, VerifiedActor, canonical_json, cscap,
    json_field_or_empty_obj, now_ms, sanitize_audit_text, sanitize_audit_value, sha256_hex,
    template::{self, DEFAULT_DEFINITION_ID, TemplateKind},
    verify_live_principal, write_audit_log,
};
use crate::{
    PrincipalKind, Snapshot,
    business::models::{
        AppointmentRecord, AuditLogRecord, BaseStateSpec, BusinessCounts, BusinessDescribeResult,
        CommandDescriptor, CommandExecuteRequest, CommandExecuteResponse, CommandPreviewRequest,
        CommandPreviewResponse, EmployeeRecord, MemberRecord, RiskTier, ServiceRecord,
        StateTargetRef, TaskRecord, TemplateInstallRecord,
    },
};

pub struct PlanExecutionOutput {
    pub data: Value,
    pub target_kind: String,
    pub target_id: String,
    pub summary: String,
    pub diff: Value,
}

/// Canonical command catalog. Strictly NEVER registers `approval.confirm` or any approval mutation.
pub fn catalog_descriptors() -> Vec<CommandDescriptor> {
    vec![
        CommandDescriptor {
            command_id: "business.describe".into(),
            title: "业务概览".into(),
            description: "读取当前实例的业务模板、定义版本与核心实体计数".into(),
            risk_tier: RiskTier::R0,
            idempotent: true,
            parameters_schema: json!({ "type": "object", "properties": {} }),
        },
        CommandDescriptor {
            command_id: "template.install".into(),
            title: "安装业务模板".into(),
            description: "安装 Vivian Club（5项服务+角色+初始定义，零虚假会员）或 Blank 空白模板".into(),
            risk_tier: RiskTier::R2,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["templateId"],
                "properties": {
                    "templateId": { "type": "string", "enum": ["vivian_club", "blank"] }
                }
            }),
        },
        CommandDescriptor {
            command_id: "employee.search".into(),
            title: "查询员工".into(),
            description: "按姓名、角色、团队或绑定状态检索员工档案".into(),
            risk_tier: RiskTier::R0,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "role": { "type": "string" },
                    "teamId": { "type": "string" },
                    "status": { "type": "string" },
                    "unboundOnly": { "type": "boolean" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
                }
            }),
        },
        CommandDescriptor {
            command_id: "employee.create".into(),
            title: "新建员工".into(),
            description: "创建员工业务档案（支持未绑定登录账号 accountId=null）".into(),
            risk_tier: RiskTier::R1,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["name"],
                "properties": {
                    "employeeId": { "type": "string" },
                    "name": { "type": "string" },
                    "role": { "type": "string" },
                    "teamId": { "type": ["string", "null"] },
                    "accountId": { "type": ["string", "null"] },
                    "phone": { "type": "string" },
                    "email": { "type": "string" },
                    "custom": { "type": "object" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "employee.update".into(),
            title: "更新员工".into(),
            description: "更新员工档案字段并递增修订号".into(),
            risk_tier: RiskTier::R1,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["employeeId"],
                "properties": {
                    "employeeId": { "type": "string" },
                    "name": { "type": "string" },
                    "role": { "type": "string" },
                    "teamId": { "type": ["string", "null"] },
                    "accountId": { "type": ["string", "null"] },
                    "phone": { "type": "string" },
                    "email": { "type": "string" },
                    "status": { "type": "string", "enum": ["active", "inactive"] },
                    "custom": { "type": "object" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "employee.archive".into(),
            title: "归档员工".into(),
            description: "无损归档员工档案（需 CSCAP 人工确认）".into(),
            risk_tier: RiskTier::R2,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["employeeId"],
                "properties": {
                    "employeeId": { "type": "string" },
                    "reason": { "type": "string" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "member.search".into(),
            title: "查询会员".into(),
            description: "按姓名、手机号、等级、归属员工、到期日或未绑定状态检索业务会员".into(),
            risk_tier: RiskTier::R0,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "tier": { "type": "string" },
                    "status": { "type": "string" },
                    "ownerEmployeeId": { "type": "string" },
                    "expiringBefore": { "type": "string" },
                    "unboundOnly": { "type": "boolean" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
                }
            }),
        },
        CommandDescriptor {
            command_id: "member.create".into(),
            title: "新建会员".into(),
            description: "创建独立业务会员档案（与 LLM 额度表解耦，支持 accountId=null）".into(),
            risk_tier: RiskTier::R1,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["name"],
                "properties": {
                    "memberId": { "type": "string" },
                    "name": { "type": "string" },
                    "accountId": { "type": ["string", "null"] },
                    "phone": { "type": "string" },
                    "email": { "type": "string" },
                    "tier": { "type": "string" },
                    "status": { "type": "string" },
                    "ownerEmployeeId": { "type": ["string", "null"] },
                    "expiresOn": { "type": ["string", "null"] },
                    "notes": { "type": "string" },
                    "custom": { "type": "object" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "member.update".into(),
            title: "更新会员".into(),
            description: "更新单个会员资料（触发防切片限流时自动升级为 R2 审批）".into(),
            risk_tier: RiskTier::R1,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["memberId"],
                "properties": {
                    "memberId": { "type": "string" },
                    "name": { "type": "string" },
                    "accountId": { "type": ["string", "null"] },
                    "phone": { "type": "string" },
                    "email": { "type": "string" },
                    "tier": { "type": "string" },
                    "status": { "type": "string" },
                    "ownerEmployeeId": { "type": ["string", "null"] },
                    "expiresOn": { "type": ["string", "null"] },
                    "notes": { "type": "string" },
                    "custom": { "type": "object" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "member.batch_assign".into(),
            title: "批量分配会员归属".into(),
            description: "批量修改多名会员的归属顾问或等级（需 CSCAP 人工确认）".into(),
            risk_tier: RiskTier::R2,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["memberIds"],
                "properties": {
                    "memberIds": { "type": "array", "items": { "type": "string" }, "minItems": 1 },
                    "ownerEmployeeId": { "type": ["string", "null"] },
                    "tier": { "type": "string" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "member.archive".into(),
            title: "归档会员".into(),
            description: "无损归档会员档案（需 CSCAP 人工确认）".into(),
            risk_tier: RiskTier::R2,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["memberId"],
                "properties": {
                    "memberId": { "type": "string" },
                    "reason": { "type": "string" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "member.import_csv".into(),
            title: "CSV 批量导入会员".into(),
            description: "预览列映射、去重与异常行（R0），提交落库需 CSCAP 人工确认（R2）".into(),
            risk_tier: RiskTier::R2,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["csv"],
                "properties": {
                    "csv": { "type": "string" },
                    "mapping": { "type": "object" },
                    "duplicatePolicy": { "type": "string", "enum": ["skip", "update"] }
                }
            }),
        },
        CommandDescriptor {
            command_id: "service.list".into(),
            title: "服务列表".into(),
            description: "查询当前业务服务项目列表".into(),
            risk_tier: RiskTier::R0,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "status": { "type": "string" },
                    "moduleKey": { "type": "string" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "service.create".into(),
            title: "新建服务".into(),
            description: "新增可预约业务服务项目".into(),
            risk_tier: RiskTier::R1,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["name"],
                "properties": {
                    "serviceId": { "type": "string" },
                    "name": { "type": "string" },
                    "nameEn": { "type": "string" },
                    "moduleKey": { "type": "string" },
                    "description": { "type": "string" },
                    "unitMinutes": { "type": "integer", "minimum": 5 },
                    "defaultCapacity": { "type": "integer", "minimum": 1 },
                    "priceCents": { "type": "integer", "minimum": 0 }
                }
            }),
        },
        CommandDescriptor {
            command_id: "appointment.list".into(),
            title: "预约列表".into(),
            description: "按教练、会员、服务、状态或时间区间查询预约".into(),
            risk_tier: RiskTier::R0,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "coachEmployeeId": { "type": "string" },
                    "memberId": { "type": "string" },
                    "serviceId": { "type": "string" },
                    "status": { "type": "string" },
                    "from": { "type": "integer" },
                    "to": { "type": "integer" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "appointment.book".into(),
            title: "预约服务".into(),
            description: "原子校验教练时间区间 [startAt, endAt) 重叠与服务席位容量后创建预约".into(),
            risk_tier: RiskTier::R1,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["serviceId", "memberId", "coachEmployeeId", "startAt"],
                "properties": {
                    "serviceId": { "type": "string" },
                    "memberId": { "type": "string" },
                    "coachEmployeeId": { "type": "string" },
                    "startAt": { "type": "integer" },
                    "endAt": { "type": "integer" },
                    "seats": { "type": "integer", "minimum": 1 },
                    "notes": { "type": "string" },
                    "requireApproval": { "type": "boolean" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "appointment.cancel".into(),
            title: "取消预约".into(),
            description: "取消已排期预约并释放席位（需 CSCAP 人工确认）".into(),
            risk_tier: RiskTier::R2,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["appointmentId"],
                "properties": {
                    "appointmentId": { "type": "string" },
                    "reason": { "type": "string" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "task.list".into(),
            title: "任务列表".into(),
            description: "按状态、执行员工、关联会员或优先级查询待办任务".into(),
            risk_tier: RiskTier::R0,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "status": { "type": "string" },
                    "assigneeEmployeeId": { "type": "string" },
                    "memberId": { "type": "string" },
                    "priority": { "type": "string" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "task.create".into(),
            title: "新建任务".into(),
            description: "创建业务跟进任务并可指派给员工或关联会员".into(),
            risk_tier: RiskTier::R1,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["title"],
                "properties": {
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "priority": { "type": "string", "enum": ["low", "normal", "high", "urgent"] },
                    "assigneeEmployeeId": { "type": ["string", "null"] },
                    "memberId": { "type": ["string", "null"] },
                    "dueAt": { "type": ["integer", "null"] }
                }
            }),
        },
        CommandDescriptor {
            command_id: "task.complete".into(),
            title: "完成任务".into(),
            description: "将任务标记为已完成".into(),
            risk_tier: RiskTier::R1,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "required": ["taskId"],
                "properties": {
                    "taskId": { "type": "string" }
                }
            }),
        },
        CommandDescriptor {
            command_id: "audit.list".into(),
            title: "审计日志".into(),
            description: "查询脱敏后的业务操作审计记录（永不泄露令牌、随机数或密钥）".into(),
            risk_tier: RiskTier::R0,
            idempotent: true,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "commandId": { "type": "string" },
                    "actorUserId": { "type": "string" },
                    "targetKind": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
                }
            }),
        },
    ]
}

fn find_descriptor(command_id: &str) -> BusinessResult<CommandDescriptor> {
    catalog_descriptors()
        .into_iter()
        .find(|d| d.command_id == command_id)
        .ok_or_else(|| {
            BusinessError::not_found(
                "unknown_business_command",
                format!("未注册的业务命令: {command_id}"),
            )
        })
}

pub(crate) fn authorize_command_actor(actor: &VerifiedActor, command_id: &str) -> BusinessResult<()> {
    if !actor.has_any_business_access() {
        return Err(BusinessError::forbidden(
            "forbidden_business_role",
            "当前账号未授予业务工作区访问权限",
        ));
    }
    let admin_only = matches!(
        command_id,
        "template.install"
            | "employee.create"
            | "employee.update"
            | "employee.archive"
            | "member.batch_assign"
            | "member.archive"
            | "member.import_csv"
            | "service.create"
            | "audit.list"
    );
    if admin_only && !actor.is_admin_or_manager() {
        return Err(BusinessError::forbidden(
            "forbidden_business_role",
            "该命令需要管理员或主管角色权限",
        ));
    }
    Ok(())
}

fn authorize_agent_tier(
    actor: &VerifiedActor,
    effective_tier: RiskTier,
    escalated_by_salami: bool,
) -> BusinessResult<()> {
    let PrincipalKind::AgentDelegated { max_risk_tier, .. } = &actor.principal else {
        return Ok(());
    };
    let allowed = match (max_risk_tier.as_str(), effective_tier) {
        (_, RiskTier::R0) => true,
        ("R1" | "R2_PROPOSE", RiskTier::R1) => true,
        ("R2_PROPOSE", RiskTier::R2 | RiskTier::R3) => true,
        // Anti-salami escalation safely downgrades an R1 write into a human-confirmed proposal.
        ("R1", RiskTier::R2) if escalated_by_salami => true,
        _ => false,
    };
    if !allowed {
        return Err(BusinessError::forbidden(
            "agent_token_risk_tier_exceeded",
            format!(
                "当前委托令牌权限上限为 {max_risk_tier}，无法执行或发起 {} 操作",
                effective_tier.as_str()
            ),
        ));
    }
    Ok(())
}

// --- Input Extraction Helpers ---

fn as_obj(input: &Value) -> &Map<String, Value> {
    static EMPTY: std::sync::LazyLock<Map<String, Value>> = std::sync::LazyLock::new(Map::new);
    input.as_object().unwrap_or(&EMPTY)
}

fn req_str(input: &Value, key: &str) -> BusinessResult<String> {
    let val = as_obj(input)
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            BusinessError::bad_request("invalid_input", format!("缺少必填字段 {key}"))
        })?;
    Ok(val.to_owned())
}

fn opt_str(input: &Value, key: &str) -> Option<String> {
    as_obj(input)
        .get(key)
        .and_then(Value::as_str)
        .map(|s| s.trim().to_owned())
}

fn opt_nullable_str(input: &Value, key: &str) -> Option<Option<String>> {
    match as_obj(input).get(key) {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                Some(None)
            } else {
                Some(Some(t.to_owned()))
            }
        }
        Some(_) => None,
    }
}

fn opt_i64(input: &Value, key: &str) -> Option<i64> {
    as_obj(input).get(key).and_then(Value::as_i64)
}

fn opt_bool(input: &Value, key: &str) -> Option<bool> {
    as_obj(input).get(key).and_then(Value::as_bool)
}

fn validate_iso_date(date: &str) -> bool {
    let bytes = date.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[8..10].iter().all(u8::is_ascii_digit)
}

fn validate_safe_id(id: &str, field: &str) -> BusinessResult<()> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
    {
        return Err(BusinessError::bad_request(
            "invalid_identifier",
            format!("{field} 仅支持字母、数字及 _ - . :"),
        ));
    }
    Ok(())
}

// --- Core Read/Query Implementations (shared by Gateway & REST helpers) ---

fn query_describe(conn: &Connection, instance_id: &str) -> BusinessResult<BusinessDescribeResult> {
    let (def_rev, def_json): (i64, String) = conn
        .query_row(
            "SELECT current_revision, definition_json FROM business_definitions WHERE definition_id=?1",
            [DEFAULT_DEFINITION_ID],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .unwrap_or((0, "{}".into()));

    let mut install_stmt = conn.prepare_cached(
        "SELECT install_id, template_id, template_version, definition_revision, installed_by, installed_at
         FROM business_template_installs
         ORDER BY installed_at DESC",
    )?;
    let installs: Vec<TemplateInstallRecord> = install_stmt
        .query_map([], |r| {
            Ok(TemplateInstallRecord {
                install_id: r.get(0)?,
                template_id: r.get(1)?,
                template_version: r.get(2)?,
                definition_revision: r.get(3)?,
                installed_by: r.get(4)?,
                installed_at: r.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    let counts = BusinessCounts {
        teams: conn.query_row(
            "SELECT count(*) FROM business_teams WHERE status='active'",
            [],
            |r| r.get(0),
        )?,
        employees: conn.query_row(
            "SELECT count(*) FROM business_employees WHERE status<>'archived'",
            [],
            |r| r.get(0),
        )?,
        members: conn.query_row(
            "SELECT count(*) FROM business_members WHERE status<>'archived'",
            [],
            |r| r.get(0),
        )?,
        services: conn.query_row(
            "SELECT count(*) FROM business_services WHERE status='active'",
            [],
            |r| r.get(0),
        )?,
        appointments: conn.query_row(
            "SELECT count(*) FROM business_appointments WHERE status='scheduled'",
            [],
            |r| r.get(0),
        )?,
        tasks: conn.query_row(
            "SELECT count(*) FROM business_tasks WHERE status IN ('open','in_progress')",
            [],
            |r| r.get(0),
        )?,
    };

    Ok(BusinessDescribeResult {
        instance_id: instance_id.to_owned(),
        definition_revision: def_rev,
        definition: json_field_or_empty_obj(&def_json),
        installs,
        counts,
        catalog_count: catalog_descriptors().len(),
    })
}

fn load_employee(conn: &Connection, employee_id: &str) -> BusinessResult<Option<EmployeeRecord>> {
    conn.prepare_cached(
        "SELECT employee_id, account_id, name, role, team_id, phone, email, status,
                custom_json, revision, created_at, updated_at
         FROM business_employees WHERE employee_id=?1",
    )?
    .query_row([employee_id], map_employee_row)
    .optional()
    .map_err(Into::into)
}

fn map_employee_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<EmployeeRecord> {
    let custom_raw: String = r.get(8)?;
    Ok(EmployeeRecord {
        employee_id: r.get(0)?,
        account_id: r.get(1)?,
        name: r.get(2)?,
        role: r.get(3)?,
        team_id: r.get(4)?,
        phone: r.get(5)?,
        email: r.get(6)?,
        status: r.get(7)?,
        custom: json_field_or_empty_obj(&custom_raw),
        revision: r.get(9)?,
        created_at: r.get(10)?,
        updated_at: r.get(11)?,
    })
}

fn query_employees(conn: &Connection, input: &Value) -> BusinessResult<Vec<EmployeeRecord>> {
    let query = opt_str(input, "query").unwrap_or_default().to_lowercase();
    let role = opt_str(input, "role").filter(|s| !s.is_empty());
    let team_id = opt_str(input, "teamId").filter(|s| !s.is_empty());
    let status = opt_str(input, "status").filter(|s| !s.is_empty());
    let unbound_only = opt_bool(input, "unboundOnly").unwrap_or(false);
    let limit = opt_i64(input, "limit").unwrap_or(100).clamp(1, 200) as usize;

    let mut stmt = conn.prepare_cached(
        "SELECT employee_id, account_id, name, role, team_id, phone, email, status,
                custom_json, revision, created_at, updated_at
         FROM business_employees
         ORDER BY created_at DESC, employee_id ASC",
    )?;
    let all: Vec<EmployeeRecord> = stmt
        .query_map([], map_employee_row)?
        .collect::<rusqlite::Result<_>>()?;

    let filtered = all
        .into_iter()
        .filter(|e| {
            if let Some(st) = &status {
                if &e.status != st {
                    return false;
                }
            } else if e.status == "archived" {
                return false;
            }
            if let Some(r) = &role
                && &e.role != r
            {
                return false;
            }
            if let Some(t) = &team_id
                && e.team_id.as_ref() != Some(t)
            {
                return false;
            }
            if unbound_only && e.account_id.is_some() {
                return false;
            }
            if !query.is_empty() {
                let hay = format!(
                    "{} {} {} {}",
                    e.employee_id, e.name, e.phone, e.email
                )
                .to_lowercase();
                if !hay.contains(&query) {
                    return false;
                }
            }
            true
        })
        .take(limit)
        .collect();
    Ok(filtered)
}

fn load_member(conn: &Connection, member_id: &str) -> BusinessResult<Option<MemberRecord>> {
    conn.prepare_cached(
        "SELECT member_id, account_id, name, phone, email, tier, status,
                owner_employee_id, expires_on, notes, custom_json, revision, created_at, updated_at
         FROM business_members WHERE member_id=?1",
    )?
    .query_row([member_id], map_member_row)
    .optional()
    .map_err(Into::into)
}

fn map_member_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<MemberRecord> {
    let custom_raw: String = r.get(10)?;
    Ok(MemberRecord {
        member_id: r.get(0)?,
        account_id: r.get(1)?,
        name: r.get(2)?,
        phone: r.get(3)?,
        email: r.get(4)?,
        tier: r.get(5)?,
        status: r.get(6)?,
        owner_employee_id: r.get(7)?,
        expires_on: r.get(8)?,
        notes: r.get(9)?,
        custom: json_field_or_empty_obj(&custom_raw),
        revision: r.get(11)?,
        created_at: r.get(12)?,
        updated_at: r.get(13)?,
    })
}

fn query_members(conn: &Connection, input: &Value) -> BusinessResult<Vec<MemberRecord>> {
    let query = opt_str(input, "query").unwrap_or_default().to_lowercase();
    let tier = opt_str(input, "tier").filter(|s| !s.is_empty());
    let status = opt_str(input, "status").filter(|s| !s.is_empty());
    let owner_id = opt_str(input, "ownerEmployeeId").filter(|s| !s.is_empty());
    let expiring_before = opt_str(input, "expiringBefore").filter(|s| !s.is_empty());
    let unbound_only = opt_bool(input, "unboundOnly").unwrap_or(false);
    let limit = opt_i64(input, "limit").unwrap_or(100).clamp(1, 200) as usize;

    let mut stmt = conn.prepare_cached(
        "SELECT member_id, account_id, name, phone, email, tier, status,
                owner_employee_id, expires_on, notes, custom_json, revision, created_at, updated_at
         FROM business_members
         ORDER BY created_at DESC, member_id ASC",
    )?;
    let all: Vec<MemberRecord> = stmt
        .query_map([], map_member_row)?
        .collect::<rusqlite::Result<_>>()?;

    let filtered = all
        .into_iter()
        .filter(|m| {
            if let Some(st) = &status {
                if &m.status != st {
                    return false;
                }
            } else if m.status == "archived" {
                return false;
            }
            if let Some(t) = &tier
                && &m.tier != t
            {
                return false;
            }
            if let Some(owner) = &owner_id
                && m.owner_employee_id.as_ref() != Some(owner)
            {
                return false;
            }
            if let Some(cutoff) = &expiring_before {
                match &m.expires_on {
                    Some(exp) if exp.as_str() <= cutoff.as_str() => {}
                    _ => return false,
                }
            }
            if unbound_only && m.account_id.is_some() {
                return false;
            }
            if !query.is_empty() {
                let hay = format!(
                    "{} {} {} {} {}",
                    m.member_id, m.name, m.phone, m.email, m.notes
                )
                .to_lowercase();
                if !hay.contains(&query) {
                    return false;
                }
            }
            true
        })
        .take(limit)
        .collect();
    Ok(filtered)
}

fn load_service(conn: &Connection, service_id: &str) -> BusinessResult<Option<ServiceRecord>> {
    conn.prepare_cached(
        "SELECT service_id, name, name_en, module_key, description, unit_minutes,
                default_capacity, price_cents, status, universal_id, origin,
                custom_json, revision, created_at, updated_at
         FROM business_services WHERE service_id=?1",
    )?
    .query_row([service_id], map_service_row)
    .optional()
    .map_err(Into::into)
}

fn map_service_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ServiceRecord> {
    let custom_raw: String = r.get(11)?;
    Ok(ServiceRecord {
        service_id: r.get(0)?,
        name: r.get(1)?,
        name_en: r.get(2)?,
        module_key: r.get(3)?,
        description: r.get(4)?,
        unit_minutes: r.get(5)?,
        default_capacity: r.get(6)?,
        price_cents: r.get(7)?,
        status: r.get(8)?,
        universal_id: r.get(9)?,
        origin: r.get(10)?,
        custom: json_field_or_empty_obj(&custom_raw),
        revision: r.get(12)?,
        created_at: r.get(13)?,
        updated_at: r.get(14)?,
    })
}

fn query_services(conn: &Connection, input: &Value) -> BusinessResult<Vec<ServiceRecord>> {
    let status = opt_str(input, "status").filter(|s| !s.is_empty());
    let module_key = opt_str(input, "moduleKey").filter(|s| !s.is_empty());
    let mut stmt = conn.prepare_cached(
        "SELECT service_id, name, name_en, module_key, description, unit_minutes,
                default_capacity, price_cents, status, universal_id, origin,
                custom_json, revision, created_at, updated_at
         FROM business_services
         ORDER BY created_at ASC, service_id ASC",
    )?;
    let all: Vec<ServiceRecord> = stmt
        .query_map([], map_service_row)?
        .collect::<rusqlite::Result<_>>()?;
    Ok(all
        .into_iter()
        .filter(|s| {
            if let Some(st) = &status {
                if &s.status != st {
                    return false;
                }
            } else if s.status == "archived" {
                return false;
            }
            if let Some(mk) = &module_key
                && &s.module_key != mk
            {
                return false;
            }
            true
        })
        .collect())
}

fn load_appointment(
    conn: &Connection,
    appointment_id: &str,
) -> BusinessResult<Option<AppointmentRecord>> {
    conn.prepare_cached(
        "SELECT appointment_id, service_id, member_id, coach_employee_id,
                start_at, end_at, capacity, seats_booked, status, notes,
                cancel_reason, revision, created_by, created_at, updated_at
         FROM business_appointments WHERE appointment_id=?1",
    )?
    .query_row([appointment_id], map_appointment_row)
    .optional()
    .map_err(Into::into)
}

fn map_appointment_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<AppointmentRecord> {
    Ok(AppointmentRecord {
        appointment_id: r.get(0)?,
        service_id: r.get(1)?,
        member_id: r.get(2)?,
        coach_employee_id: r.get(3)?,
        start_at: r.get(4)?,
        end_at: r.get(5)?,
        capacity: r.get(6)?,
        seats_booked: r.get(7)?,
        status: r.get(8)?,
        notes: r.get(9)?,
        cancel_reason: r.get(10)?,
        revision: r.get(11)?,
        created_by: r.get(12)?,
        created_at: r.get(13)?,
        updated_at: r.get(14)?,
    })
}

fn query_appointments(conn: &Connection, input: &Value) -> BusinessResult<Vec<AppointmentRecord>> {
    let coach = opt_str(input, "coachEmployeeId").filter(|s| !s.is_empty());
    let member = opt_str(input, "memberId").filter(|s| !s.is_empty());
    let service = opt_str(input, "serviceId").filter(|s| !s.is_empty());
    let status = opt_str(input, "status").filter(|s| !s.is_empty());
    let from = opt_i64(input, "from");
    let to = opt_i64(input, "to");

    let mut stmt = conn.prepare_cached(
        "SELECT appointment_id, service_id, member_id, coach_employee_id,
                start_at, end_at, capacity, seats_booked, status, notes,
                cancel_reason, revision, created_by, created_at, updated_at
         FROM business_appointments
         ORDER BY start_at ASC, appointment_id ASC",
    )?;
    let all: Vec<AppointmentRecord> = stmt
        .query_map([], map_appointment_row)?
        .collect::<rusqlite::Result<_>>()?;

    Ok(all
        .into_iter()
        .filter(|a| {
            if let Some(c) = &coach
                && &a.coach_employee_id != c
            {
                return false;
            }
            if let Some(m) = &member
                && &a.member_id != m
            {
                return false;
            }
            if let Some(s) = &service
                && &a.service_id != s
            {
                return false;
            }
            if let Some(st) = &status
                && &a.status != st
            {
                return false;
            }
            if let Some(f) = from
                && a.end_at <= f
            {
                return false;
            }
            if let Some(t) = to
                && a.start_at >= t
            {
                return false;
            }
            true
        })
        .collect())
}

fn load_task(conn: &Connection, task_id: &str) -> BusinessResult<Option<TaskRecord>> {
    conn.prepare_cached(
        "SELECT task_id, title, description, status, priority, assignee_employee_id,
                member_id, due_at, completed_at, completed_by, revision,
                created_by, created_at, updated_at
         FROM business_tasks WHERE task_id=?1",
    )?
    .query_row([task_id], map_task_row)
    .optional()
    .map_err(Into::into)
}

fn map_task_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<TaskRecord> {
    Ok(TaskRecord {
        task_id: r.get(0)?,
        title: r.get(1)?,
        description: r.get(2)?,
        status: r.get(3)?,
        priority: r.get(4)?,
        assignee_employee_id: r.get(5)?,
        member_id: r.get(6)?,
        due_at: r.get(7)?,
        completed_at: r.get(8)?,
        completed_by: r.get(9)?,
        revision: r.get(10)?,
        created_by: r.get(11)?,
        created_at: r.get(12)?,
        updated_at: r.get(13)?,
    })
}

fn query_tasks(conn: &Connection, input: &Value) -> BusinessResult<Vec<TaskRecord>> {
    let status = opt_str(input, "status").filter(|s| !s.is_empty());
    let assignee = opt_str(input, "assigneeEmployeeId").filter(|s| !s.is_empty());
    let member = opt_str(input, "memberId").filter(|s| !s.is_empty());
    let priority = opt_str(input, "priority").filter(|s| !s.is_empty());

    let mut stmt = conn.prepare_cached(
        "SELECT task_id, title, description, status, priority, assignee_employee_id,
                member_id, due_at, completed_at, completed_by, revision,
                created_by, created_at, updated_at
         FROM business_tasks
         ORDER BY created_at DESC, task_id ASC",
    )?;
    let all: Vec<TaskRecord> = stmt
        .query_map([], map_task_row)?
        .collect::<rusqlite::Result<_>>()?;

    Ok(all
        .into_iter()
        .filter(|t| {
            if let Some(st) = &status
                && &t.status != st
            {
                return false;
            }
            if let Some(a) = &assignee
                && t.assignee_employee_id.as_ref() != Some(a)
            {
                return false;
            }
            if let Some(m) = &member
                && t.member_id.as_ref() != Some(m)
            {
                return false;
            }
            if let Some(p) = &priority
                && &t.priority != p
            {
                return false;
            }
            true
        })
        .collect())
}

fn query_audit_logs(conn: &Connection, input: &Value) -> BusinessResult<Vec<AuditLogRecord>> {
    let command_id = opt_str(input, "commandId").filter(|s| !s.is_empty());
    let actor_user_id = opt_str(input, "actorUserId").filter(|s| !s.is_empty());
    let target_kind = opt_str(input, "targetKind").filter(|s| !s.is_empty());
    let limit = opt_i64(input, "limit").unwrap_or(100).clamp(1, 200) as usize;

    let mut stmt = conn.prepare_cached(
        "SELECT audit_id, command_id, risk_tier, actor_user_id, principal_kind,
                source, approval_id, receipt_id, target_kind, target_id,
                summary, diff_json, status, created_at
         FROM business_audit_log
         ORDER BY created_at DESC, audit_id DESC
         LIMIT 500",
    )?;
    let all: Vec<AuditLogRecord> = stmt
        .query_map([], |r| {
            let summary_raw: String = r.get(10)?;
            let diff_raw: String = r.get(11)?;
            Ok(AuditLogRecord {
                audit_id: r.get(0)?,
                command_id: r.get(1)?,
                risk_tier: r.get(2)?,
                actor_user_id: r.get(3)?,
                principal_kind: r.get(4)?,
                source: r.get(5)?,
                approval_id: r.get(6)?,
                receipt_id: r.get(7)?,
                target_kind: r.get(8)?,
                target_id: r.get(9)?,
                summary: sanitize_audit_text(&summary_raw),
                diff: sanitize_audit_value(&json_field_or_empty_obj(&diff_raw)),
                status: r.get(12)?,
                created_at: r.get(13)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    Ok(all
        .into_iter()
        .filter(|a| {
            if let Some(cmd) = &command_id
                && &a.command_id != cmd
            {
                return false;
            }
            if let Some(act) = &actor_user_id
                && &a.actor_user_id != act
            {
                return false;
            }
            if let Some(tk) = &target_kind
                && &a.target_kind != tk
            {
                return false;
            }
            true
        })
        .take(limit)
        .collect())
}

// --- Appointment Invariant Validator ---

struct ValidatedBooking {
    service: ServiceRecord,
    member: MemberRecord,
    coach: EmployeeRecord,
    start_at: i64,
    end_at: i64,
    seats: i64,
    notes: String,
    existing_slot_seats: i64,
}

fn validate_appointment_booking(conn: &Connection, input: &Value) -> BusinessResult<ValidatedBooking> {
    let service_id = req_str(input, "serviceId")?;
    let member_id = req_str(input, "memberId")?;
    let coach_employee_id = req_str(input, "coachEmployeeId")?;
    let start_at = opt_i64(input, "startAt").ok_or_else(|| {
        BusinessError::bad_request("invalid_input", "缺少必填时间戳字段 startAt")
    })?;
    let seats = opt_i64(input, "seats").unwrap_or(1);
    if seats < 1 {
        return Err(BusinessError::bad_request(
            "invalid_seats",
            "预约席位数 seats 必须 >= 1",
        ));
    }

    let service = load_service(conn, &service_id)?
        .ok_or_else(|| BusinessError::not_found("service_not_found", "未找到对应的服务项目"))?;
    if service.status != "active" {
        return Err(BusinessError::conflict(
            "service_inactive",
            "该服务项目已归档，无法预约",
        ));
    }

    let member = load_member(conn, &member_id)?
        .ok_or_else(|| BusinessError::not_found("member_not_found", "未找到对应的会员档案"))?;
    if member.status == "archived" {
        return Err(BusinessError::conflict(
            "member_archived",
            "该会员已归档，无法创建预约",
        ));
    }

    let coach = load_employee(conn, &coach_employee_id)?
        .ok_or_else(|| BusinessError::not_found("employee_not_found", "未找到对应的教练或员工"))?;
    if coach.status != "active" {
        return Err(BusinessError::conflict(
            "coach_inactive",
            "该教练或员工当前非在职活跃状态，无法排课",
        ));
    }

    let end_at = opt_i64(input, "endAt").unwrap_or(start_at + service.unit_minutes * 60_000);
    if end_at <= start_at {
        return Err(BusinessError::bad_request(
            "invalid_time_range",
            "预约结束时间 endAt 必须晚于开始时间 startAt",
        ));
    }

    if seats > service.default_capacity {
        return Err(BusinessError::conflict(
            "service_capacity_exceeded",
            format!(
                "预约席位 {seats} 超过服务 {} 的容量上限 {}",
                service.name, service.default_capacity
            ),
        )
        .with_details(json!({
            "requestedSeats": seats,
            "capacity": service.default_capacity,
            "usedSeats": 0,
        })));
    }

    // 1. Atomic check for coach interval overlap [start_at, end_at) and group-slot capacity!
    let mut stmt = conn.prepare_cached(
        "SELECT appointment_id, service_id, start_at, end_at, seats_booked
         FROM business_appointments
         WHERE coach_employee_id=?1
           AND status='scheduled'
           AND start_at < ?2
           AND end_at > ?3",
    )?;
    let overlapping: Vec<(String, String, i64, i64, i64)> = stmt
        .query_map(params![coach_employee_id, end_at, start_at], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<rusqlite::Result<_>>()?;

    let mut existing_slot_seats: i64 = 0;
    for (appt_id, svc_id, s_at, e_at, booked) in overlapping {
        if svc_id != service_id || s_at != start_at || e_at != end_at {
            return Err(BusinessError::conflict(
                "coach_time_overlap",
                format!(
                    "教练 {} 在该时间区间已有冲突预约 ({appt_id})",
                    coach.name
                ),
            )
            .with_details(json!({
                "conflictingAppointmentId": appt_id,
                "coachEmployeeId": coach_employee_id,
                "existingStartAt": s_at,
                "existingEndAt": e_at,
            })));
        }
        existing_slot_seats += booked;
    }

    if existing_slot_seats + seats > service.default_capacity {
        return Err(BusinessError::conflict(
            "service_capacity_exceeded",
            format!(
                "该时段席位已满（已占 {existing_slot_seats}/{}，请求 {seats}）",
                service.default_capacity
            ),
        )
        .with_details(json!({
            "usedSeats": existing_slot_seats,
            "requestedSeats": seats,
            "capacity": service.default_capacity,
        })));
    }

    // 2. Atomic check for member interval overlap [start_at, end_at)!
    let member_conflict: Option<String> = conn
        .prepare_cached(
            "SELECT appointment_id FROM business_appointments
             WHERE member_id=?1
               AND status='scheduled'
               AND start_at < ?2
               AND end_at > ?3
             LIMIT 1",
        )?
        .query_row(params![member_id, end_at, start_at], |r| r.get(0))
        .optional()?;
    if let Some(conflicting_id) = member_conflict {
        return Err(BusinessError::conflict(
            "member_time_overlap",
            format!("会员 {} 在该时间区间已有其他预约 ({conflicting_id})", member.name),
        )
        .with_details(json!({
            "conflictingAppointmentId": conflicting_id,
            "memberId": member_id,
        })));
    }

    let notes = opt_str(input, "notes").unwrap_or_default();
    Ok(ValidatedBooking {
        service,
        member,
        coach,
        start_at,
        end_at,
        seats,
        notes,
        existing_slot_seats,
    })
}

// --- RFC-4180 CSV Import Parser & Analyzer ---

fn parse_csv(raw: &str) -> BusinessResult<Vec<Vec<String>>> {
    let text = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();

    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    cell.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                cell.push(ch);
            }
        } else {
            match ch {
                '"' if cell.is_empty() => in_quotes = true,
                ',' => {
                    row.push(cell.trim().to_owned());
                    cell.clear();
                }
                '\r' => {
                    if chars.peek() == Some(&'\n') {
                        chars.next();
                    }
                    row.push(cell.trim().to_owned());
                    cell.clear();
                    if row.iter().any(|c| !c.is_empty()) {
                        rows.push(std::mem::take(&mut row));
                    } else {
                        row.clear();
                    }
                }
                '\n' => {
                    row.push(cell.trim().to_owned());
                    cell.clear();
                    if row.iter().any(|c| !c.is_empty()) {
                        rows.push(std::mem::take(&mut row));
                    } else {
                        row.clear();
                    }
                }
                other => cell.push(other),
            }
        }
    }
    if in_quotes {
        return Err(BusinessError::bad_request(
            "invalid_csv",
            "CSV 存在未闭合的双引号",
        ));
    }
    if !cell.is_empty() || !row.is_empty() {
        row.push(cell.trim().to_owned());
        if row.iter().any(|c| !c.is_empty()) {
            rows.push(row);
        }
    }
    Ok(rows)
}

fn auto_map_csv_header(header: &str) -> Option<&'static str> {
    let norm = header
        .trim()
        .to_ascii_lowercase()
        .replace([' ', '-', '_'], "");
    match norm.as_str() {
        "memberid" | "id" | "会员号" | "会员编号" => Some("memberId"),
        "name" | "fullname" | "membername" | "姓名" | "会员姓名" | "名字" => Some("name"),
        "phone" | "mobile" | "tel" | "电话" | "手机号" | "联系电话" => Some("phone"),
        "email" | "mail" | "邮箱" | "电子邮箱" => Some("email"),
        "tier" | "level" | "等级" | "会员等级" | "级别" => Some("tier"),
        "status" | "状态" => Some("status"),
        "owneremployeeid" | "owner" | "advisor" | "consultant" | "顾问" | "负责人" | "归属员工" => {
            Some("ownerEmployeeId")
        }
        "expireson" | "expiredate" | "expiry" | "到期日" | "有效期" | "到期时间" => {
            Some("expiresOn")
        }
        "notes" | "note" | "remark" | "备注" => Some("notes"),
        _ => None,
    }
}

struct CsvImportAnalysis {
    mapping: Map<String, Value>,
    duplicate_policy: String,
    total_rows: usize,
    rows_to_create: Vec<Value>,
    rows_to_update: Vec<Value>,
    duplicate_rows: Vec<Value>,
    error_rows: Vec<Value>,
    warnings: Vec<String>,
    touched_existing_member_ids: Vec<String>,
}

fn analyze_member_csv(conn: &Connection, input: &Value) -> BusinessResult<CsvImportAnalysis> {
    let csv_text = req_str(input, "csv")?;
    let duplicate_policy = opt_str(input, "duplicatePolicy").unwrap_or_else(|| "skip".into());
    if !matches!(duplicate_policy.as_str(), "skip" | "update") {
        return Err(BusinessError::bad_request(
            "invalid_duplicate_policy",
            "duplicatePolicy 仅支持 skip 或 update",
        ));
    }
    let rows = parse_csv(&csv_text)?;
    if rows.len() < 2 {
        return Err(BusinessError::bad_request(
            "invalid_csv",
            "CSV 至少需要包含表头和一行数据",
        ));
    }
    let headers = &rows[0];
    let explicit_mapping = as_obj(input).get("mapping").and_then(Value::as_object);

    let mut col_map: Vec<Option<String>> = Vec::with_capacity(headers.len());
    let mut mapping_out = Map::new();
    for h in headers {
        let mapped = explicit_mapping
            .and_then(|m| m.get(h))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| auto_map_csv_header(h).map(str::to_owned));
        if let Some(target) = &mapped {
            mapping_out.insert(h.clone(), Value::String(target.clone()));
        }
        col_map.push(mapped);
    }

    // Load existing members & active employees for deterministic dedupe & FK validation.
    let mut db_by_id: HashMap<String, String> = HashMap::new();
    let mut db_by_phone: HashMap<String, String> = HashMap::new();
    let mut db_by_email: HashMap<String, String> = HashMap::new();
    {
        let mut stmt =
            conn.prepare_cached("SELECT member_id, phone, email FROM business_members")?;
        let iter = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        for item in iter {
            let (mid, phone, email) = item?;
            db_by_id.insert(mid.clone(), mid.clone());
            if !phone.is_empty() {
                db_by_phone.insert(phone, mid.clone());
            }
            if !email.is_empty() {
                db_by_email.insert(email.to_lowercase(), mid);
            }
        }
    }

    let mut valid_employees: HashSet<String> = HashSet::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT employee_id FROM business_employees WHERE status<>'archived'",
        )?;
        let iter = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for item in iter {
            valid_employees.insert(item?);
        }
    }

    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut seen_phones: HashSet<String> = HashSet::new();
    let mut seen_emails: HashSet<String> = HashSet::new();

    let mut rows_to_create = Vec::new();
    let mut rows_to_update = Vec::new();
    let mut duplicate_rows = Vec::new();
    let mut error_rows = Vec::new();
    let mut touched_existing_member_ids = Vec::new();

    for (idx, cols) in rows.iter().skip(1).enumerate() {
        let row_num = idx + 2;
        let mut fields: HashMap<String, String> = HashMap::new();
        for (c_idx, value) in cols.iter().enumerate() {
            if let Some(Some(field)) = col_map.get(c_idx)
                && !value.is_empty()
            {
                fields.insert(field.clone(), value.clone());
            }
        }

        let name = fields.get("name").cloned().unwrap_or_default();
        if name.is_empty() {
            error_rows.push(json!({
                "rowNumber": row_num,
                "reason": "missing_name",
                "message": "缺少必填姓名字段",
                "raw": cols,
            }));
            continue;
        }
        let member_id = fields.get("memberId").cloned().filter(|s| !s.is_empty());
        if let Some(mid) = &member_id
            && validate_safe_id(mid, "memberId").is_err()
        {
            error_rows.push(json!({
                "rowNumber": row_num,
                "reason": "invalid_member_id",
                "message": format!("会员编号 {mid} 格式非法"),
                "raw": cols,
            }));
            continue;
        }
        let status = fields
            .get("status")
            .cloned()
            .unwrap_or_else(|| "active".into());
        if !matches!(status.as_str(), "active" | "paused" | "expired" | "archived") {
            error_rows.push(json!({
                "rowNumber": row_num,
                "reason": "invalid_status",
                "message": format!("无效状态值: {status}"),
                "raw": cols,
            }));
            continue;
        }
        let expires_on = fields.get("expiresOn").cloned().filter(|s| !s.is_empty());
        if let Some(exp) = &expires_on
            && !validate_iso_date(exp)
        {
            error_rows.push(json!({
                "rowNumber": row_num,
                "reason": "invalid_expires_on",
                "message": format!("到期日 {exp} 需为 YYYY-MM-DD 格式"),
                "raw": cols,
            }));
            continue;
        }
        let owner_employee_id = fields
            .get("ownerEmployeeId")
            .cloned()
            .filter(|s| !s.is_empty());
        if let Some(owner) = &owner_employee_id
            && !valid_employees.contains(owner)
        {
            error_rows.push(json!({
                "rowNumber": row_num,
                "reason": "unknown_owner_employee",
                "message": format!("归属员工 {owner} 不存在或已归档"),
                "raw": cols,
            }));
            continue;
        }

        let phone = fields.get("phone").cloned().unwrap_or_default();
        let email = fields.get("email").cloned().unwrap_or_default();
        let email_norm = email.to_lowercase();
        let tier = fields
            .get("tier")
            .cloned()
            .unwrap_or_else(|| "standard".into());
        let notes = fields.get("notes").cloned().unwrap_or_default();

        // Check in-file duplicate first.
        let in_file_dup = member_id.as_ref().is_some_and(|id| seen_ids.contains(id))
            || (!phone.is_empty() && seen_phones.contains(&phone))
            || (!email_norm.is_empty() && seen_emails.contains(&email_norm));
        if in_file_dup {
            duplicate_rows.push(json!({
                "rowNumber": row_num,
                "kind": "in_file_duplicate",
                "name": name,
                "memberId": member_id,
                "phone": phone,
                "email": email,
                "action": "skip",
            }));
            continue;
        }

        if let Some(id) = &member_id {
            seen_ids.insert(id.clone());
        }
        if !phone.is_empty() {
            seen_phones.insert(phone.clone());
        }
        if !email_norm.is_empty() {
            seen_emails.insert(email_norm.clone());
        }

        // Check existing DB collision.
        let existing_match = member_id
            .as_ref()
            .and_then(|id| db_by_id.get(id))
            .or_else(|| {
                if !phone.is_empty() {
                    db_by_phone.get(&phone)
                } else {
                    None
                }
            })
            .or_else(|| {
                if !email_norm.is_empty() {
                    db_by_email.get(&email_norm)
                } else {
                    None
                }
            })
            .cloned();

        if let Some(existing_id) = existing_match {
            let action = if duplicate_policy == "update" {
                touched_existing_member_ids.push(existing_id.clone());
                rows_to_update.push(json!({
                    "rowNumber": row_num,
                    "memberId": existing_id,
                    "name": name,
                    "phone": phone,
                    "email": email,
                    "tier": tier,
                    "status": status,
                    "ownerEmployeeId": owner_employee_id,
                    "expiresOn": expires_on,
                    "notes": notes,
                }));
                "update"
            } else {
                "skip"
            };
            duplicate_rows.push(json!({
                "rowNumber": row_num,
                "kind": "existing_member_duplicate",
                "existingMemberId": existing_id,
                "name": name,
                "phone": phone,
                "email": email,
                "action": action,
            }));
            continue;
        }

        let resolved_id =
            member_id.unwrap_or_else(|| format!("mem_{}", Uuid::new_v4().simple()));
        rows_to_create.push(json!({
            "rowNumber": row_num,
            "memberId": resolved_id,
            "name": name,
            "phone": phone,
            "email": email,
            "tier": tier,
            "status": status,
            "ownerEmployeeId": owner_employee_id,
            "expiresOn": expires_on,
            "notes": notes,
        }));
    }

    let mut warnings = Vec::new();
    if !duplicate_rows.is_empty() {
        warnings.push(format!("检测到 {} 行重复数据", duplicate_rows.len()));
    }
    if !error_rows.is_empty() {
        warnings.push(format!("检测到 {} 行格式或校验异常行（将跳过）", error_rows.len()));
    }

    Ok(CsvImportAnalysis {
        mapping: mapping_out,
        duplicate_policy,
        total_rows: rows.len() - 1,
        rows_to_create,
        rows_to_update,
        duplicate_rows,
        error_rows,
        warnings,
        touched_existing_member_ids,
    })
}

// --- Command Plan Builder (shared between Preview and Execute) ---

struct BuiltCommandPlan {
    base_risk: RiskTier,
    effective_risk: RiskTier,
    escalated_by_salami: bool,
    salami_target_key: Option<String>,
    affected_count: usize,
    before: Value,
    after: Value,
    diff: Value,
    warnings: Vec<String>,
    collisions: Vec<Value>,
    spoken_summary: String,
    canonical_plan: Value,
    base_state_spec: BaseStateSpec,
    preview_data: Option<Value>,
}

fn build_command_plan(
    conn: &Connection,
    actor: &VerifiedActor,
    command_id: &str,
    input: &Value,
    expected_revision: Option<i64>,
    now: i64,
) -> BusinessResult<BuiltCommandPlan> {
    let desc = find_descriptor(command_id)?;
    let default_spec = |targets: Vec<StateTargetRef>| BaseStateSpec {
        targets,
        definition_id: DEFAULT_DEFINITION_ID.into(),
        actor_user_id: actor.user_id.clone(),
    };

    match command_id {
        "business.describe" => {
            let data = serde_json::to_value(query_describe(conn, &actor.instance_id)?)
                .map_err(|_| BusinessError::internal())?;
            Ok(BuiltCommandPlan {
                base_risk: desc.risk_tier,
                effective_risk: RiskTier::R0,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 0,
                before: json!(null),
                after: json!(null),
                diff: json!({}),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: "只读查询当前业务概览。".into(),
                canonical_plan: json!({ "commandId": command_id }),
                base_state_spec: default_spec(vec![]),
                preview_data: Some(data),
            })
        }
        "employee.search" => {
            let list = query_employees(conn, input)?;
            let data = json!({ "employees": list, "total": list.len() });
            Ok(BuiltCommandPlan {
                base_risk: desc.risk_tier,
                effective_risk: RiskTier::R0,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 0,
                before: json!(null),
                after: json!(null),
                diff: json!({}),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!("只读查询员工列表，共 {} 条。", list.len()),
                canonical_plan: json!({ "commandId": command_id, "input": input }),
                base_state_spec: default_spec(vec![]),
                preview_data: Some(data),
            })
        }
        "member.search" => {
            let list = query_members(conn, input)?;
            let data = json!({ "members": list, "total": list.len() });
            Ok(BuiltCommandPlan {
                base_risk: desc.risk_tier,
                effective_risk: RiskTier::R0,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 0,
                before: json!(null),
                after: json!(null),
                diff: json!({}),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!("只读查询会员列表，共 {} 条。", list.len()),
                canonical_plan: json!({ "commandId": command_id, "input": input }),
                base_state_spec: default_spec(vec![]),
                preview_data: Some(data),
            })
        }
        "service.list" => {
            let list = query_services(conn, input)?;
            let data = json!({ "services": list, "total": list.len() });
            Ok(BuiltCommandPlan {
                base_risk: desc.risk_tier,
                effective_risk: RiskTier::R0,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 0,
                before: json!(null),
                after: json!(null),
                diff: json!({}),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!("只读查询服务列表，共 {} 项。", list.len()),
                canonical_plan: json!({ "commandId": command_id, "input": input }),
                base_state_spec: default_spec(vec![]),
                preview_data: Some(data),
            })
        }
        "appointment.list" => {
            let list = query_appointments(conn, input)?;
            let data = json!({ "appointments": list, "total": list.len() });
            Ok(BuiltCommandPlan {
                base_risk: desc.risk_tier,
                effective_risk: RiskTier::R0,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 0,
                before: json!(null),
                after: json!(null),
                diff: json!({}),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!("只读查询预约列表，共 {} 条。", list.len()),
                canonical_plan: json!({ "commandId": command_id, "input": input }),
                base_state_spec: default_spec(vec![]),
                preview_data: Some(data),
            })
        }
        "task.list" => {
            let list = query_tasks(conn, input)?;
            let data = json!({ "tasks": list, "total": list.len() });
            Ok(BuiltCommandPlan {
                base_risk: desc.risk_tier,
                effective_risk: RiskTier::R0,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 0,
                before: json!(null),
                after: json!(null),
                diff: json!({}),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!("只读查询任务列表，共 {} 条。", list.len()),
                canonical_plan: json!({ "commandId": command_id, "input": input }),
                base_state_spec: default_spec(vec![]),
                preview_data: Some(data),
            })
        }
        "audit.list" => {
            let list = query_audit_logs(conn, input)?;
            let data = json!({ "entries": list, "total": list.len() });
            Ok(BuiltCommandPlan {
                base_risk: desc.risk_tier,
                effective_risk: RiskTier::R0,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 0,
                before: json!(null),
                after: json!(null),
                diff: json!({}),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!("只读查询审计日志，共 {} 条。", list.len()),
                canonical_plan: json!({ "commandId": command_id, "input": input }),
                base_state_spec: default_spec(vec![]),
                preview_data: Some(data),
            })
        }
        "template.install" => {
            let raw_tpl = req_str(input, "templateId")?;
            let kind = TemplateKind::parse(&raw_tpl)?;
            let preview = template::preview_install(conn, kind)?;
            let affected = preview.services_to_create.len() + preview.teams_to_create.len() + 1;
            let mut targets = vec![StateTargetRef {
                kind: "template_install".into(),
                id: kind.id().into(),
            }];
            for svc in &preview.manifest.services {
                targets.push(StateTargetRef {
                    kind: "service".into(),
                    id: svc.service_id.clone(),
                });
            }
            let after = json!({
                "templateId": kind.id(),
                "templateVersion": kind.version(),
                "servicesToCreate": preview.services_to_create,
                "teamsToCreate": preview.teams_to_create,
                "nextDefinitionRevision": preview.next_definition_revision,
                "fakeMembersSeeded": 0,
            });
            let before = json!({
                "currentDefinitionRevision": preview.current_definition_revision,
                "existingServiceIds": preview.existing_service_ids,
                "existingTeamIds": preview.existing_team_ids,
            });
            let warnings = if !preview.existing_service_ids.is_empty() {
                vec![format!(
                    "已存在 {} 项同名模板服务，将保持原样跳过覆写",
                    preview.existing_service_ids.len()
                )]
            } else {
                vec![]
            };
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R2,
                effective_risk: RiskTier::R2,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: affected,
                before: before.clone(),
                after: after.clone(),
                diff: json!({ "before": before, "after": after }),
                warnings,
                collisions: vec![],
                spoken_summary: format!(
                    "即将安装 {} 模板，新增 {} 项服务与 {} 个团队，不生成虚假会员数据，请确认。",
                    kind.title(),
                    preview.services_to_create.len(),
                    preview.teams_to_create.len()
                ),
                canonical_plan: json!({
                    "commandId": command_id,
                    "templateId": kind.id(),
                }),
                base_state_spec: default_spec(targets),
                preview_data: None,
            })
        }
        "employee.create" => {
            let name = req_str(input, "name")?;
            let employee_id = match opt_str(input, "employeeId").filter(|s| !s.is_empty()) {
                Some(id) => {
                    validate_safe_id(&id, "employeeId")?;
                    if load_employee(conn, &id)?.is_some() {
                        return Err(BusinessError::conflict(
                            "employee_already_exists",
                            format!("员工编号 {id} 已存在"),
                        ));
                    }
                    id
                }
                None => format!("emp_{}", Uuid::new_v4().simple()),
            };
            let role = opt_str(input, "role")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "staff".into());
            let team_id = opt_nullable_str(input, "teamId").flatten();
            if let Some(tid) = &team_id {
                let exists: bool = conn
                    .prepare_cached("SELECT 1 FROM business_teams WHERE team_id=?1")?
                    .exists([tid])?;
                if !exists {
                    return Err(BusinessError::not_found("team_not_found", "指定团队不存在"));
                }
            }
            let account_id = opt_nullable_str(input, "accountId").flatten();
            let phone = opt_str(input, "phone").unwrap_or_default();
            let email = opt_str(input, "email").unwrap_or_default();
            let custom = as_obj(input)
                .get("custom")
                .cloned()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));

            let target_key = format!("employee:{employee_id}");
            let escalated = cscap::should_escalate_salami(
                conn,
                &actor.user_id,
                &actor.principal,
                &target_key,
                now,
            )?;
            let effective_risk = if escalated { RiskTier::R2 } else { RiskTier::R1 };
            let after = json!({
                "employeeId": employee_id,
                "accountId": account_id,
                "name": name,
                "role": role,
                "teamId": team_id,
                "phone": phone,
                "email": email,
                "status": "active",
                "custom": custom,
            });
            let mut warnings = Vec::new();
            if escalated {
                warnings.push("5 分钟内批量写入触发防切片保护，已自动升级为 R2 人工确认".into());
            }
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R1,
                effective_risk,
                escalated_by_salami: escalated,
                salami_target_key: Some(target_key),
                affected_count: 1,
                before: json!(null),
                after: after.clone(),
                diff: json!({ "create": after }),
                warnings,
                collisions: vec![],
                spoken_summary: format!("新建员工档案「{name}」（角色 {role}）。"),
                canonical_plan: json!({
                    "commandId": command_id,
                    "employeeId": employee_id,
                    "accountId": account_id,
                    "name": name,
                    "role": role,
                    "teamId": team_id,
                    "phone": phone,
                    "email": email,
                    "custom": custom,
                }),
                base_state_spec: default_spec(vec![StateTargetRef {
                    kind: "employee".into(),
                    id: employee_id,
                }]),
                preview_data: None,
            })
        }
        "employee.update" => {
            let employee_id = req_str(input, "employeeId")?;
            let existing = load_employee(conn, &employee_id)?
                .ok_or_else(|| BusinessError::not_found("employee_not_found", "未找到对应员工"))?;
            if existing.status == "archived" {
                return Err(BusinessError::conflict(
                    "employee_archived",
                    "已归档员工不可直接修改",
                ));
            }
            if let Some(exp_rev) = expected_revision
                && existing.revision != exp_rev
            {
                return Err(BusinessError::conflict(
                    "version_conflict",
                    format!(
                        "员工版本冲突：期望修订号 {exp_rev}，当前为 {}",
                        existing.revision
                    ),
                ));
            }

            let name = opt_str(input, "name")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| existing.name.clone());
            let role = opt_str(input, "role")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| existing.role.clone());
            let team_id = match opt_nullable_str(input, "teamId") {
                Some(v) => {
                    if let Some(tid) = &v {
                        let exists: bool = conn
                            .prepare_cached("SELECT 1 FROM business_teams WHERE team_id=?1")?
                            .exists([tid])?;
                        if !exists {
                            return Err(BusinessError::not_found(
                                "team_not_found",
                                "指定团队不存在",
                            ));
                        }
                    }
                    v
                }
                None => existing.team_id.clone(),
            };
            let account_id = match opt_nullable_str(input, "accountId") {
                Some(v) => v,
                None => existing.account_id.clone(),
            };
            let phone = opt_str(input, "phone").unwrap_or_else(|| existing.phone.clone());
            let email = opt_str(input, "email").unwrap_or_else(|| existing.email.clone());
            let status = opt_str(input, "status")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| existing.status.clone());
            if !matches!(status.as_str(), "active" | "inactive") {
                return Err(BusinessError::bad_request(
                    "invalid_status",
                    "员工状态仅支持 active 或 inactive（归档请使用 employee.archive）",
                ));
            }
            let mut custom_obj = existing
                .custom
                .as_object()
                .cloned()
                .unwrap_or_default();
            if let Some(patch_obj) = as_obj(input).get("custom").and_then(Value::as_object) {
                for (k, v) in patch_obj {
                    custom_obj.insert(k.clone(), v.clone());
                }
            }
            let custom = Value::Object(custom_obj);

            let target_key = format!("employee:{employee_id}");
            let escalated = cscap::should_escalate_salami(
                conn,
                &actor.user_id,
                &actor.principal,
                &target_key,
                now,
            )?;
            let effective_risk = if escalated { RiskTier::R2 } else { RiskTier::R1 };
            let before = serde_json::to_value(&existing).unwrap_or_else(|_| json!({}));
            let after = json!({
                "employeeId": employee_id,
                "accountId": account_id,
                "name": name,
                "role": role,
                "teamId": team_id,
                "phone": phone,
                "email": email,
                "status": status,
                "custom": custom,
                "revision": existing.revision + 1,
            });
            let mut warnings = Vec::new();
            if escalated {
                warnings.push("5 分钟内多次写入不同人员资料触发防切片保护，已升级为 R2 人工确认".into());
            }
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R1,
                effective_risk,
                escalated_by_salami: escalated,
                salami_target_key: Some(target_key),
                affected_count: 1,
                before: before.clone(),
                after: after.clone(),
                diff: json!({ "before": before, "after": after }),
                warnings,
                collisions: vec![],
                spoken_summary: format!("更新员工「{name}」档案信息。"),
                canonical_plan: json!({
                    "commandId": command_id,
                    "employeeId": employee_id,
                    "expectedRevision": existing.revision,
                    "accountId": account_id,
                    "name": name,
                    "role": role,
                    "teamId": team_id,
                    "phone": phone,
                    "email": email,
                    "status": status,
                    "custom": custom,
                }),
                base_state_spec: default_spec(vec![StateTargetRef {
                    kind: "employee".into(),
                    id: employee_id,
                }]),
                preview_data: None,
            })
        }
        "employee.archive" => {
            let employee_id = req_str(input, "employeeId")?;
            let existing = load_employee(conn, &employee_id)?
                .ok_or_else(|| BusinessError::not_found("employee_not_found", "未找到对应员工"))?;
            if existing.status == "archived" {
                return Err(BusinessError::conflict(
                    "already_archived",
                    "该员工已经处于归档状态",
                ));
            }
            let reason = opt_str(input, "reason").unwrap_or_default();
            let before = serde_json::to_value(&existing).unwrap_or_else(|_| json!({}));
            let after = json!({
                "employeeId": employee_id,
                "name": existing.name,
                "status": "archived",
                "revision": existing.revision + 1,
            });
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R2,
                effective_risk: RiskTier::R2,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 1,
                before: before.clone(),
                after: after.clone(),
                diff: json!({ "before": before, "after": after }),
                warnings: vec!["归档为无损软删除，历史预约与审计记录将完整保留".into()],
                collisions: vec![],
                spoken_summary: format!("即将归档员工「{}」，请人工确认。", existing.name),
                canonical_plan: json!({
                    "commandId": command_id,
                    "employeeId": employee_id,
                    "reason": reason,
                }),
                base_state_spec: default_spec(vec![StateTargetRef {
                    kind: "employee".into(),
                    id: employee_id,
                }]),
                preview_data: None,
            })
        }
        "member.create" => {
            let name = req_str(input, "name")?;
            let member_id = match opt_str(input, "memberId").filter(|s| !s.is_empty()) {
                Some(id) => {
                    validate_safe_id(&id, "memberId")?;
                    if load_member(conn, &id)?.is_some() {
                        return Err(BusinessError::conflict(
                            "member_already_exists",
                            format!("会员编号 {id} 已存在"),
                        ));
                    }
                    id
                }
                None => format!("mem_{}", Uuid::new_v4().simple()),
            };
            let account_id = opt_nullable_str(input, "accountId").flatten();
            let phone = opt_str(input, "phone").unwrap_or_default();
            let email = opt_str(input, "email").unwrap_or_default();
            let tier = opt_str(input, "tier")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "standard".into());
            let status = opt_str(input, "status")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "active".into());
            if !matches!(status.as_str(), "active" | "paused" | "expired") {
                return Err(BusinessError::bad_request(
                    "invalid_status",
                    "新建会员状态仅支持 active、paused 或 expired",
                ));
            }
            let owner_employee_id = opt_nullable_str(input, "ownerEmployeeId").flatten();
            if let Some(owner) = &owner_employee_id {
                let emp = load_employee(conn, owner)?.ok_or_else(|| {
                    BusinessError::not_found("employee_not_found", "归属员工不存在")
                })?;
                if emp.status == "archived" {
                    return Err(BusinessError::conflict(
                        "employee_archived",
                        "不能分配给已归档员工",
                    ));
                }
            }
            let expires_on = opt_nullable_str(input, "expiresOn").flatten();
            if let Some(exp) = &expires_on
                && !validate_iso_date(exp)
            {
                return Err(BusinessError::bad_request(
                    "invalid_expires_on",
                    "expiresOn 需为 YYYY-MM-DD 格式",
                ));
            }
            let notes = opt_str(input, "notes").unwrap_or_default();
            let custom = as_obj(input)
                .get("custom")
                .cloned()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));

            let target_key = format!("member:{member_id}");
            let escalated = cscap::should_escalate_salami(
                conn,
                &actor.user_id,
                &actor.principal,
                &target_key,
                now,
            )?;
            let effective_risk = if escalated { RiskTier::R2 } else { RiskTier::R1 };
            let after = json!({
                "memberId": member_id,
                "accountId": account_id,
                "name": name,
                "phone": phone,
                "email": email,
                "tier": tier,
                "status": status,
                "ownerEmployeeId": owner_employee_id,
                "expiresOn": expires_on,
                "notes": notes,
                "custom": custom,
            });
            let mut warnings = Vec::new();
            if escalated {
                warnings.push("5 分钟内批量写入触发防切片保护，已升级为 R2 人工确认".into());
            }
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R1,
                effective_risk,
                escalated_by_salami: escalated,
                salami_target_key: Some(target_key),
                affected_count: 1,
                before: json!(null),
                after: after.clone(),
                diff: json!({ "create": after }),
                warnings,
                collisions: vec![],
                spoken_summary: format!("新建业务会员「{name}」（等级 {tier}）。"),
                canonical_plan: json!({
                    "commandId": command_id,
                    "memberId": member_id,
                    "accountId": account_id,
                    "name": name,
                    "phone": phone,
                    "email": email,
                    "tier": tier,
                    "status": status,
                    "ownerEmployeeId": owner_employee_id,
                    "expiresOn": expires_on,
                    "notes": notes,
                    "custom": custom,
                }),
                base_state_spec: default_spec(vec![StateTargetRef {
                    kind: "member".into(),
                    id: member_id,
                }]),
                preview_data: None,
            })
        }
        "member.update" => {
            let member_id = req_str(input, "memberId")?;
            let existing = load_member(conn, &member_id)?
                .ok_or_else(|| BusinessError::not_found("member_not_found", "未找到对应会员"))?;
            if existing.status == "archived" {
                return Err(BusinessError::conflict(
                    "member_archived",
                    "已归档会员不可直接修改",
                ));
            }
            if let Some(exp_rev) = expected_revision
                && existing.revision != exp_rev
            {
                return Err(BusinessError::conflict(
                    "version_conflict",
                    format!(
                        "会员版本冲突：期望修订号 {exp_rev}，当前为 {}",
                        existing.revision
                    ),
                ));
            }

            let name = opt_str(input, "name")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| existing.name.clone());
            let account_id = match opt_nullable_str(input, "accountId") {
                Some(v) => v,
                None => existing.account_id.clone(),
            };
            let phone = opt_str(input, "phone").unwrap_or_else(|| existing.phone.clone());
            let email = opt_str(input, "email").unwrap_or_else(|| existing.email.clone());
            let tier = opt_str(input, "tier")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| existing.tier.clone());
            let status = opt_str(input, "status")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| existing.status.clone());
            if !matches!(status.as_str(), "active" | "paused" | "expired") {
                return Err(BusinessError::bad_request(
                    "invalid_status",
                    "会员状态仅支持 active、paused 或 expired（归档请使用 member.archive）",
                ));
            }
            let owner_employee_id = match opt_nullable_str(input, "ownerEmployeeId") {
                Some(v) => {
                    if let Some(owner) = &v {
                        let emp = load_employee(conn, owner)?.ok_or_else(|| {
                            BusinessError::not_found("employee_not_found", "归属员工不存在")
                        })?;
                        if emp.status == "archived" {
                            return Err(BusinessError::conflict(
                                "employee_archived",
                                "不能分配给已归档员工",
                            ));
                        }
                    }
                    v
                }
                None => existing.owner_employee_id.clone(),
            };
            let expires_on = match opt_nullable_str(input, "expiresOn") {
                Some(v) => {
                    if let Some(exp) = &v
                        && !validate_iso_date(exp)
                    {
                        return Err(BusinessError::bad_request(
                            "invalid_expires_on",
                            "expiresOn 需为 YYYY-MM-DD 格式",
                        ));
                    }
                    v
                }
                None => existing.expires_on.clone(),
            };
            let notes = opt_str(input, "notes").unwrap_or_else(|| existing.notes.clone());
            let mut custom_obj = existing
                .custom
                .as_object()
                .cloned()
                .unwrap_or_default();
            if let Some(patch_obj) = as_obj(input).get("custom").and_then(Value::as_object) {
                for (k, v) in patch_obj {
                    custom_obj.insert(k.clone(), v.clone());
                }
            }
            let custom = Value::Object(custom_obj);

            let target_key = format!("member:{member_id}");
            let escalated = cscap::should_escalate_salami(
                conn,
                &actor.user_id,
                &actor.principal,
                &target_key,
                now,
            )?;
            let effective_risk = if escalated { RiskTier::R2 } else { RiskTier::R1 };
            let before = serde_json::to_value(&existing).unwrap_or_else(|_| json!({}));
            let after = json!({
                "memberId": member_id,
                "accountId": account_id,
                "name": name,
                "phone": phone,
                "email": email,
                "tier": tier,
                "status": status,
                "ownerEmployeeId": owner_employee_id,
                "expiresOn": expires_on,
                "notes": notes,
                "custom": custom,
                "revision": existing.revision + 1,
            });
            let mut warnings = Vec::new();
            if escalated {
                warnings.push("5 分钟内连续修改超过 3 名不同会员，已触发防切片机制升级为 R2 人工确认".into());
            }
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R1,
                effective_risk,
                escalated_by_salami: escalated,
                salami_target_key: Some(target_key),
                affected_count: 1,
                before: before.clone(),
                after: after.clone(),
                diff: json!({ "before": before, "after": after }),
                warnings,
                collisions: vec![],
                spoken_summary: format!("更新会员「{name}」资料。"),
                canonical_plan: json!({
                    "commandId": command_id,
                    "memberId": member_id,
                    "expectedRevision": existing.revision,
                    "accountId": account_id,
                    "name": name,
                    "phone": phone,
                    "email": email,
                    "tier": tier,
                    "status": status,
                    "ownerEmployeeId": owner_employee_id,
                    "expiresOn": expires_on,
                    "notes": notes,
                    "custom": custom,
                }),
                base_state_spec: default_spec(vec![StateTargetRef {
                    kind: "member".into(),
                    id: member_id,
                }]),
                preview_data: None,
            })
        }
        "member.batch_assign" => {
            let member_ids: Vec<String> = as_obj(input)
                .get("memberIds")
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
            if member_ids.is_empty() {
                return Err(BusinessError::bad_request(
                    "invalid_input",
                    "memberIds 不能为空",
                ));
            }
            let owner_opt = opt_nullable_str(input, "ownerEmployeeId");
            let tier_opt = opt_str(input, "tier").filter(|s| !s.is_empty());
            if owner_opt.is_none() && tier_opt.is_none() {
                return Err(BusinessError::bad_request(
                    "invalid_input",
                    "至少需要指定 ownerEmployeeId 或 tier",
                ));
            }
            if let Some(Some(owner_id)) = &owner_opt {
                let emp = load_employee(conn, owner_id)?.ok_or_else(|| {
                    BusinessError::not_found("employee_not_found", "目标归属员工不存在")
                })?;
                if emp.status == "archived" {
                    return Err(BusinessError::conflict(
                        "employee_archived",
                        "不能分配给已归档员工",
                    ));
                }
            }

            let mut dedup_ids: Vec<String> = Vec::new();
            let mut seen = HashSet::new();
            for mid in member_ids {
                if seen.insert(mid.clone()) {
                    dedup_ids.push(mid);
                }
            }

            let mut before_rows = Vec::new();
            let mut after_rows = Vec::new();
            let mut targets = Vec::new();
            for mid in &dedup_ids {
                let m = load_member(conn, mid)?.ok_or_else(|| {
                    BusinessError::not_found("member_not_found", format!("未找到会员 {mid}"))
                })?;
                if m.status == "archived" {
                    return Err(BusinessError::conflict(
                        "member_archived",
                        format!("会员 {mid} 已归档，无法批量分配"),
                    ));
                }
                let next_owner = match &owner_opt {
                    Some(v) => v.clone(),
                    None => m.owner_employee_id.clone(),
                };
                let next_tier = tier_opt.clone().unwrap_or_else(|| m.tier.clone());
                before_rows.push(json!({
                    "memberId": m.member_id,
                    "name": m.name,
                    "ownerEmployeeId": m.owner_employee_id,
                    "tier": m.tier,
                    "revision": m.revision,
                }));
                after_rows.push(json!({
                    "memberId": m.member_id,
                    "name": m.name,
                    "ownerEmployeeId": next_owner,
                    "tier": next_tier,
                    "revision": m.revision + 1,
                }));
                targets.push(StateTargetRef {
                    kind: "member".into(),
                    id: mid.clone(),
                });
            }
            if let Some(Some(owner_id)) = &owner_opt {
                targets.push(StateTargetRef {
                    kind: "employee".into(),
                    id: owner_id.clone(),
                });
            }

            let before = Value::Array(before_rows);
            let after = Value::Array(after_rows);
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R2,
                effective_risk: RiskTier::R2,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: dedup_ids.len(),
                before: before.clone(),
                after: after.clone(),
                diff: json!({ "before": before, "after": after }),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!("即将批量更新 {} 名会员的归属与等级，请人工确认。", dedup_ids.len()),
                canonical_plan: json!({
                    "commandId": command_id,
                    "memberIds": dedup_ids,
                    "hasOwnerUpdate": owner_opt.is_some(),
                    "ownerEmployeeId": owner_opt.flatten(),
                    "tier": tier_opt,
                }),
                base_state_spec: default_spec(targets),
                preview_data: None,
            })
        }
        "member.archive" => {
            let member_id = req_str(input, "memberId")?;
            let existing = load_member(conn, &member_id)?
                .ok_or_else(|| BusinessError::not_found("member_not_found", "未找到对应会员"))?;
            if existing.status == "archived" {
                return Err(BusinessError::conflict(
                    "already_archived",
                    "该会员已经处于归档状态",
                ));
            }
            let reason = opt_str(input, "reason").unwrap_or_default();
            let before = serde_json::to_value(&existing).unwrap_or_else(|_| json!({}));
            let after = json!({
                "memberId": member_id,
                "name": existing.name,
                "status": "archived",
                "revision": existing.revision + 1,
            });
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R2,
                effective_risk: RiskTier::R2,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 1,
                before: before.clone(),
                after: after.clone(),
                diff: json!({ "before": before, "after": after }),
                warnings: vec!["归档为无损软删除，历史预约与审计记录将完整保留".into()],
                collisions: vec![],
                spoken_summary: format!("即将归档会员「{}」，请人工确认。", existing.name),
                canonical_plan: json!({
                    "commandId": command_id,
                    "memberId": member_id,
                    "reason": reason,
                }),
                base_state_spec: default_spec(vec![StateTargetRef {
                    kind: "member".into(),
                    id: member_id,
                }]),
                preview_data: None,
            })
        }
        "member.import_csv" => {
            let analysis = analyze_member_csv(conn, input)?;
            let will_create = analysis.rows_to_create.len();
            let will_update = analysis.rows_to_update.len();
            let skipped = analysis.duplicate_rows.len() - will_update + analysis.error_rows.len();
            let mut targets = vec![StateTargetRef {
                kind: "member_table".into(),
                id: "all".into(),
            }];
            for mid in &analysis.touched_existing_member_ids {
                targets.push(StateTargetRef {
                    kind: "member".into(),
                    id: mid.clone(),
                });
            }
            let preview_data = json!({
                "mapping": analysis.mapping,
                "duplicatePolicy": analysis.duplicate_policy,
                "totalRows": analysis.total_rows,
                "willCreateCount": will_create,
                "willUpdateCount": will_update,
                "skippedCount": skipped,
                "validRows": analysis.rows_to_create,
                "updateRows": analysis.rows_to_update,
                "duplicateRows": analysis.duplicate_rows,
                "errorRows": analysis.error_rows,
            });
            let after = json!({
                "createCount": will_create,
                "updateCount": will_update,
                "skippedCount": skipped,
            });
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R2,
                effective_risk: RiskTier::R2,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: will_create + will_update,
                before: json!({ "totalCsvRows": analysis.total_rows }),
                after: after.clone(),
                diff: preview_data.clone(),
                warnings: analysis.warnings,
                collisions: analysis.duplicate_rows,
                spoken_summary: format!(
                    "CSV 导入预览：将新建 {will_create} 名会员、更新 {will_update} 名，跳过 {skipped} 行（重复或异常），请人工确认提交。"
                ),
                canonical_plan: json!({
                    "commandId": command_id,
                    "duplicatePolicy": analysis.duplicate_policy,
                    "rowsToCreate": analysis.rows_to_create,
                    "rowsToUpdate": analysis.rows_to_update,
                }),
                base_state_spec: default_spec(targets),
                preview_data: Some(preview_data),
            })
        }
        "service.create" => {
            let name = req_str(input, "name")?;
            let service_id = match opt_str(input, "serviceId").filter(|s| !s.is_empty()) {
                Some(id) => {
                    validate_safe_id(&id, "serviceId")?;
                    if load_service(conn, &id)?.is_some() {
                        return Err(BusinessError::conflict(
                            "service_already_exists",
                            format!("服务编号 {id} 已存在"),
                        ));
                    }
                    id
                }
                None => format!("svc_{}", Uuid::new_v4().simple()),
            };
            let name_en = opt_str(input, "nameEn").unwrap_or_default();
            let module_key = opt_str(input, "moduleKey")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "general".into());
            let description = opt_str(input, "description").unwrap_or_default();
            let unit_minutes = opt_i64(input, "unitMinutes").unwrap_or(60);
            if unit_minutes <= 0 {
                return Err(BusinessError::bad_request(
                    "invalid_unit_minutes",
                    "unitMinutes 必须 > 0",
                ));
            }
            let default_capacity = opt_i64(input, "defaultCapacity").unwrap_or(1);
            if default_capacity <= 0 {
                return Err(BusinessError::bad_request(
                    "invalid_capacity",
                    "defaultCapacity 必须 > 0",
                ));
            }
            let price_cents = opt_i64(input, "priceCents").unwrap_or(0);
            if price_cents < 0 {
                return Err(BusinessError::bad_request(
                    "invalid_price",
                    "priceCents 不能为负数",
                ));
            }
            let custom = as_obj(input)
                .get("custom")
                .cloned()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));

            let after = json!({
                "serviceId": service_id,
                "name": name,
                "nameEn": name_en,
                "moduleKey": module_key,
                "description": description,
                "unitMinutes": unit_minutes,
                "defaultCapacity": default_capacity,
                "priceCents": price_cents,
                "status": "active",
                "origin": "custom",
                "custom": custom,
            });
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R1,
                effective_risk: RiskTier::R1,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 1,
                before: json!(null),
                after: after.clone(),
                diff: json!({ "create": after }),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!("新增服务项目「{name}」（{unit_minutes} 分钟，容量 {default_capacity}）。"),
                canonical_plan: json!({
                    "commandId": command_id,
                    "serviceId": service_id,
                    "name": name,
                    "nameEn": name_en,
                    "moduleKey": module_key,
                    "description": description,
                    "unitMinutes": unit_minutes,
                    "defaultCapacity": default_capacity,
                    "priceCents": price_cents,
                    "custom": custom,
                }),
                base_state_spec: default_spec(vec![StateTargetRef {
                    kind: "service".into(),
                    id: service_id,
                }]),
                preview_data: None,
            })
        }
        "appointment.book" => {
            let booking = validate_appointment_booking(conn, input)?;
            let require_approval =
                opt_bool(input, "requireApproval").unwrap_or(false) || booking.seats > 1;
            let effective_risk = if require_approval {
                RiskTier::R2
            } else {
                RiskTier::R1
            };
            let appointment_id = format!("appt_{}", Uuid::new_v4().simple());
            let after = json!({
                "appointmentId": appointment_id,
                "serviceId": booking.service.service_id,
                "serviceName": booking.service.name,
                "memberId": booking.member.member_id,
                "memberName": booking.member.name,
                "coachEmployeeId": booking.coach.employee_id,
                "coachName": booking.coach.name,
                "startAt": booking.start_at,
                "endAt": booking.end_at,
                "capacity": booking.service.default_capacity,
                "seatsBooked": booking.seats,
                "slotSeatsAfter": booking.existing_slot_seats + booking.seats,
                "status": "scheduled",
                "notes": booking.notes,
            });
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R1,
                effective_risk,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 1,
                before: json!({
                    "existingSlotSeats": booking.existing_slot_seats,
                    "capacity": booking.service.default_capacity,
                }),
                after: after.clone(),
                diff: json!({ "create": after }),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!(
                    "为会员「{}」预约教练「{}」的「{}」服务（{} 席位）。",
                    booking.member.name, booking.coach.name, booking.service.name, booking.seats
                ),
                canonical_plan: json!({
                    "commandId": command_id,
                    "appointmentId": appointment_id,
                    "serviceId": booking.service.service_id,
                    "memberId": booking.member.member_id,
                    "coachEmployeeId": booking.coach.employee_id,
                    "startAt": booking.start_at,
                    "endAt": booking.end_at,
                    "seats": booking.seats,
                    "notes": booking.notes,
                }),
                base_state_spec: default_spec(vec![
                    StateTargetRef {
                        kind: "service".into(),
                        id: booking.service.service_id,
                    },
                    StateTargetRef {
                        kind: "member".into(),
                        id: booking.member.member_id,
                    },
                    StateTargetRef {
                        kind: "employee".into(),
                        id: booking.coach.employee_id,
                    },
                ]),
                preview_data: None,
            })
        }
        "appointment.cancel" => {
            let appointment_id = req_str(input, "appointmentId")?;
            let existing = load_appointment(conn, &appointment_id)?.ok_or_else(|| {
                BusinessError::not_found("appointment_not_found", "未找到对应预约记录")
            })?;
            if existing.status != "scheduled" {
                return Err(BusinessError::conflict(
                    "appointment_not_cancellable",
                    format!("预约当前状态为 {}，无法取消", existing.status),
                ));
            }
            let reason = opt_str(input, "reason").unwrap_or_default();
            let before = serde_json::to_value(&existing).unwrap_or_else(|_| json!({}));
            let after = json!({
                "appointmentId": appointment_id,
                "status": "cancelled",
                "cancelReason": reason,
                "revision": existing.revision + 1,
            });
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R2,
                effective_risk: RiskTier::R2,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 1,
                before: before.clone(),
                after: after.clone(),
                diff: json!({ "before": before, "after": after }),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!("即将取消预约 {appointment_id} 并释放席位，请人工确认。"),
                canonical_plan: json!({
                    "commandId": command_id,
                    "appointmentId": appointment_id,
                    "reason": reason,
                }),
                base_state_spec: default_spec(vec![StateTargetRef {
                    kind: "appointment".into(),
                    id: appointment_id,
                }]),
                preview_data: None,
            })
        }
        "task.create" => {
            let title = req_str(input, "title")?;
            let description = opt_str(input, "description").unwrap_or_default();
            let priority = opt_str(input, "priority")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "normal".into());
            if !matches!(priority.as_str(), "low" | "normal" | "high" | "urgent") {
                return Err(BusinessError::bad_request(
                    "invalid_priority",
                    "priority 仅支持 low、normal、high 或 urgent",
                ));
            }
            let assignee_employee_id = opt_nullable_str(input, "assigneeEmployeeId").flatten();
            if let Some(emp_id) = &assignee_employee_id {
                let emp = load_employee(conn, emp_id)?.ok_or_else(|| {
                    BusinessError::not_found("employee_not_found", "指派员工不存在")
                })?;
                if emp.status == "archived" {
                    return Err(BusinessError::conflict(
                        "employee_archived",
                        "不能指派给已归档员工",
                    ));
                }
            }
            let member_id = opt_nullable_str(input, "memberId").flatten();
            if let Some(mid) = &member_id {
                let m = load_member(conn, mid)?.ok_or_else(|| {
                    BusinessError::not_found("member_not_found", "关联会员不存在")
                })?;
                if m.status == "archived" {
                    return Err(BusinessError::conflict(
                        "member_archived",
                        "不能关联已归档会员",
                    ));
                }
            }
            let due_at = opt_i64(input, "dueAt");
            let task_id = format!("tsk_{}", Uuid::new_v4().simple());
            let after = json!({
                "taskId": task_id,
                "title": title,
                "description": description,
                "status": "open",
                "priority": priority,
                "assigneeEmployeeId": assignee_employee_id,
                "memberId": member_id,
                "dueAt": due_at,
            });
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R1,
                effective_risk: RiskTier::R1,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 1,
                before: json!(null),
                after: after.clone(),
                diff: json!({ "create": after }),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!("新建业务任务「{title}」。"),
                canonical_plan: json!({
                    "commandId": command_id,
                    "taskId": task_id,
                    "title": title,
                    "description": description,
                    "priority": priority,
                    "assigneeEmployeeId": assignee_employee_id,
                    "memberId": member_id,
                    "dueAt": due_at,
                }),
                base_state_spec: default_spec(vec![StateTargetRef {
                    kind: "task".into(),
                    id: task_id,
                }]),
                preview_data: None,
            })
        }
        "task.complete" => {
            let task_id = req_str(input, "taskId")?;
            let existing = load_task(conn, &task_id)?
                .ok_or_else(|| BusinessError::not_found("task_not_found", "未找到对应任务"))?;
            if let Some(exp_rev) = expected_revision
                && existing.revision != exp_rev
            {
                return Err(BusinessError::conflict(
                    "version_conflict",
                    format!(
                        "任务版本冲突：期望修订号 {exp_rev}，当前为 {}",
                        existing.revision
                    ),
                ));
            }
            let before = serde_json::to_value(&existing).unwrap_or_else(|_| json!({}));
            let after = json!({
                "taskId": task_id,
                "title": existing.title,
                "status": "completed",
                "revision": existing.revision + 1,
            });
            Ok(BuiltCommandPlan {
                base_risk: RiskTier::R1,
                effective_risk: RiskTier::R1,
                escalated_by_salami: false,
                salami_target_key: None,
                affected_count: 1,
                before: before.clone(),
                after: after.clone(),
                diff: json!({ "before": before, "after": after }),
                warnings: vec![],
                collisions: vec![],
                spoken_summary: format!("完成任务「{}」。", existing.title),
                canonical_plan: json!({
                    "commandId": command_id,
                    "taskId": task_id,
                    "expectedRevision": existing.revision,
                }),
                base_state_spec: default_spec(vec![StateTargetRef {
                    kind: "task".into(),
                    id: task_id,
                }]),
                preview_data: None,
            })
        }
        _ => Err(BusinessError::not_found(
            "unknown_business_command",
            format!("未注册的业务命令: {command_id}"),
        )),
    }
}

/// Executes an already validated / CSCAP-approved canonical plan inside an active `BEGIN IMMEDIATE` transaction.
pub(crate) fn execute_canonical_plan(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    command_id: &str,
    plan: &Value,
    now: i64,
) -> BusinessResult<PlanExecutionOutput> {
    match command_id {
        "template.install" => {
            let tpl_id = req_str(plan, "templateId")?;
            let kind = TemplateKind::parse(&tpl_id)?;
            let res = template::apply_install(tx, kind, &actor.user_id, now)?;
            Ok(PlanExecutionOutput {
                data: res.clone(),
                target_kind: "template".into(),
                target_id: kind.id().into(),
                summary: format!("安装业务模板 {}", kind.id()),
                diff: res,
            })
        }
        "employee.create" => {
            let employee_id = req_str(plan, "employeeId")?;
            let name = req_str(plan, "name")?;
            let role = opt_str(plan, "role").unwrap_or_else(|| "staff".into());
            let team_id = opt_nullable_str(plan, "teamId").flatten();
            let account_id = opt_nullable_str(plan, "accountId").flatten();
            let phone = opt_str(plan, "phone").unwrap_or_default();
            let email = opt_str(plan, "email").unwrap_or_default();
            let custom = as_obj(plan)
                .get("custom")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let custom_json = serde_json::to_string(&custom).unwrap_or_else(|_| "{}".into());

            tx.execute(
                "INSERT INTO business_employees(
                    employee_id, account_id, name, role, team_id, phone, email,
                    status, custom_json, revision, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', ?8, 1, ?9, ?9)",
                params![
                    employee_id,
                    account_id,
                    name,
                    role,
                    team_id,
                    phone,
                    email,
                    custom_json,
                    now,
                ],
            )
            .map_err(|err| {
                if err.to_string().contains("UNIQUE") {
                    BusinessError::conflict("employee_conflict", "员工编号或绑定账号已存在")
                } else {
                    BusinessError::from(err)
                }
            })?;
            let record = load_employee(tx, &employee_id)?.ok_or_else(BusinessError::internal)?;
            let data = serde_json::to_value(&record).map_err(|_| BusinessError::internal())?;
            Ok(PlanExecutionOutput {
                data: json!({ "employee": data }),
                target_kind: "employee".into(),
                target_id: employee_id,
                summary: format!("新建员工 {name}"),
                diff: json!({ "after": record }),
            })
        }
        "employee.update" => {
            let employee_id = req_str(plan, "employeeId")?;
            let name = req_str(plan, "name")?;
            let role = opt_str(plan, "role").unwrap_or_else(|| "staff".into());
            let team_id = opt_nullable_str(plan, "teamId").flatten();
            let account_id = opt_nullable_str(plan, "accountId").flatten();
            let phone = opt_str(plan, "phone").unwrap_or_default();
            let email = opt_str(plan, "email").unwrap_or_default();
            let status = opt_str(plan, "status").unwrap_or_else(|| "active".into());
            let custom = as_obj(plan)
                .get("custom")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let custom_json = serde_json::to_string(&custom).unwrap_or_else(|_| "{}".into());

            let updated = tx
                .execute(
                    "UPDATE business_employees
                     SET account_id=?1, name=?2, role=?3, team_id=?4, phone=?5, email=?6,
                         status=?7, custom_json=?8, revision=revision+1, updated_at=?9
                     WHERE employee_id=?10 AND status<>'archived'",
                    params![
                        account_id,
                        name,
                        role,
                        team_id,
                        phone,
                        email,
                        status,
                        custom_json,
                        now,
                        employee_id,
                    ],
                )
                .map_err(|err| {
                    if err.to_string().contains("UNIQUE") {
                        BusinessError::conflict("account_already_bound", "该账号已绑定其他员工")
                    } else {
                        BusinessError::from(err)
                    }
                })?;
            if updated != 1 {
                return Err(BusinessError::conflict(
                    "employee_update_failed",
                    "员工不存在或已归档",
                ));
            }
            let record = load_employee(tx, &employee_id)?.ok_or_else(BusinessError::internal)?;
            let data = serde_json::to_value(&record).map_err(|_| BusinessError::internal())?;
            Ok(PlanExecutionOutput {
                data: json!({ "employee": data }),
                target_kind: "employee".into(),
                target_id: employee_id,
                summary: format!("更新员工 {name}"),
                diff: json!({ "after": record }),
            })
        }
        "employee.archive" => {
            let employee_id = req_str(plan, "employeeId")?;
            let updated = tx.execute(
                "UPDATE business_employees
                 SET status='archived', revision=revision+1, updated_at=?1
                 WHERE employee_id=?2 AND status<>'archived'",
                params![now, employee_id],
            )?;
            if updated != 1 {
                return Err(BusinessError::conflict(
                    "already_archived",
                    "员工不存在或已归档",
                ));
            }
            let record = load_employee(tx, &employee_id)?.ok_or_else(BusinessError::internal)?;
            Ok(PlanExecutionOutput {
                data: json!({ "employee": record }),
                target_kind: "employee".into(),
                target_id: employee_id,
                summary: format!("归档员工 {}", record.name),
                diff: json!({ "status": "archived" }),
            })
        }
        "member.create" => {
            let member_id = req_str(plan, "memberId")?;
            let name = req_str(plan, "name")?;
            let account_id = opt_nullable_str(plan, "accountId").flatten();
            let phone = opt_str(plan, "phone").unwrap_or_default();
            let email = opt_str(plan, "email").unwrap_or_default();
            let tier = opt_str(plan, "tier").unwrap_or_else(|| "standard".into());
            let status = opt_str(plan, "status").unwrap_or_else(|| "active".into());
            let owner_employee_id = opt_nullable_str(plan, "ownerEmployeeId").flatten();
            let expires_on = opt_nullable_str(plan, "expiresOn").flatten();
            let notes = opt_str(plan, "notes").unwrap_or_default();
            let custom = as_obj(plan)
                .get("custom")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let custom_json = serde_json::to_string(&custom).unwrap_or_else(|_| "{}".into());

            tx.execute(
                "INSERT INTO business_members(
                    member_id, account_id, name, phone, email, tier, status,
                    owner_employee_id, expires_on, notes, custom_json,
                    revision, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1, ?12, ?12)",
                params![
                    member_id,
                    account_id,
                    name,
                    phone,
                    email,
                    tier,
                    status,
                    owner_employee_id,
                    expires_on,
                    notes,
                    custom_json,
                    now,
                ],
            )
            .map_err(|err| {
                if err.to_string().contains("UNIQUE") {
                    BusinessError::conflict("member_conflict", "会员编号或绑定账号已存在")
                } else {
                    BusinessError::from(err)
                }
            })?;
            let record = load_member(tx, &member_id)?.ok_or_else(BusinessError::internal)?;
            Ok(PlanExecutionOutput {
                data: json!({ "member": record }),
                target_kind: "member".into(),
                target_id: member_id,
                summary: format!("新建会员 {name}"),
                diff: json!({ "after": record }),
            })
        }
        "member.update" => {
            let member_id = req_str(plan, "memberId")?;
            let name = req_str(plan, "name")?;
            let account_id = opt_nullable_str(plan, "accountId").flatten();
            let phone = opt_str(plan, "phone").unwrap_or_default();
            let email = opt_str(plan, "email").unwrap_or_default();
            let tier = opt_str(plan, "tier").unwrap_or_else(|| "standard".into());
            let status = opt_str(plan, "status").unwrap_or_else(|| "active".into());
            let owner_employee_id = opt_nullable_str(plan, "ownerEmployeeId").flatten();
            let expires_on = opt_nullable_str(plan, "expiresOn").flatten();
            let notes = opt_str(plan, "notes").unwrap_or_default();
            let custom = as_obj(plan)
                .get("custom")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let custom_json = serde_json::to_string(&custom).unwrap_or_else(|_| "{}".into());

            let updated = tx
                .execute(
                    "UPDATE business_members
                     SET account_id=?1, name=?2, phone=?3, email=?4, tier=?5, status=?6,
                         owner_employee_id=?7, expires_on=?8, notes=?9, custom_json=?10,
                         revision=revision+1, updated_at=?11
                     WHERE member_id=?12 AND status<>'archived'",
                    params![
                        account_id,
                        name,
                        phone,
                        email,
                        tier,
                        status,
                        owner_employee_id,
                        expires_on,
                        notes,
                        custom_json,
                        now,
                        member_id,
                    ],
                )
                .map_err(|err| {
                    if err.to_string().contains("UNIQUE") {
                        BusinessError::conflict("account_already_bound", "该账号已绑定其他会员")
                    } else {
                        BusinessError::from(err)
                    }
                })?;
            if updated != 1 {
                return Err(BusinessError::conflict(
                    "member_update_failed",
                    "会员不存在或已归档",
                ));
            }
            let record = load_member(tx, &member_id)?.ok_or_else(BusinessError::internal)?;
            Ok(PlanExecutionOutput {
                data: json!({ "member": record }),
                target_kind: "member".into(),
                target_id: member_id,
                summary: format!("更新会员 {name}"),
                diff: json!({ "after": record }),
            })
        }
        "member.batch_assign" => {
            let member_ids: Vec<String> = as_obj(plan)
                .get("memberIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let has_owner_update = opt_bool(plan, "hasOwnerUpdate").unwrap_or(false);
            let owner_employee_id = opt_nullable_str(plan, "ownerEmployeeId").flatten();
            let tier_opt = opt_str(plan, "tier").filter(|s| !s.is_empty());

            let mut updated_members = Vec::new();
            for mid in &member_ids {
                let current = load_member(tx, mid)?.ok_or_else(|| {
                    BusinessError::conflict("stale_approval_state", format!("会员 {mid} 已不存在"))
                })?;
                let next_owner = if has_owner_update {
                    owner_employee_id.clone()
                } else {
                    current.owner_employee_id
                };
                let next_tier = tier_opt.clone().unwrap_or(current.tier);
                tx.execute(
                    "UPDATE business_members
                     SET owner_employee_id=?1, tier=?2, revision=revision+1, updated_at=?3
                     WHERE member_id=?4 AND status<>'archived'",
                    params![next_owner, next_tier, now, mid],
                )?;
                if let Some(m) = load_member(tx, mid)? {
                    updated_members.push(m);
                }
            }
            Ok(PlanExecutionOutput {
                data: json!({
                    "updatedCount": updated_members.len(),
                    "members": updated_members,
                }),
                target_kind: "member_batch".into(),
                target_id: member_ids.join(","),
                summary: format!("批量分配 {} 名会员", updated_members.len()),
                diff: json!({
                    "memberIds": member_ids,
                    "ownerEmployeeId": owner_employee_id,
                    "tier": tier_opt,
                }),
            })
        }
        "member.archive" => {
            let member_id = req_str(plan, "memberId")?;
            let updated = tx.execute(
                "UPDATE business_members
                 SET status='archived', revision=revision+1, updated_at=?1
                 WHERE member_id=?2 AND status<>'archived'",
                params![now, member_id],
            )?;
            if updated != 1 {
                return Err(BusinessError::conflict(
                    "already_archived",
                    "会员不存在或已归档",
                ));
            }
            let record = load_member(tx, &member_id)?.ok_or_else(BusinessError::internal)?;
            Ok(PlanExecutionOutput {
                data: json!({ "member": record }),
                target_kind: "member".into(),
                target_id: member_id,
                summary: format!("归档会员 {}", record.name),
                diff: json!({ "status": "archived" }),
            })
        }
        "member.import_csv" => {
            let rows_to_create = as_obj(plan)
                .get("rowsToCreate")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let rows_to_update = as_obj(plan)
                .get("rowsToUpdate")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();

            let mut created_ids = Vec::new();
            for row in &rows_to_create {
                let mid = req_str(row, "memberId")?;
                let name = req_str(row, "name")?;
                let phone = opt_str(row, "phone").unwrap_or_default();
                let email = opt_str(row, "email").unwrap_or_default();
                let tier = opt_str(row, "tier").unwrap_or_else(|| "standard".into());
                let status = opt_str(row, "status").unwrap_or_else(|| "active".into());
                let owner_id = opt_nullable_str(row, "ownerEmployeeId").flatten();
                let expires_on = opt_nullable_str(row, "expiresOn").flatten();
                let notes = opt_str(row, "notes").unwrap_or_default();
                tx.execute(
                    "INSERT INTO business_members(
                        member_id, account_id, name, phone, email, tier, status,
                        owner_employee_id, expires_on, notes, custom_json,
                        revision, created_at, updated_at
                     ) VALUES (?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '{}', 1, ?10, ?10)",
                    params![
                        mid, name, phone, email, tier, status, owner_id, expires_on, notes, now
                    ],
                )?;
                created_ids.push(mid);
            }

            let mut updated_ids = Vec::new();
            for row in &rows_to_update {
                let mid = req_str(row, "memberId")?;
                let name = req_str(row, "name")?;
                let phone = opt_str(row, "phone").unwrap_or_default();
                let email = opt_str(row, "email").unwrap_or_default();
                let tier = opt_str(row, "tier").unwrap_or_else(|| "standard".into());
                let status = opt_str(row, "status").unwrap_or_else(|| "active".into());
                let owner_id = opt_nullable_str(row, "ownerEmployeeId").flatten();
                let expires_on = opt_nullable_str(row, "expiresOn").flatten();
                let notes = opt_str(row, "notes").unwrap_or_default();
                tx.execute(
                    "UPDATE business_members
                     SET name=?1, phone=?2, email=?3, tier=?4, status=?5,
                         owner_employee_id=?6, expires_on=?7, notes=?8,
                         revision=revision+1, updated_at=?9
                     WHERE member_id=?10",
                    params![
                        name, phone, email, tier, status, owner_id, expires_on, notes, now, mid
                    ],
                )?;
                updated_ids.push(mid);
            }

            Ok(PlanExecutionOutput {
                data: json!({
                    "createdCount": created_ids.len(),
                    "updatedCount": updated_ids.len(),
                    "createdMemberIds": created_ids,
                    "updatedMemberIds": updated_ids,
                }),
                target_kind: "member_import".into(),
                target_id: format!("csv:{}", created_ids.len() + updated_ids.len()),
                summary: format!(
                    "CSV 导入完成：新建 {} 名、更新 {} 名会员",
                    created_ids.len(),
                    updated_ids.len()
                ),
                diff: json!({
                    "createdCount": created_ids.len(),
                    "updatedCount": updated_ids.len(),
                }),
            })
        }
        "service.create" => {
            let service_id = req_str(plan, "serviceId")?;
            let name = req_str(plan, "name")?;
            let name_en = opt_str(plan, "nameEn").unwrap_or_default();
            let module_key = opt_str(plan, "moduleKey").unwrap_or_else(|| "general".into());
            let description = opt_str(plan, "description").unwrap_or_default();
            let unit_minutes = opt_i64(plan, "unitMinutes").unwrap_or(60);
            let default_capacity = opt_i64(plan, "defaultCapacity").unwrap_or(1);
            let price_cents = opt_i64(plan, "priceCents").unwrap_or(0);
            let custom = as_obj(plan)
                .get("custom")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let custom_json = serde_json::to_string(&custom).unwrap_or_else(|_| "{}".into());

            tx.execute(
                "INSERT INTO business_services(
                    service_id, name, name_en, module_key, description,
                    unit_minutes, default_capacity, price_cents, status,
                    universal_id, origin, custom_json, revision, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'active', NULL, 'custom', ?9, 1, ?10, ?10)",
                params![
                    service_id,
                    name,
                    name_en,
                    module_key,
                    description,
                    unit_minutes,
                    default_capacity,
                    price_cents,
                    custom_json,
                    now,
                ],
            )?;
            let record = load_service(tx, &service_id)?.ok_or_else(BusinessError::internal)?;
            Ok(PlanExecutionOutput {
                data: json!({ "service": record }),
                target_kind: "service".into(),
                target_id: service_id,
                summary: format!("新建服务项目 {name}"),
                diff: json!({ "after": record }),
            })
        }
        "appointment.book" => {
            // Re-run full atomic overlap & capacity check inside this BEGIN IMMEDIATE transaction!
            let validated = validate_appointment_booking(tx, plan)?;
            let appointment_id = opt_str(plan, "appointmentId")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("appt_{}", Uuid::new_v4().simple()));

            tx.execute(
                "INSERT INTO business_appointments(
                    appointment_id, service_id, member_id, coach_employee_id,
                    start_at, end_at, capacity, seats_booked, status, notes,
                    cancel_reason, revision, created_by, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'scheduled', ?9, NULL, 1, ?10, ?11, ?11)",
                params![
                    appointment_id,
                    validated.service.service_id,
                    validated.member.member_id,
                    validated.coach.employee_id,
                    validated.start_at,
                    validated.end_at,
                    validated.service.default_capacity,
                    validated.seats,
                    validated.notes,
                    actor.user_id,
                    now,
                ],
            )?;
            let record = load_appointment(tx, &appointment_id)?.ok_or_else(BusinessError::internal)?;
            Ok(PlanExecutionOutput {
                data: json!({ "appointment": record }),
                target_kind: "appointment".into(),
                target_id: appointment_id,
                summary: format!(
                    "预约 {} ({} -> {})",
                    validated.service.name, validated.member.name, validated.coach.name
                ),
                diff: json!({ "after": record }),
            })
        }
        "appointment.cancel" => {
            let appointment_id = req_str(plan, "appointmentId")?;
            let reason = opt_str(plan, "reason").unwrap_or_default();
            let updated = tx.execute(
                "UPDATE business_appointments
                 SET status='cancelled', cancel_reason=?1, revision=revision+1, updated_at=?2
                 WHERE appointment_id=?3 AND status='scheduled'",
                params![reason, now, appointment_id],
            )?;
            if updated != 1 {
                return Err(BusinessError::conflict(
                    "appointment_not_cancellable",
                    "预约不存在或已非排期状态",
                ));
            }
            let record = load_appointment(tx, &appointment_id)?.ok_or_else(BusinessError::internal)?;
            Ok(PlanExecutionOutput {
                data: json!({ "appointment": record }),
                target_kind: "appointment".into(),
                target_id: appointment_id.clone(),
                summary: format!("取消预约 {appointment_id}"),
                diff: json!({ "status": "cancelled", "cancelReason": reason }),
            })
        }
        "task.create" => {
            let task_id = req_str(plan, "taskId")?;
            let title = req_str(plan, "title")?;
            let description = opt_str(plan, "description").unwrap_or_default();
            let priority = opt_str(plan, "priority").unwrap_or_else(|| "normal".into());
            let assignee_employee_id = opt_nullable_str(plan, "assigneeEmployeeId").flatten();
            let member_id = opt_nullable_str(plan, "memberId").flatten();
            let due_at = opt_i64(plan, "dueAt");

            tx.execute(
                "INSERT INTO business_tasks(
                    task_id, title, description, status, priority,
                    assignee_employee_id, member_id, due_at,
                    completed_at, completed_by, revision, created_by, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, 'open', ?4, ?5, ?6, ?7, NULL, NULL, 1, ?8, ?9, ?9)",
                params![
                    task_id,
                    title,
                    description,
                    priority,
                    assignee_employee_id,
                    member_id,
                    due_at,
                    actor.user_id,
                    now,
                ],
            )?;
            let record = load_task(tx, &task_id)?.ok_or_else(BusinessError::internal)?;
            Ok(PlanExecutionOutput {
                data: json!({ "task": record }),
                target_kind: "task".into(),
                target_id: task_id,
                summary: format!("新建任务 {title}"),
                diff: json!({ "after": record }),
            })
        }
        "task.complete" => {
            let task_id = req_str(plan, "taskId")?;
            let updated = tx.execute(
                "UPDATE business_tasks
                 SET status='completed', completed_at=coalesce(completed_at, ?1),
                     completed_by=coalesce(completed_by, ?2), revision=revision+1, updated_at=?1
                 WHERE task_id=?3 AND status<>'cancelled'",
                params![now, actor.user_id, task_id],
            )?;
            if updated != 1 {
                return Err(BusinessError::conflict(
                    "task_complete_failed",
                    "任务不存在或已取消",
                ));
            }
            let record = load_task(tx, &task_id)?.ok_or_else(BusinessError::internal)?;
            Ok(PlanExecutionOutput {
                data: json!({ "task": record }),
                target_kind: "task".into(),
                target_id: task_id,
                summary: format!("完成任务 {}", record.title),
                diff: json!({ "status": "completed" }),
            })
        }
        other => Err(BusinessError::not_found(
            "unknown_business_command",
            format!("不支持执行命令: {other}"),
        )),
    }
}

// --- HTTP Handlers: Unified Business Command Gateway ---

pub(crate) async fn catalog(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let _actor = verify_live_principal(&conn, &principal)?;
        let commands = catalog_descriptors();
        Ok(Json(json!({ "commands": commands })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn preview_command(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(command_id): Path<String>,
    body: Option<Json<CommandPreviewRequest>>,
) -> BusinessResult<Json<CommandPreviewResponse>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        authorize_command_actor(&actor, &command_id)?;

        let input = body
            .map(|Json(req)| req.input)
            .unwrap_or_else(|| json!({}));
        let now = now_ms()?;
        let plan = build_command_plan(&conn, &actor, &command_id, &input, None, now)?;
        let base_state_hash = cscap::compute_base_state_hash(&conn, &plan.base_state_spec)?;
        let needs_confirmation = matches!(plan.effective_risk, RiskTier::R2 | RiskTier::R3);

        Ok(Json(CommandPreviewResponse {
            command_id,
            risk_tier: plan.base_risk,
            effective_risk_tier: plan.effective_risk,
            needs_confirmation,
            affected_count: plan.affected_count,
            before: plan.before,
            after: plan.after,
            diff: plan.diff,
            warnings: plan.warnings,
            collisions: plan.collisions,
            base_state_hash,
            spoken_summary: plan.spoken_summary,
            data: plan.preview_data,
        }))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn execute_command(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(command_id): Path<String>,
    Json(req): Json<CommandExecuteRequest>,
) -> BusinessResult<Json<CommandExecuteResponse>> {
    spawn_blocking(move || {
        let desc = find_descriptor(&command_id)?;
        let source = req
            .source
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("api")
            .to_owned();
        let now = now_ms()?;

        // Fast path for R0 read-only commands on the read pool (never takes writer lock!).
        if desc.risk_tier == RiskTier::R0 {
            let conn = state.read_connection()?;
            let actor = verify_live_principal(&conn, &principal)?;
            authorize_command_actor(&actor, &command_id)?;
            authorize_agent_tier(&actor, RiskTier::R0, false)?;

            let plan = build_command_plan(&conn, &actor, &command_id, &req.input, None, now)?;
            return Ok(Json(CommandExecuteResponse {
                status: "executed".into(),
                command_id,
                risk_tier: RiskTier::R0,
                receipt_id: None,
                audit_id: None,
                replayed: Some(false),
                data: plan.preview_data,
                approval_id: None,
                digest: None,
                base_state_hash: None,
                expires_at: None,
                preview: None,
                spoken_summary: Some(plan.spoken_summary),
                escalated_by_salami: None,
            }));
        }

        // Write & approval-proposing commands run atomically inside BEGIN IMMEDIATE.
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        authorize_command_actor(&actor, &command_id)?;

        let input_hash = sha256_hex(canonical_json(&req.input).as_bytes());
        let idem_key = req
            .idempotency_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        // 1. Atomic idempotency lookup before running side effects or incrementing rate buckets.
        if let Some(key) = &idem_key {
            let existing_receipt: Option<(String, String, String)> = tx
                .prepare_cached(
                    "SELECT receipt_id, payload_hash, result_json
                     FROM command_receipts
                     WHERE actor_user_id=?1 AND command_id=?2 AND idempotency_key=?3",
                )?
                .query_row(params![actor.user_id, command_id, key], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .optional()?;
            if let Some((receipt_id, stored_hash, result_json)) = existing_receipt {
                if stored_hash != input_hash {
                    return Err(BusinessError::conflict(
                        "idempotency_key_conflict",
                        "相同 idempotencyKey 不能用于不同的请求参数",
                    ));
                }
                let data = json_field_or_empty_obj(&result_json);
                return Ok(Json(CommandExecuteResponse {
                    status: "executed".into(),
                    command_id,
                    risk_tier: desc.risk_tier,
                    receipt_id: Some(receipt_id),
                    audit_id: None,
                    replayed: Some(true),
                    data: Some(data),
                    approval_id: None,
                    digest: None,
                    base_state_hash: None,
                    expires_at: None,
                    preview: None,
                    spoken_summary: None,
                    escalated_by_salami: None,
                }));
            }
        }

        // 2. Build canonical plan, compute risk tier + anti-salami check.
        let plan = build_command_plan(
            &tx,
            &actor,
            &command_id,
            &req.input,
            req.expected_revision,
            now,
        )?;
        authorize_agent_tier(&actor, plan.effective_risk, plan.escalated_by_salami)?;

        // 3. R2 / R3 (or salami-escalated R1) ALWAYS return `needs_confirmation` without mutating!
        if matches!(plan.effective_risk, RiskTier::R2 | RiskTier::R3) {
            let preview_payload = json!({
                "affectedCount": plan.affected_count,
                "before": plan.before,
                "after": plan.after,
                "diff": plan.diff,
                "warnings": plan.warnings,
                "collisions": plan.collisions,
                "escalatedBySalami": plan.escalated_by_salami,
            });
            let created = cscap::create_approval_intent(
                &tx,
                &actor,
                &command_id,
                plan.effective_risk.as_str(),
                &source,
                idem_key.as_deref(),
                &input_hash,
                &plan.canonical_plan,
                &plan.base_state_spec,
                &preview_payload,
                &plan.spoken_summary,
                now,
            )?;

            write_audit_log(
                &tx,
                &command_id,
                plan.effective_risk.as_str(),
                &actor,
                &source,
                Some(&created.approval_id),
                None,
                "approval",
                &created.approval_id,
                &plan.spoken_summary,
                &json!({
                    "approvalId": created.approval_id,
                    "planDigest": created.plan_digest,
                    "escalatedBySalami": plan.escalated_by_salami,
                }),
                "needs_confirmation",
                now,
            )?;
            tx.commit()?;

            return Ok(Json(CommandExecuteResponse {
                status: "needs_confirmation".into(),
                command_id,
                risk_tier: plan.effective_risk,
                receipt_id: None,
                audit_id: None,
                replayed: Some(false),
                data: None,
                approval_id: Some(created.approval_id),
                digest: Some(created.plan_digest),
                base_state_hash: Some(created.base_state_hash),
                expires_at: Some(created.expires_at),
                preview: Some(preview_payload),
                spoken_summary: Some(plan.spoken_summary),
                escalated_by_salami: Some(plan.escalated_by_salami),
            }));
        }

        // 4. Bounded R1 write executes atomically with salami bucket update, receipt & audit log.
        let exec = execute_canonical_plan(&tx, &actor, &command_id, &plan.canonical_plan, now)?;

        if let Some(target_key) = &plan.salami_target_key {
            cscap::record_salami_write(&tx, &actor.user_id, &actor.principal, target_key, now)?;
        }

        let receipt_id = format!("rcpt_{}", Uuid::new_v4().simple());
        let stored_idem = idem_key.unwrap_or_else(|| format!("auto:{receipt_id}"));
        let result_json = serde_json::to_string(&exec.data).unwrap_or_else(|_| "{}".into());

        tx.execute(
            "INSERT INTO command_receipts(
                receipt_id, actor_user_id, command_id, idempotency_key,
                payload_hash, approval_id, status, result_json, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, 'executed', ?6, ?7)",
            params![
                receipt_id,
                actor.user_id,
                command_id,
                stored_idem,
                input_hash,
                result_json,
                now,
            ],
        )?;

        let audit_id = write_audit_log(
            &tx,
            &command_id,
            RiskTier::R1.as_str(),
            &actor,
            &source,
            None,
            Some(&receipt_id),
            &exec.target_kind,
            &exec.target_id,
            &exec.summary,
            &exec.diff,
            "executed",
            now,
        )?;

        tx.commit()?;

        Ok(Json(CommandExecuteResponse {
            status: "executed".into(),
            command_id,
            risk_tier: RiskTier::R1,
            receipt_id: Some(receipt_id),
            audit_id: Some(audit_id),
            replayed: Some(false),
            data: Some(exec.data),
            approval_id: None,
            digest: None,
            base_state_hash: None,
            expires_at: None,
            preview: None,
            spoken_summary: Some(plan.spoken_summary),
            escalated_by_salami: Some(false),
        }))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

// --- Thin Ergonomic Read-Only REST Wrappers (delegating to the exact same R0 query functions) ---

fn parse_raw_query_filters(raw: Option<String>) -> Value {
    let mut map = Map::new();
    for (k, v) in form_urlencoded::parse(raw.as_deref().unwrap_or_default().as_bytes()) {
        let key = k.as_ref();
        let val = v.trim();
        if val.is_empty() {
            continue;
        }
        match key {
            "unboundOnly" => {
                if matches!(val, "true" | "1") {
                    map.insert("unboundOnly".into(), json!(true));
                } else if matches!(val, "false" | "0") {
                    map.insert("unboundOnly".into(), json!(false));
                }
            }
            "from" | "to" | "limit" => {
                if let Ok(n) = val.parse::<i64>() {
                    map.insert(key.to_owned(), json!(n));
                }
            }
            "query"
            | "role"
            | "teamId"
            | "tier"
            | "status"
            | "ownerEmployeeId"
            | "expiringBefore"
            | "moduleKey"
            | "coachEmployeeId"
            | "memberId"
            | "serviceId"
            | "assigneeEmployeeId"
            | "priority"
            | "commandId"
            | "actorUserId"
            | "targetKind" => {
                map.insert(key.to_owned(), json!(val));
            }
            _ => {}
        }
    }
    Value::Object(map)
}

async fn run_read_command(
    state: Snapshot,
    principal: RequestPrincipal,
    command_id: &'static str,
    input: Value,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        authorize_command_actor(&actor, command_id)?;
        authorize_agent_tier(&actor, RiskTier::R0, false)?;
        let now = now_ms()?;
        let plan = build_command_plan(&conn, &actor, command_id, &input, None, now)?;
        Ok(Json(plan.preview_data.unwrap_or_else(|| json!({}))))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn rest_describe(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
) -> BusinessResult<Json<Value>> {
    run_read_command(state, principal, "business.describe", json!({})).await
}

pub(crate) async fn rest_employees(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    RawQuery(q): RawQuery,
) -> BusinessResult<Json<Value>> {
    run_read_command(state, principal, "employee.search", parse_raw_query_filters(q)).await
}

pub(crate) async fn rest_members(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    RawQuery(q): RawQuery,
) -> BusinessResult<Json<Value>> {
    run_read_command(state, principal, "member.search", parse_raw_query_filters(q)).await
}

pub(crate) async fn rest_services(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    RawQuery(q): RawQuery,
) -> BusinessResult<Json<Value>> {
    run_read_command(state, principal, "service.list", parse_raw_query_filters(q)).await
}

pub(crate) async fn rest_appointments(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    RawQuery(q): RawQuery,
) -> BusinessResult<Json<Value>> {
    run_read_command(state, principal, "appointment.list", parse_raw_query_filters(q)).await
}

pub(crate) async fn rest_tasks(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    RawQuery(q): RawQuery,
) -> BusinessResult<Json<Value>> {
    run_read_command(state, principal, "task.list", parse_raw_query_filters(q)).await
}

pub(crate) async fn rest_audit(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    RawQuery(q): RawQuery,
) -> BusinessResult<Json<Value>> {
    run_read_command(state, principal, "audit.list", parse_raw_query_filters(q)).await
}
