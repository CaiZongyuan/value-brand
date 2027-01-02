//! Typed Dynamic Business Definition schema, immutable safety boundary validator,
//! field value validation/coercion/classification, and secondary index value extraction.
use std::collections::HashSet;

use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::business::{BusinessError, BusinessResult, template::DEFAULT_DEFINITION_ID};

pub const BUSINESS_WORKSPACE_SPACE_ID: &str = "business_workspace";
pub const MAX_INDEXED_FIELDS_PER_OBJECT: usize = 8;
pub const SYNC_BACKFILL_THRESHOLD: usize = 5_000;
pub const BACKFILL_CHUNK_SIZE: usize = 1_000;
pub const MAX_TYPE_SCAN_SAMPLES: usize = 5;

/// System/security tables and boundary identifiers that metadata patches may NEVER alter.
const PROTECTED_OBJECT_IDS: &[&str] = &[
    "auth",
    "auth_user",
    "auth_session",
    "auth_account",
    "auth_verification",
    "auth_local",
    "auth_agent_tokens",
    "auth_approval_keys",
    "approval_intents",
    "business_audit_log",
    "business_policies",
    "business_role_bindings",
    "command_receipts",
    "salami_rate_buckets",
    "durable_jobs",
    "instance",
    "membership_users",
    "membership_policy",
    "system_accounts",
    "policy_engine",
    "risk_tiers",
    "cscap",
];

/// Fixed core relational business tables (cannot be deleted/archived or moved out of `fixed_core`).
const FIXED_CORE_OBJECT_IDS: &[&str] = &[
    "business_members",
    "members",
    "member",
    "business_employees",
    "employees",
    "employee",
    "business_teams",
    "teams",
    "team",
    "business_services",
    "services",
    "service",
    "business_appointments",
    "appointments",
    "appointment",
    "business_tasks",
    "tasks",
    "task",
];

/// Keys strictly forbidden anywhere inside a dynamic definition patch (immutable safety boundary).
const FORBIDDEN_PATCH_KEYS: &[&str] = &[
    "risktier",
    "risktiers",
    "commandrisktier",
    "commandrisktiers",
    "minrisktier",
    "platformminrisktier",
    "overriderisktier",
    "lowerrisktier",
    "auth",
    "authpolicy",
    "authconfig",
    "authsession",
    "authuser",
    "policyengine",
    "systemaccounts",
    "systemaccount",
    "approvalprotocol",
    "cscap",
    "bypassapproval",
    "bypasscscap",
    "adminbypass",
    "agenttokens",
    "approvalkeys",
    "grantoverride",
    "__proto__",
    "prototype",
    "constructor",
];

/// Patch operation names that explicitly attempt to tamper with security boundaries.
const FORBIDDEN_PATCH_OPS: &[&str] = &[
    "set_risk_tier",
    "update_risk_tier",
    "lower_risk_tier",
    "override_risk_tier",
    "alter_auth",
    "update_auth",
    "set_auth",
    "modify_policy",
    "update_policy",
    "override_policy",
    "modify_system_account",
    "update_system_account",
    "alter_system_account",
    "bypass_cscap",
    "disable_cscap",
];

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalizedLabel {
    #[serde(rename = "zhCN", alias = "zh_cn", default)]
    pub zh_cn: String,
    #[serde(default)]
    pub en: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectStorage {
    #[default]
    DataspaceCollection,
    FixedCore,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubjectScope {
    #[default]
    None,
    Member,
    Employee,
    Team,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DefinitionOrigin {
    Template,
    #[default]
    Custom,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DefinitionStatus {
    #[default]
    Active,
    Archived,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FieldType {
    String,
    Text,
    Boolean,
    Integer,
    Decimal,
    Date,
    Datetime,
    Enum,
    Relation,
    FileRef,
}

impl FieldType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::String => "string",
            Self::Text => "text",
            Self::Boolean => "boolean",
            Self::Integer => "integer",
            Self::Decimal => "decimal",
            Self::Date => "date",
            Self::Datetime => "datetime",
            Self::Enum => "enum",
            Self::Relation => "relation",
            Self::FileRef => "fileRef",
        }
    }

    pub fn is_numeric_index(&self) -> bool {
        matches!(
            self,
            Self::Boolean | Self::Integer | Self::Decimal | Self::Date | Self::Datetime
        )
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelationOnDelete {
    #[default]
    Restrict,
    Nullify,
    CascadeArchive,
}

impl RelationOnDelete {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Restrict => "restrict",
            Self::Nullify => "nullify",
            Self::CascadeArchive => "cascade_archive",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldDef {
    pub universal_id: String,
    pub id: String,
    #[serde(default)]
    pub label: LocalizedLabel,
    #[serde(rename = "type")]
    pub field_type: FieldType,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub indexed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_object: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_delete: Option<RelationOnDelete>,
    #[serde(default)]
    pub origin: DefinitionOrigin,
    #[serde(default)]
    pub status: DefinitionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewKind {
    #[default]
    Table,
    Cards,
    Board,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewScope {
    #[default]
    Enterprise,
    Personal,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewSort {
    pub field: String,
    #[serde(default = "default_sort_dir")]
    pub direction: String,
}

fn default_sort_dir() -> String {
    "desc".into()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewDef {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub universal_id: Option<String>,
    pub id: String,
    pub object_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<LocalizedLabel>,
    #[serde(default)]
    pub kind: ViewKind,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default = "default_empty_obj")]
    pub default_filters: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_sort: Option<ViewSort>,
    #[serde(default)]
    pub scope: ViewScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_user_id: Option<String>,
    #[serde(default)]
    pub origin: DefinitionOrigin,
    #[serde(default)]
    pub status: DefinitionStatus,
}

fn default_empty_obj() -> Value {
    json!({})
}

fn default_space_id() -> String {
    BUSINESS_WORKSPACE_SPACE_ID.into()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectDef {
    pub universal_id: String,
    pub id: String,
    #[serde(default)]
    pub label: LocalizedLabel,
    #[serde(default)]
    pub storage: ObjectStorage,
    #[serde(default)]
    pub subject_scope: SubjectScope,
    #[serde(default)]
    pub origin: DefinitionOrigin,
    #[serde(default)]
    pub status: DefinitionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
    #[serde(default)]
    pub fields: Vec<FieldDef>,
}

impl ObjectDef {
    pub fn find_field(&self, field_id: &str) -> Option<&FieldDef> {
        self.fields.iter().find(|f| f.id == field_id)
    }

    pub fn find_field_mut(&mut self, field_id: &str) -> Option<&mut FieldDef> {
        self.fields.iter_mut().find(|f| f.id == field_id)
    }

    pub fn active_fields(&self) -> impl Iterator<Item = &FieldDef> {
        self.fields
            .iter()
            .filter(|f| f.status == DefinitionStatus::Active)
    }

    pub fn indexed_field_count(&self) -> usize {
        self.active_fields().filter(|f| f.indexed).count()
    }
}

/// Complete dynamic business definition stored in `business_definitions.definition_json`.
/// Backwards-compatible with Phase 1 template install metadata fields.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusinessDefinitionDoc {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template_version: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub roles: Vec<String>,
    #[serde(default)]
    pub member_tiers: Vec<String>,
    #[serde(default)]
    pub service_ids: Vec<String>,
    #[serde(default)]
    pub team_ids: Vec<String>,
    #[serde(default = "default_space_id")]
    pub space_id: String,
    #[serde(default)]
    pub objects: Vec<ObjectDef>,
    #[serde(default)]
    pub views: Vec<ViewDef>,
}

impl Default for BusinessDefinitionDoc {
    fn default() -> Self {
        Self {
            template_id: None,
            template_version: None,
            title: "业务工作区".into(),
            roles: vec!["owner".into(), "manager".into(), "staff".into()],
            member_tiers: vec!["standard".into(), "vip".into()],
            service_ids: vec![],
            team_ids: vec![],
            space_id: BUSINESS_WORKSPACE_SPACE_ID.into(),
            objects: vec![],
            views: vec![],
        }
    }
}

impl BusinessDefinitionDoc {
    pub fn find_object(&self, object_id: &str) -> Option<&ObjectDef> {
        self.objects.iter().find(|o| o.id == object_id)
    }

    pub fn find_object_mut(&mut self, object_id: &str) -> Option<&mut ObjectDef> {
        self.objects.iter_mut().find(|o| o.id == object_id)
    }

    pub fn effective_space_id(&self) -> &str {
        if self.space_id.trim().is_empty() {
            BUSINESS_WORKSPACE_SPACE_ID
        } else {
            self.space_id.as_str()
        }
    }
}

pub fn load_definition(
    conn: &Connection,
    definition_id: &str,
) -> BusinessResult<(i64, BusinessDefinitionDoc)> {
    let def_id = if definition_id.trim().is_empty() {
        DEFAULT_DEFINITION_ID
    } else {
        definition_id.trim()
    };
    let row: Option<(i64, String)> = conn
        .prepare_cached(
            "SELECT current_revision, definition_json
             FROM business_definitions
             WHERE definition_id=?1",
        )?
        .query_row([def_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    match row {
        Some((rev, raw)) => {
            let mut doc: BusinessDefinitionDoc =
                serde_json::from_str(&raw).unwrap_or_else(|_| BusinessDefinitionDoc::default());
            if doc.space_id.trim().is_empty() {
                doc.space_id = BUSINESS_WORKSPACE_SPACE_ID.into();
            }
            Ok((rev, doc))
        }
        None => Ok((0, BusinessDefinitionDoc::default())),
    }
}

pub fn is_valid_schema_identifier(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

pub fn is_valid_universal_id(id: &str) -> bool {
    let trimmed = id.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 160
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
}

pub fn is_protected_object_id(id: &str) -> bool {
    let norm = id.trim().to_ascii_lowercase();
    PROTECTED_OBJECT_IDS.contains(&norm.as_str())
        || norm.starts_with("auth_")
        || norm.starts_with("sqlite_")
        || norm.starts_with("system_")
        || norm.starts_with("cscap_")
}

pub fn is_fixed_core_object_id(id: &str) -> bool {
    let norm = id.trim().to_ascii_lowercase();
    FIXED_CORE_OBJECT_IDS.contains(&norm.as_str())
}

pub fn canonical_target_object(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "member" | "members" | "business_members" => "business_members".into(),
        "employee" | "employees" | "business_employees" => "business_employees".into(),
        "service" | "services" | "business_services" => "business_services".into(),
        "team" | "teams" | "business_teams" => "business_teams".into(),
        "appointment" | "appointments" | "business_appointments" => "business_appointments".into(),
        "task" | "tasks" | "business_tasks" => "business_tasks".into(),
        _ => raw.trim().to_owned(),
    }
}

pub fn is_fixed_core_target(canonical: &str) -> bool {
    matches!(
        canonical,
        "business_members"
            | "business_employees"
            | "business_services"
            | "business_teams"
            | "business_appointments"
            | "business_tasks"
    )
}

/// Immutable safety boundary check (ADR 0027):
/// Strictly rejects any metadata patch attempting to alter system accounts, auth/policy engine,
/// command risk tiers, or lower platform minimum risk levels.
pub fn check_immutable_safety_boundary(raw: &Value) -> BusinessResult<()> {
    inspect_safety_value(raw, 0)
}

fn normalize_key(key: &str) -> String {
    key.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn inspect_safety_value(value: &Value, depth: usize) -> BusinessResult<()> {
    if depth > 24 {
        return Err(BusinessError::bad_request(
            "patch_depth_exceeded",
            "定义补丁嵌套层级过深",
        ));
    }
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                let norm = normalize_key(k);
                if FORBIDDEN_PATCH_KEYS.contains(&norm.as_str())
                    || k == "__proto__"
                    || k == "prototype"
                    || k == "constructor"
                {
                    return Err(BusinessError::forbidden(
                        "immutable_safety_boundary",
                        format!(
                            "拒绝修改平台不可变安全边界字段「{k}」（禁止通过元数据补丁篡改系统账号、认证策略或命令风险等级）"
                        ),
                    ));
                }
                if k == "op"
                    && let Some(op_str) = v.as_str()
                {
                    let op_lower = op_str.trim().to_ascii_lowercase();
                    if FORBIDDEN_PATCH_OPS.contains(&op_lower.as_str())
                        || op_lower.contains("risk_tier")
                        || op_lower.contains("auth")
                        || op_lower.contains("policy")
                        || op_lower.contains("system_account")
                        || op_lower.contains("cscap")
                    {
                        return Err(BusinessError::forbidden(
                            "immutable_safety_boundary",
                            format!("操作「{op_str}」触及不可变安全边界，已被系统硬拦截"),
                        ));
                    }
                }
                if matches!(k.as_str(), "path" | "target" | "table" | "commandId")
                    && let Some(s) = v.as_str()
                {
                    let lower = s.trim().to_ascii_lowercase();
                    if lower.contains("auth")
                        || lower.contains("policy")
                        || lower.contains("risk")
                        || lower.contains("system_account")
                        || lower.contains("approval")
                        || lower.contains("cscap")
                    {
                        return Err(BusinessError::forbidden(
                            "immutable_safety_boundary",
                            format!("目标「{s}」属于受保护的系统安全边界，禁止通过元数据补丁修改"),
                        ));
                    }
                }
                inspect_safety_value(v, depth + 1)?;
            }
        }
        Value::Array(items) => {
            for item in items {
                inspect_safety_value(item, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Validates the entire `BusinessDefinitionDoc` for structural integrity, identifier safety,
/// max 8 indexed fields per object, valid enum options, valid relation targets, and views.
pub fn validate_definition(doc: &BusinessDefinitionDoc) -> BusinessResult<()> {
    let mut object_ids: HashSet<&str> = HashSet::new();
    let mut object_uids: HashSet<&str> = HashSet::new();

    for obj in &doc.objects {
        if !is_valid_schema_identifier(&obj.id) {
            return Err(BusinessError::bad_request(
                "invalid_object_id",
                format!("对象标识「{}」无效，仅允许字母开头及字母数字下划线", obj.id),
            ));
        }
        if is_protected_object_id(&obj.id) {
            return Err(BusinessError::forbidden(
                "immutable_safety_boundary",
                format!("对象标识「{}」属于系统安全保留表，禁止定义或修改", obj.id),
            ));
        }
        if is_fixed_core_object_id(&obj.id) && obj.storage != ObjectStorage::FixedCore {
            return Err(BusinessError::forbidden(
                "immutable_safety_boundary",
                format!("核心业务表「{}」不能脱离 fixed_core 存储层", obj.id),
            ));
        }
        if is_fixed_core_object_id(&obj.id) && obj.status == DefinitionStatus::Archived {
            return Err(BusinessError::forbidden(
                "immutable_safety_boundary",
                format!("核心业务表「{}」不可归档或删除", obj.id),
            ));
        }
        if !is_valid_universal_id(&obj.universal_id) {
            return Err(BusinessError::bad_request(
                "invalid_universal_id",
                format!("对象「{}」缺少有效的 universalId", obj.id),
            ));
        }
        if !object_ids.insert(obj.id.as_str()) {
            return Err(BusinessError::conflict(
                "duplicate_object_id",
                format!("存在重复的对象标识「{}」", obj.id),
            ));
        }
        if !object_uids.insert(obj.universal_id.as_str()) {
            return Err(BusinessError::conflict(
                "duplicate_universal_id",
                format!("存在重复的对象 universalId「{}」", obj.universal_id),
            ));
        }

        let mut field_ids: HashSet<&str> = HashSet::new();
        let mut field_uids: HashSet<&str> = HashSet::new();
        let mut indexed_count = 0usize;

        for field in &obj.fields {
            if !is_valid_schema_identifier(&field.id) || field.id.starts_with('_') {
                return Err(BusinessError::bad_request(
                    "invalid_field_id",
                    format!(
                        "对象「{}」的字段标识「{}」无效（不可以下划线开头）",
                        obj.id, field.id
                    ),
                ));
            }
            if !is_valid_universal_id(&field.universal_id) {
                return Err(BusinessError::bad_request(
                    "invalid_universal_id",
                    format!("字段「{}.{}」缺少有效的 universalId", obj.id, field.id),
                ));
            }
            if !field_ids.insert(field.id.as_str()) {
                return Err(BusinessError::conflict(
                    "duplicate_field_id",
                    format!("对象「{}」存在重复字段「{}」", obj.id, field.id),
                ));
            }
            if !field_uids.insert(field.universal_id.as_str()) {
                return Err(BusinessError::conflict(
                    "duplicate_universal_id",
                    format!(
                        "对象「{}」存在重复字段 universalId「{}」",
                        obj.id, field.universal_id
                    ),
                ));
            }

            if field.status == DefinitionStatus::Active && field.indexed {
                indexed_count += 1;
            }
            if field.field_type == FieldType::Enum {
                let Some(opts) = &field.options else {
                    return Err(BusinessError::bad_request(
                        "invalid_enum_options",
                        format!("枚举字段「{}.{}」必须提供非空 options", obj.id, field.id),
                    ));
                };
                if opts.is_empty() {
                    return Err(BusinessError::bad_request(
                        "invalid_enum_options",
                        format!("枚举字段「{}.{}」的 options 不能为空", obj.id, field.id),
                    ));
                }
                let mut seen_opts = HashSet::new();
                for opt in opts {
                    let t = opt.trim();
                    if t.is_empty() || !seen_opts.insert(t) {
                        return Err(BusinessError::bad_request(
                            "invalid_enum_options",
                            format!("枚举字段「{}.{}」存在空值或重复选项", obj.id, field.id),
                        ));
                    }
                }
            }
            if field.field_type == FieldType::Relation {
                let Some(target) = field
                    .target_object
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return Err(BusinessError::bad_request(
                        "invalid_relation_field",
                        format!("关联字段「{}.{}」必须指定 targetObject", obj.id, field.id),
                    ));
                };
                let canonical = canonical_target_object(target);
                if is_protected_object_id(&canonical) {
                    return Err(BusinessError::forbidden(
                        "immutable_safety_boundary",
                        format!("关联字段不能指向系统受保护表「{target}」"),
                    ));
                }
            }
        }

        if indexed_count > MAX_INDEXED_FIELDS_PER_OBJECT {
            return Err(BusinessError::bad_request(
                "indexed_field_limit_exceeded",
                format!(
                    "对象「{}」的索引字段数 ({indexed_count}) 超过上限 {}",
                    obj.id, MAX_INDEXED_FIELDS_PER_OBJECT
                ),
            ));
        }
    }

    // Second pass: verify every relation targetObject points to a fixed core object or a defined object.
    for obj in &doc.objects {
        for field in &obj.fields {
            if field.field_type == FieldType::Relation
                && field.status == DefinitionStatus::Active
                && let Some(target) = field.target_object.as_deref()
            {
                let canonical = canonical_target_object(target);
                if !is_fixed_core_target(&canonical) && !object_ids.contains(canonical.as_str()) {
                    return Err(BusinessError::bad_request(
                        "unknown_relation_target_object",
                        format!(
                            "关联字段「{}.{}」指向未定义的目标对象「{target}」",
                            obj.id, field.id
                        ),
                    ));
                }
            }
        }
    }

    // Validate views.
    let mut view_keys: HashSet<(String, String)> = HashSet::new();
    for view in &doc.views {
        if !is_valid_schema_identifier(&view.id) {
            return Err(BusinessError::bad_request(
                "invalid_view_id",
                format!("视图标识「{}」无效", view.id),
            ));
        }
        let owner_key = view.owner_user_id.clone().unwrap_or_default();
        if !view_keys.insert((view.id.clone(), owner_key)) {
            return Err(BusinessError::conflict(
                "duplicate_view_id",
                format!("存在重复视图标识「{}」", view.id),
            ));
        }
        let target_canonical = canonical_target_object(&view.object_id);
        let obj_opt = doc.find_object(&view.object_id);
        if obj_opt.is_none() && !is_fixed_core_target(&target_canonical) {
            return Err(BusinessError::bad_request(
                "unknown_view_object",
                format!(
                    "视图「{}」绑定了不存在的对象「{}」",
                    view.id, view.object_id
                ),
            ));
        }
        if let Some(obj) = obj_opt {
            for col in &view.columns {
                let is_builtin = matches!(
                    col.as_str(),
                    "recordId" | "subjectId" | "updatedAt" | "revision"
                );
                if !is_builtin && obj.find_field(col).is_none() {
                    return Err(BusinessError::bad_request(
                        "unknown_view_column",
                        format!(
                            "视图「{}」包含对象「{}」上不存在的列「{col}」",
                            view.id, obj.id
                        ),
                    ));
                }
            }
        }
        if let Some(sort) = &view.default_sort
            && !matches!(sort.direction.as_str(), "asc" | "desc")
        {
            return Err(BusinessError::bad_request(
                "invalid_view_sort",
                "视图排序方向仅支持 asc 或 desc",
            ));
        }
    }

    Ok(())
}

// --- Date/Datetime & Value Validation + Coercion Helpers ---

pub fn parse_date_epoch_ms(raw: &str) -> Option<i64> {
    let d = NaiveDate::parse_from_str(raw.trim(), "%Y-%m-%d").ok()?;
    let dt = d.and_hms_opt(0, 0, 0)?;
    Some(dt.and_utc().timestamp_millis())
}

pub fn parse_datetime_epoch_ms(val: &Value) -> Option<i64> {
    match val {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Value::String(s) => {
            let trimmed = s.trim();
            if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
                return Some(dt.timestamp_millis());
            }
            if let Ok(ndt) = NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%dT%H:%M:%S") {
                return Some(ndt.and_utc().timestamp_millis());
            }
            if let Ok(ndt) = NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S") {
                return Some(ndt.and_utc().timestamp_millis());
            }
            if let Some(ms) = parse_date_epoch_ms(trimmed) {
                return Some(ms);
            }
            trimmed.parse::<i64>().ok()
        }
        _ => None,
    }
}

/// Validates and normalizes a field value for live record writes (`record.create` / `record.update`).
pub fn validate_field_value(field: &FieldDef, value: &Value) -> Result<Value, String> {
    if value.is_null() {
        if field.required {
            return Err(format!("字段「{}」为必填项", field.id));
        }
        return Ok(Value::Null);
    }

    match field.field_type {
        FieldType::String => match value {
            Value::String(s) => {
                if s.len() > 1024 {
                    return Err(format!("字段「{}」长度不能超过 1024 字符", field.id));
                }
                Ok(Value::String(s.clone()))
            }
            _ => Err(format!("字段「{}」必须是字符串", field.id)),
        },
        FieldType::Text => match value {
            Value::String(s) => {
                if s.len() > 65_536 {
                    return Err(format!("字段「{}」长度不能超过 65536 字符", field.id));
                }
                Ok(Value::String(s.clone()))
            }
            _ => Err(format!("字段「{}」必须是文本字符串", field.id)),
        },
        FieldType::Boolean => match value {
            Value::Bool(b) => Ok(Value::Bool(*b)),
            _ => Err(format!("字段「{}」必须是布尔值", field.id)),
        },
        FieldType::Integer => match value {
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    Ok(json!(i))
                } else {
                    Err(format!("字段「{}」必须是整数", field.id))
                }
            }
            _ => Err(format!("字段「{}」必须是整数", field.id)),
        },
        FieldType::Decimal => match value {
            Value::Number(n) => {
                if let Some(f) = n.as_f64()
                    && f.is_finite()
                {
                    Ok(json!(f))
                } else {
                    Err(format!("字段「{}」必须是有限小数", field.id))
                }
            }
            _ => Err(format!("字段「{}」必须是数字", field.id)),
        },
        FieldType::Date => match value {
            Value::String(s) => {
                let t = s.trim();
                if parse_date_epoch_ms(t).is_some() {
                    Ok(Value::String(t.to_owned()))
                } else {
                    Err(format!("字段「{}」必须是 YYYY-MM-DD 日期格式", field.id))
                }
            }
            _ => Err(format!("字段「{}」必须是 YYYY-MM-DD 日期字符串", field.id)),
        },
        FieldType::Datetime => {
            if let Some(ms) = parse_datetime_epoch_ms(value) {
                match value {
                    Value::String(s) => Ok(Value::String(s.trim().to_owned())),
                    Value::Number(_) => {
                        let iso = DateTime::<Utc>::from_timestamp_millis(ms)
                            .map(|d| d.to_rfc3339())
                            .unwrap_or_else(|| ms.to_string());
                        Ok(Value::String(iso))
                    }
                    _ => unreachable!(),
                }
            } else {
                Err(format!(
                    "字段「{}」必须是 ISO-8601 时间戳或毫秒数",
                    field.id
                ))
            }
        }
        FieldType::Enum => match value {
            Value::String(s) => {
                let allowed = field.options.as_deref().unwrap_or(&[]);
                if allowed.iter().any(|opt| opt == s) {
                    Ok(Value::String(s.clone()))
                } else {
                    Err(format!(
                        "字段「{}」的值「{s}」不在允许选项 {:?} 中",
                        field.id, allowed
                    ))
                }
            }
            _ => Err(format!("枚举字段「{}」必须是字符串", field.id)),
        },
        FieldType::Relation => match value {
            Value::String(s) => {
                let t = s.trim();
                if t.is_empty() || t.len() > 256 {
                    return Err(format!("关联字段「{}」目标 ID 无效", field.id));
                }
                Ok(Value::String(t.to_owned()))
            }
            _ => Err(format!("关联字段「{}」必须是目标记录 ID 字符串", field.id)),
        },
        FieldType::FileRef => match value {
            Value::String(s) if !s.trim().is_empty() && s.len() <= 256 => {
                Ok(Value::String(s.trim().to_owned()))
            }
            Value::Object(map) => {
                let has_file_id = map
                    .get("fileId")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                if has_file_id {
                    Ok(Value::Object(map.clone()))
                } else {
                    Err(format!("文件字段「{}」对象必须包含非空 fileId", field.id))
                }
            }
            _ => Err(format!(
                "文件字段「{}」必须是文件 ID 或包含 fileId 的对象",
                field.id
            )),
        },
    }
}

/// Classification outcome when scanning/converting existing values during a schema type change.
#[derive(Clone, Debug, PartialEq)]
pub enum ConversionOutcome {
    Null,
    Lossless(Value),
    Lossy { converted: Value, reason: String },
    ParseError { reason: String },
}

pub fn classify_and_convert_value(old_val: &Value, target: &FieldDef) -> ConversionOutcome {
    if old_val.is_null() {
        return ConversionOutcome::Null;
    }

    match target.field_type {
        FieldType::String => match old_val {
            Value::String(s) => {
                if s.len() <= 1024 {
                    ConversionOutcome::Lossless(Value::String(s.clone()))
                } else {
                    let truncated: String = s.chars().take(1024).collect();
                    ConversionOutcome::Lossy {
                        converted: Value::String(truncated),
                        reason: "truncated_to_1024".into(),
                    }
                }
            }
            Value::Number(n) => ConversionOutcome::Lossless(Value::String(n.to_string())),
            Value::Bool(b) => ConversionOutcome::Lossless(Value::String(b.to_string())),
            other => ConversionOutcome::Lossy {
                converted: Value::String(other.to_string()),
                reason: "json_stringified".into(),
            },
        },
        FieldType::Text => match old_val {
            Value::String(s) => ConversionOutcome::Lossless(Value::String(s.clone())),
            Value::Number(n) => ConversionOutcome::Lossless(Value::String(n.to_string())),
            Value::Bool(b) => ConversionOutcome::Lossless(Value::String(b.to_string())),
            other => ConversionOutcome::Lossy {
                converted: Value::String(other.to_string()),
                reason: "json_stringified".into(),
            },
        },
        FieldType::Boolean => match old_val {
            Value::Bool(b) => ConversionOutcome::Lossless(Value::Bool(*b)),
            Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
                "true" | "1" | "yes" => ConversionOutcome::Lossless(Value::Bool(true)),
                "false" | "0" | "no" => ConversionOutcome::Lossless(Value::Bool(false)),
                _ => ConversionOutcome::ParseError {
                    reason: format!("cannot_parse_boolean:{s}"),
                },
            },
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    if i == 0 || i == 1 {
                        ConversionOutcome::Lossy {
                            converted: Value::Bool(i == 1),
                            reason: "numeric_to_boolean".into(),
                        }
                    } else {
                        ConversionOutcome::ParseError {
                            reason: format!("non_binary_integer:{i}"),
                        }
                    }
                } else {
                    ConversionOutcome::ParseError {
                        reason: "float_to_boolean".into(),
                    }
                }
            }
            _ => ConversionOutcome::ParseError {
                reason: "unsupported_to_boolean".into(),
            },
        },
        FieldType::Integer => match old_val {
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    ConversionOutcome::Lossless(json!(i))
                } else if let Some(f) = n.as_f64() {
                    if !f.is_finite() {
                        ConversionOutcome::ParseError {
                            reason: "non_finite_number".into(),
                        }
                    } else if f.fract() == 0.0 {
                        ConversionOutcome::Lossless(json!(f as i64))
                    } else {
                        ConversionOutcome::Lossy {
                            converted: json!(f.trunc() as i64),
                            reason: "decimal_fraction_truncated".into(),
                        }
                    }
                } else {
                    ConversionOutcome::ParseError {
                        reason: "invalid_number".into(),
                    }
                }
            }
            Value::String(s) => {
                let t = s.trim();
                if let Ok(i) = t.parse::<i64>() {
                    ConversionOutcome::Lossless(json!(i))
                } else if let Ok(f) = t.parse::<f64>()
                    && f.is_finite()
                {
                    if f.fract() == 0.0 {
                        ConversionOutcome::Lossless(json!(f as i64))
                    } else {
                        ConversionOutcome::Lossy {
                            converted: json!(f.trunc() as i64),
                            reason: "decimal_string_truncated".into(),
                        }
                    }
                } else {
                    ConversionOutcome::ParseError {
                        reason: format!("cannot_parse_integer:{t}"),
                    }
                }
            }
            Value::Bool(b) => ConversionOutcome::Lossy {
                converted: json!(if *b { 1 } else { 0 }),
                reason: "boolean_to_integer".into(),
            },
            _ => ConversionOutcome::ParseError {
                reason: "unsupported_to_integer".into(),
            },
        },
        FieldType::Decimal => match old_val {
            Value::Number(n) => {
                if let Some(f) = n.as_f64()
                    && f.is_finite()
                {
                    ConversionOutcome::Lossless(json!(f))
                } else {
                    ConversionOutcome::ParseError {
                        reason: "non_finite_number".into(),
                    }
                }
            }
            Value::String(s) => {
                let t = s.trim();
                if let Ok(f) = t.parse::<f64>()
                    && f.is_finite()
                {
                    ConversionOutcome::Lossless(json!(f))
                } else {
                    ConversionOutcome::ParseError {
                        reason: format!("cannot_parse_decimal:{t}"),
                    }
                }
            }
            Value::Bool(b) => ConversionOutcome::Lossy {
                converted: json!(if *b { 1.0 } else { 0.0 }),
                reason: "boolean_to_decimal".into(),
            },
            _ => ConversionOutcome::ParseError {
                reason: "unsupported_to_decimal".into(),
            },
        },
        FieldType::Date => match old_val {
            Value::String(s) => {
                let t = s.trim();
                if parse_date_epoch_ms(t).is_some() {
                    ConversionOutcome::Lossless(Value::String(t.to_owned()))
                } else if let Some(ms) = parse_datetime_epoch_ms(old_val)
                    && let Some(dt) = DateTime::<Utc>::from_timestamp_millis(ms)
                {
                    ConversionOutcome::Lossy {
                        converted: Value::String(dt.format("%Y-%m-%d").to_string()),
                        reason: "datetime_time_dropped".into(),
                    }
                } else {
                    ConversionOutcome::ParseError {
                        reason: format!("cannot_parse_date:{t}"),
                    }
                }
            }
            Value::Number(n) => {
                if let Some(ms) = n.as_i64()
                    && let Some(dt) = DateTime::<Utc>::from_timestamp_millis(ms)
                {
                    ConversionOutcome::Lossy {
                        converted: Value::String(dt.format("%Y-%m-%d").to_string()),
                        reason: "timestamp_time_dropped".into(),
                    }
                } else {
                    ConversionOutcome::ParseError {
                        reason: "invalid_timestamp_for_date".into(),
                    }
                }
            }
            _ => ConversionOutcome::ParseError {
                reason: "unsupported_to_date".into(),
            },
        },
        FieldType::Datetime => {
            if let Some(ms) = parse_datetime_epoch_ms(old_val)
                && let Some(dt) = DateTime::<Utc>::from_timestamp_millis(ms)
            {
                ConversionOutcome::Lossless(Value::String(dt.to_rfc3339()))
            } else {
                ConversionOutcome::ParseError {
                    reason: "cannot_parse_datetime".into(),
                }
            }
        }
        FieldType::Enum => match old_val {
            Value::String(s) => {
                let allowed = target.options.as_deref().unwrap_or(&[]);
                if allowed.iter().any(|opt| opt == s) {
                    ConversionOutcome::Lossless(Value::String(s.clone()))
                } else {
                    ConversionOutcome::ParseError {
                        reason: format!("value_not_in_enum:{s}"),
                    }
                }
            }
            _ => ConversionOutcome::ParseError {
                reason: "non_string_to_enum".into(),
            },
        },
        FieldType::Relation => match old_val {
            Value::String(s) if !s.trim().is_empty() => {
                ConversionOutcome::Lossless(Value::String(s.trim().to_owned()))
            }
            _ => ConversionOutcome::ParseError {
                reason: "invalid_relation_value".into(),
            },
        },
        FieldType::FileRef => match validate_field_value(target, old_val) {
            Ok(v) => ConversionOutcome::Lossless(v),
            Err(reason) => ConversionOutcome::ParseError { reason },
        },
    }
}

/// Extracts `(val_text, val_num)` for `business_field_index` storage.
/// Returns `None` if the value is `Null` (indicating no index row should exist).
pub fn extract_index_values(
    field: &FieldDef,
    value: &Value,
) -> Option<(Option<String>, Option<f64>)> {
    if value.is_null() {
        return None;
    }
    match field.field_type {
        FieldType::String | FieldType::Text | FieldType::Enum | FieldType::Relation => {
            value.as_str().map(|s| (Some(s.to_owned()), None))
        }
        FieldType::FileRef => match value {
            Value::String(s) => Some((Some(s.clone()), None)),
            Value::Object(map) => map
                .get("fileId")
                .and_then(Value::as_str)
                .map(|s| (Some(s.to_owned()), None)),
            _ => None,
        },
        FieldType::Boolean => value.as_bool().map(|b| {
            (
                Some(if b { "true".into() } else { "false".into() }),
                Some(if b { 1.0 } else { 0.0 }),
            )
        }),
        FieldType::Integer => value
            .as_i64()
            .map(|i| (Some(i.to_string()), Some(i as f64))),
        FieldType::Decimal => value.as_f64().filter(|f| f.is_finite()).map(|f| {
            let text = ryu_js::Buffer::new().format(f).to_owned();
            (Some(text), Some(f))
        }),
        FieldType::Date => value.as_str().map(|s| {
            (
                Some(s.to_owned()),
                parse_date_epoch_ms(s).map(|ms| ms as f64),
            )
        }),
        FieldType::Datetime => {
            let ms = parse_datetime_epoch_ms(value);
            let text = match value {
                Value::String(s) => Some(s.clone()),
                _ => ms
                    .and_then(DateTime::<Utc>::from_timestamp_millis)
                    .map(|d| d.to_rfc3339()),
            };
            Some((text, ms.map(|m| m as f64)))
        }
    }
}

/// Helper to build a clean JSON projection of a record body hiding archived fields and `_raw_history`.
pub fn project_visible_body(
    obj_def: &ObjectDef,
    raw_body: &Value,
    include_archived_fields: bool,
    include_raw_history: bool,
) -> Value {
    let Some(map) = raw_body.as_object() else {
        return raw_body.clone();
    };
    let archived_fields: HashSet<&str> = obj_def
        .fields
        .iter()
        .filter(|f| f.status == DefinitionStatus::Archived)
        .map(|f| f.id.as_str())
        .collect();

    let mut out = Map::with_capacity(map.len());
    for (k, v) in map {
        if k == "_raw_history" && !include_raw_history {
            continue;
        }
        if !include_archived_fields && archived_fields.contains(k.as_str()) {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    Value::Object(out)
}
