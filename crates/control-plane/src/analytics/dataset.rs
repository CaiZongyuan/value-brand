//! Authorized Business Dataset Describe, 5k-Keyset Chunked Pure-Rust `arrow-ipc 54` + Gzip Export,
//! and Live-ACL Streaming Download (ADR 0030).
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, BufWriter, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

use arrow_array::{
    ArrayRef, BooleanArray, Date32Array, Float64Array, Int64Array, RecordBatch, StringArray,
};
use arrow_ipc::writer::StreamWriter;
use arrow_schema::{DataType, Field, Schema};
use axum::{
    Extension, Json,
    body::Body,
    extract::{Path as AxumPath, State},
    http::{HeaderName, HeaderValue, StatusCode, header},
    response::Response,
};
use chrono::NaiveDate;
use flate2::{Compression, write::GzEncoder};
use rusqlite::{
    Connection, OptionalExtension, TransactionBehavior, params, types::Value as SqlValue,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::task::spawn_blocking;
use tokio_util::io::ReaderStream;
use uuid::Uuid;

use super::AnalyticsConfig;
use crate::{
    Snapshot,
    business::{
        BusinessError, BusinessResult, RequestPrincipal, VerifiedActor, now_ms,
        template::DEFAULT_DEFINITION_ID, verify_live_principal,
    },
    business_definition::schema::{
        DefinitionStatus, FieldType, ObjectDef, ObjectStorage, is_protected_object_id,
        load_definition, project_visible_body,
    },
};

pub const KEYSET_CHUNK_SIZE: usize = 5_000;
pub const DEFAULT_ROW_CAP: usize = 50_000;
pub const MAX_ROW_CAP: usize = 100_000;
pub const STREAM_CHUNK_SIZE: usize = 64 * 1024;
pub const DEFAULT_DATASET_TTL_SECS: i64 = 1_800;
pub const MAX_DATASET_TTL_SECS: i64 = 86_400;
pub const DATASET_FORMAT_ARROW_IPC_GZIP: &str = "arrow-ipc-gzip";

const FORBIDDEN_TABLE_PREFIXES: &[&str] = &[
    "auth_",
    "chat_",
    "approval_",
    "salami_",
    "sqlite_",
    "mobile_push_",
    "new_api_",
    "agent_",
    "files_",
    "file_",
    "personal_",
    "community_",
    "membership_",
    "device_",
    "light_",
    "analytics_",
    "knowledge_",
    "kb_",
    "durable_",
    "app_",
    "data_space",
    "speech_",
    "attachment_",
    "business_assistant_",
    "user_",
];

const FORBIDDEN_EXACT_TABLES: &[&str] = &[
    "instance",
    "command_receipts",
    "business_audit_log",
    "business_role_bindings",
    "business_definitions",
    "business_definition_revisions",
    "business_template_installs",
    "business_field_index",
    "business_record_links",
    "business_rules",
    "business_rule_runs",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnalyticsAccessLevel {
    AdminFull,
    StaffMasked,
}

impl AnalyticsAccessLevel {
    pub fn as_mask_label(&self) -> &'static str {
        match self {
            Self::AdminFull => "full",
            Self::StaffMasked => "staff_masked",
        }
    }
}

pub(crate) fn authorize_analytics_actor(
    conn: &Connection,
    actor: &VerifiedActor,
) -> BusinessResult<AnalyticsAccessLevel> {
    if actor.is_admin_or_manager() {
        return Ok(AnalyticsAccessLevel::AdminFull);
    }
    let active_employee: bool = conn
        .prepare_cached(
            "SELECT 1 FROM business_employees WHERE account_id=?1 AND status='active' LIMIT 1",
        )?
        .exists([&actor.user_id])?;
    if active_employee {
        return Ok(AnalyticsAccessLevel::StaffMasked);
    }
    let has_staff_role = actor
        .business_roles
        .iter()
        .any(|r| !matches!(r.as_str(), "member" | "space_member"));
    if has_staff_role {
        return Ok(AnalyticsAccessLevel::StaffMasked);
    }
    Err(BusinessError::forbidden(
        "forbidden_analytics_role",
        "仅管理员、主管或授权员工可访问经营分析数据集导出",
    ))
}

/// Deterministic integer epoch capturing the actor's live auth role & business grant state.
pub(crate) fn compute_actor_grant_epoch(conn: &Connection, user_id: &str) -> BusinessResult<i64> {
    let auth_role: String = conn
        .prepare_cached("SELECT role FROM auth_user WHERE id=?1")?
        .query_row([user_id], |r| r.get(0))
        .optional()?
        .unwrap_or_default();
    let (binding_sum, binding_count): (i64, i64) = conn.query_row(
        "SELECT coalesce(sum(grant_epoch), 0), count(*)
         FROM business_role_bindings
         WHERE subject_kind='user' AND subject_id=?1 AND revoked_at IS NULL",
        [user_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let emp_active: i64 = conn
        .prepare_cached(
            "SELECT coalesce(max(revision), 0) FROM business_employees WHERE account_id=?1 AND status='active'",
        )?
        .query_row([user_id], |r| r.get(0))
        .optional()?
        .unwrap_or(0);
    let role_bit: i64 = if auth_role == "admin" { 1 } else { 0 };
    Ok((role_bit << 48) ^ (binding_sum << 24) ^ (binding_count << 12) ^ emp_active)
}

fn is_forbidden_system_table(table: &str) -> bool {
    let norm = table.trim().to_ascii_lowercase();
    is_protected_object_id(&norm)
        || FORBIDDEN_EXACT_TABLES.contains(&norm.as_str())
        || FORBIDDEN_TABLE_PREFIXES.iter().any(|p| norm.starts_with(p))
}

// ============================================================================
// Column & Table Schema Definitions
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ArrowColType {
    Int64,
    Float64,
    Utf8,
    Boolean,
    Date32,
}

impl ArrowColType {
    pub fn to_arrow_data_type(self) -> DataType {
        match self {
            Self::Int64 => DataType::Int64,
            Self::Float64 => DataType::Float64,
            Self::Utf8 => DataType::Utf8,
            Self::Boolean => DataType::Boolean,
            Self::Date32 => DataType::Date32,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Int64 => "Int64",
            Self::Float64 => "Float64",
            Self::Utf8 => "Utf8",
            Self::Boolean => "Boolean",
            Self::Date32 => "Date32",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetColumnDescriptor {
    pub name: String,
    pub arrow_type: String,
    pub nullable: bool,
    pub masked: bool,
}

#[derive(Clone, Debug)]
struct ColumnSpec {
    name: String,
    col_type: ArrowColType,
    nullable: bool,
    pii_mask: Option<PiiMask>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PiiMask {
    Phone,
    Email,
}

impl ColumnSpec {
    fn plain(name: &str, col_type: ArrowColType, nullable: bool) -> Self {
        Self {
            name: name.to_owned(),
            col_type,
            nullable,
            pii_mask: None,
        }
    }

    fn masked(name: &str, col_type: ArrowColType, nullable: bool, mask: PiiMask) -> Self {
        Self {
            name: name.to_owned(),
            col_type,
            nullable,
            pii_mask: Some(mask),
        }
    }

    fn to_descriptor(&self, access: AnalyticsAccessLevel) -> DatasetColumnDescriptor {
        DatasetColumnDescriptor {
            name: self.name.clone(),
            arrow_type: self.col_type.label().to_owned(),
            nullable: self.nullable,
            masked: access == AnalyticsAccessLevel::StaffMasked && self.pii_mask.is_some(),
        }
    }
}

#[derive(Clone, Debug)]
enum TableSource {
    Core {
        table_name: &'static str,
        pk_column: &'static str,
        label: &'static str,
        columns: Vec<ColumnSpec>,
    },
    Dynamic {
        object_id: String,
        space_id: String,
        label: String,
        object_def: ObjectDef,
        columns: Vec<ColumnSpec>,
    },
}

impl TableSource {
    fn name(&self) -> &str {
        match self {
            Self::Core { table_name, .. } => table_name,
            Self::Dynamic { object_id, .. } => object_id.as_str(),
        }
    }

    fn kind(&self) -> &'static str {
        match self {
            Self::Core { .. } => "core",
            Self::Dynamic { .. } => "dynamic",
        }
    }

    fn label(&self) -> &str {
        match self {
            Self::Core { label, .. } => label,
            Self::Dynamic { label, .. } => label.as_str(),
        }
    }

    fn columns(&self) -> &[ColumnSpec] {
        match self {
            Self::Core { columns, .. } => columns,
            Self::Dynamic { columns, .. } => columns,
        }
    }
}

fn core_table_sources() -> Vec<TableSource> {
    vec![
        TableSource::Core {
            table_name: "business_members",
            pk_column: "member_id",
            label: "会员档案",
            columns: vec![
                ColumnSpec::plain("member_id", ArrowColType::Utf8, false),
                ColumnSpec::plain("account_id", ArrowColType::Utf8, true),
                ColumnSpec::plain("name", ArrowColType::Utf8, false),
                ColumnSpec::masked("phone", ArrowColType::Utf8, false, PiiMask::Phone),
                ColumnSpec::masked("email", ArrowColType::Utf8, false, PiiMask::Email),
                ColumnSpec::plain("tier", ArrowColType::Utf8, false),
                ColumnSpec::plain("status", ArrowColType::Utf8, false),
                ColumnSpec::plain("owner_employee_id", ArrowColType::Utf8, true),
                ColumnSpec::plain("expires_on", ArrowColType::Date32, true),
                ColumnSpec::plain("notes", ArrowColType::Utf8, false),
                ColumnSpec::plain("revision", ArrowColType::Int64, false),
                ColumnSpec::plain("created_at", ArrowColType::Int64, false),
                ColumnSpec::plain("updated_at", ArrowColType::Int64, false),
            ],
        },
        TableSource::Core {
            table_name: "business_employees",
            pk_column: "employee_id",
            label: "员工档案",
            columns: vec![
                ColumnSpec::plain("employee_id", ArrowColType::Utf8, false),
                ColumnSpec::plain("account_id", ArrowColType::Utf8, true),
                ColumnSpec::plain("name", ArrowColType::Utf8, false),
                ColumnSpec::plain("role", ArrowColType::Utf8, false),
                ColumnSpec::plain("team_id", ArrowColType::Utf8, true),
                ColumnSpec::masked("phone", ArrowColType::Utf8, false, PiiMask::Phone),
                ColumnSpec::masked("email", ArrowColType::Utf8, false, PiiMask::Email),
                ColumnSpec::plain("status", ArrowColType::Utf8, false),
                ColumnSpec::plain("revision", ArrowColType::Int64, false),
                ColumnSpec::plain("created_at", ArrowColType::Int64, false),
                ColumnSpec::plain("updated_at", ArrowColType::Int64, false),
            ],
        },
        TableSource::Core {
            table_name: "business_services",
            pk_column: "service_id",
            label: "服务项目",
            columns: vec![
                ColumnSpec::plain("service_id", ArrowColType::Utf8, false),
                ColumnSpec::plain("name", ArrowColType::Utf8, false),
                ColumnSpec::plain("name_en", ArrowColType::Utf8, false),
                ColumnSpec::plain("module_key", ArrowColType::Utf8, false),
                ColumnSpec::plain("description", ArrowColType::Utf8, false),
                ColumnSpec::plain("unit_minutes", ArrowColType::Int64, false),
                ColumnSpec::plain("default_capacity", ArrowColType::Int64, false),
                ColumnSpec::plain("price_cents", ArrowColType::Int64, false),
                ColumnSpec::plain("status", ArrowColType::Utf8, false),
                ColumnSpec::plain("origin", ArrowColType::Utf8, false),
                ColumnSpec::plain("revision", ArrowColType::Int64, false),
                ColumnSpec::plain("created_at", ArrowColType::Int64, false),
                ColumnSpec::plain("updated_at", ArrowColType::Int64, false),
            ],
        },
        TableSource::Core {
            table_name: "business_appointments",
            pk_column: "appointment_id",
            label: "服务预约",
            columns: vec![
                ColumnSpec::plain("appointment_id", ArrowColType::Utf8, false),
                ColumnSpec::plain("service_id", ArrowColType::Utf8, false),
                ColumnSpec::plain("member_id", ArrowColType::Utf8, false),
                ColumnSpec::plain("coach_employee_id", ArrowColType::Utf8, false),
                ColumnSpec::plain("start_at", ArrowColType::Int64, false),
                ColumnSpec::plain("end_at", ArrowColType::Int64, false),
                ColumnSpec::plain("capacity", ArrowColType::Int64, false),
                ColumnSpec::plain("seats_booked", ArrowColType::Int64, false),
                ColumnSpec::plain("status", ArrowColType::Utf8, false),
                ColumnSpec::plain("notes", ArrowColType::Utf8, false),
                ColumnSpec::plain("cancel_reason", ArrowColType::Utf8, true),
                ColumnSpec::plain("revision", ArrowColType::Int64, false),
                ColumnSpec::plain("created_at", ArrowColType::Int64, false),
                ColumnSpec::plain("updated_at", ArrowColType::Int64, false),
            ],
        },
        TableSource::Core {
            table_name: "business_tasks",
            pk_column: "task_id",
            label: "跟进任务",
            columns: vec![
                ColumnSpec::plain("task_id", ArrowColType::Utf8, false),
                ColumnSpec::plain("title", ArrowColType::Utf8, false),
                ColumnSpec::plain("description", ArrowColType::Utf8, false),
                ColumnSpec::plain("status", ArrowColType::Utf8, false),
                ColumnSpec::plain("priority", ArrowColType::Utf8, false),
                ColumnSpec::plain("assignee_employee_id", ArrowColType::Utf8, true),
                ColumnSpec::plain("member_id", ArrowColType::Utf8, true),
                ColumnSpec::plain("due_at", ArrowColType::Int64, true),
                ColumnSpec::plain("completed_at", ArrowColType::Int64, true),
                ColumnSpec::plain("revision", ArrowColType::Int64, false),
                ColumnSpec::plain("created_at", ArrowColType::Int64, false),
                ColumnSpec::plain("updated_at", ArrowColType::Int64, false),
            ],
        },
    ]
}

fn dynamic_table_sources(
    conn: &Connection,
    space_override: Option<&str>,
) -> BusinessResult<Vec<TableSource>> {
    let (_rev, doc) = load_definition(conn, DEFAULT_DEFINITION_ID)?;
    let effective_space = space_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| doc.effective_space_id())
        .to_owned();

    let mut out = Vec::new();
    for obj in &doc.objects {
        if obj.status != DefinitionStatus::Active
            || obj.storage != ObjectStorage::DataspaceCollection
        {
            continue;
        }
        let mut columns = vec![
            ColumnSpec::plain("record_id", ArrowColType::Utf8, false),
            ColumnSpec::plain("subject_id", ArrowColType::Utf8, true),
            ColumnSpec::plain("revision", ArrowColType::Int64, false),
            ColumnSpec::plain("updated_at", ArrowColType::Int64, false),
        ];
        for f in obj.active_fields() {
            if matches!(
                f.id.as_str(),
                "record_id" | "subject_id" | "revision" | "updated_at"
            ) {
                continue;
            }
            let col_type = match f.field_type {
                FieldType::Integer => ArrowColType::Int64,
                FieldType::Decimal => ArrowColType::Float64,
                FieldType::Boolean => ArrowColType::Boolean,
                FieldType::Date => ArrowColType::Date32,
                FieldType::String
                | FieldType::Text
                | FieldType::Datetime
                | FieldType::Enum
                | FieldType::Relation
                | FieldType::FileRef => ArrowColType::Utf8,
            };
            columns.push(ColumnSpec::plain(&f.id, col_type, true));
        }
        let label = if !obj.label.zh_cn.is_empty() {
            obj.label.zh_cn.clone()
        } else if !obj.label.en.is_empty() {
            obj.label.en.clone()
        } else {
            obj.id.clone()
        };
        out.push(TableSource::Dynamic {
            object_id: obj.id.clone(),
            space_id: effective_space.clone(),
            label,
            object_def: obj.clone(),
            columns,
        });
    }
    Ok(out)
}

fn resolve_table_source(
    conn: &Connection,
    requested_table: &str,
    space_override: Option<&str>,
) -> BusinessResult<TableSource> {
    let trimmed = requested_table.trim();
    if trimmed.is_empty() {
        return Err(BusinessError::bad_request(
            "invalid_dataset_table",
            "table 不能为空",
        ));
    }
    let normalized = trimmed.strip_prefix("dynamic:").unwrap_or(trimmed);
    if is_forbidden_system_table(normalized) {
        return Err(BusinessError::forbidden(
            "forbidden_dataset_table",
            format!("禁止导出受保护的系统或敏感数据表: {trimmed}"),
        ));
    }
    if let Some(core) = core_table_sources()
        .into_iter()
        .find(|t| t.name().eq_ignore_ascii_case(normalized))
    {
        return Ok(core);
    }
    if let Some(dyn_src) = dynamic_table_sources(conn, space_override)?
        .into_iter()
        .find(|t| t.name() == normalized)
    {
        return Ok(dyn_src);
    }
    Err(BusinessError::bad_request(
        "unknown_dataset_table",
        format!("未找到可导出的业务表或动态对象: {trimmed}"),
    ))
}

// ============================================================================
// DTOs
// ============================================================================

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetTableDescriptor {
    pub table: String,
    pub label: String,
    pub kind: String,
    pub acl_mask: String,
    pub default_row_cap: usize,
    pub max_row_cap: usize,
    pub columns: Vec<DatasetColumnDescriptor>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetFilter {
    pub column: String,
    pub op: String,
    #[serde(default)]
    pub value: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareDatasetRequest {
    #[serde(alias = "source")]
    pub table: String,
    #[serde(default)]
    pub columns: Option<Vec<String>>,
    #[serde(default)]
    pub filters: Option<Vec<DatasetFilter>>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub space_id: Option<String>,
    #[serde(default)]
    pub ttl_seconds: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetManifest {
    pub dataset_id: String,
    pub table: String,
    pub space_id: String,
    pub as_of_ms: i64,
    pub row_count: i64,
    pub truncated: bool,
    pub schema: Vec<DatasetColumnDescriptor>,
    pub digest: String,
    pub format: String,
    pub byte_size: i64,
    pub expires_at: i64,
    pub created_at: i64,
    pub stream_url: String,
}

// ============================================================================
// Cell Representation, PII Masking & Arrow RecordBatch Encoding
// ============================================================================

#[derive(Clone, Debug)]
enum CellValue {
    Null,
    Int64(i64),
    Float64(f64),
    Utf8(String),
    Boolean(bool),
    Date32(i32),
}

fn mask_phone(phone: &str) -> String {
    let trimmed = phone.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 4 {
        return "****".to_owned();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("***{tail}")
}

fn mask_email(email: &str) -> String {
    let trimmed = email.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some((local, domain)) = trimmed.split_once('@') {
        let prefix = local
            .chars()
            .next()
            .map(|c| c.to_string())
            .unwrap_or_default();
        format!("{prefix}***@{domain}")
    } else {
        "***".to_owned()
    }
}

fn apply_mask(val: CellValue, mask: Option<PiiMask>, access: AnalyticsAccessLevel) -> CellValue {
    if access != AnalyticsAccessLevel::StaffMasked {
        return val;
    }
    match (val, mask) {
        (CellValue::Utf8(s), Some(PiiMask::Phone)) => CellValue::Utf8(mask_phone(&s)),
        (CellValue::Utf8(s), Some(PiiMask::Email)) => CellValue::Utf8(mask_email(&s)),
        (other, _) => other,
    }
}

fn parse_iso_date_days(raw: &str) -> Option<i32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let date_part = if trimmed.len() >= 10 {
        &trimmed[..10]
    } else {
        trimmed
    };
    let parsed = NaiveDate::parse_from_str(date_part, "%Y-%m-%d").ok()?;
    let epoch = NaiveDate::from_ymd_opt(1970, 1, 1)?;
    i32::try_from((parsed - epoch).num_days()).ok()
}

fn sql_value_to_cell(raw: SqlValue, col_type: ArrowColType) -> CellValue {
    match raw {
        SqlValue::Null => CellValue::Null,
        SqlValue::Integer(i) => match col_type {
            ArrowColType::Int64 => CellValue::Int64(i),
            ArrowColType::Float64 => CellValue::Float64(i as f64),
            ArrowColType::Boolean => CellValue::Boolean(i != 0),
            ArrowColType::Utf8 => CellValue::Utf8(i.to_string()),
            ArrowColType::Date32 => CellValue::Date32(i as i32),
        },
        SqlValue::Real(f) => match col_type {
            ArrowColType::Float64 => CellValue::Float64(f),
            ArrowColType::Int64 => CellValue::Int64(f as i64),
            ArrowColType::Boolean => CellValue::Boolean(f != 0.0),
            ArrowColType::Utf8 => CellValue::Utf8(f.to_string()),
            ArrowColType::Date32 => CellValue::Null,
        },
        SqlValue::Text(s) => match col_type {
            ArrowColType::Utf8 => CellValue::Utf8(s),
            ArrowColType::Date32 => parse_iso_date_days(&s)
                .map(CellValue::Date32)
                .unwrap_or(CellValue::Null),
            ArrowColType::Int64 => s
                .trim()
                .parse::<i64>()
                .map(CellValue::Int64)
                .unwrap_or(CellValue::Null),
            ArrowColType::Float64 => s
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|f| f.is_finite())
                .map(CellValue::Float64)
                .unwrap_or(CellValue::Null),
            ArrowColType::Boolean => match s.trim().to_ascii_lowercase().as_str() {
                "true" | "1" | "yes" => CellValue::Boolean(true),
                "false" | "0" | "no" => CellValue::Boolean(false),
                _ => CellValue::Null,
            },
        },
        SqlValue::Blob(b) => match col_type {
            ArrowColType::Utf8 => CellValue::Utf8(hex::encode(b)),
            _ => CellValue::Null,
        },
    }
}

fn json_value_to_cell(raw: Option<&Value>, col_type: ArrowColType) -> CellValue {
    let Some(v) = raw else {
        return CellValue::Null;
    };
    if v.is_null() {
        return CellValue::Null;
    }
    match col_type {
        ArrowColType::Int64 => v
            .as_i64()
            .or_else(|| v.as_f64().map(|f| f as i64))
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
            .map(CellValue::Int64)
            .unwrap_or(CellValue::Null),
        ArrowColType::Float64 => v
            .as_f64()
            .filter(|f| f.is_finite())
            .or_else(|| {
                v.as_str()
                    .and_then(|s| s.trim().parse::<f64>().ok())
                    .filter(|f| f.is_finite())
            })
            .map(CellValue::Float64)
            .unwrap_or(CellValue::Null),
        ArrowColType::Boolean => v
            .as_bool()
            .or_else(|| v.as_i64().map(|i| i != 0))
            .map(CellValue::Boolean)
            .unwrap_or(CellValue::Null),
        ArrowColType::Date32 => v
            .as_str()
            .and_then(parse_iso_date_days)
            .map(CellValue::Date32)
            .unwrap_or(CellValue::Null),
        ArrowColType::Utf8 => match v {
            Value::String(s) => CellValue::Utf8(s.clone()),
            other => CellValue::Utf8(other.to_string()),
        },
    }
}

fn build_record_batch(
    schema: &Arc<Schema>,
    columns: &[ColumnSpec],
    rows: &[Vec<CellValue>],
) -> BusinessResult<RecordBatch> {
    let mut arrays: Vec<ArrayRef> = Vec::with_capacity(columns.len());
    for (col_idx, col) in columns.iter().enumerate() {
        let arr: ArrayRef = match col.col_type {
            ArrowColType::Int64 => {
                let vals: Vec<Option<i64>> = rows
                    .iter()
                    .map(|r| match r[col_idx] {
                        CellValue::Int64(v) => Some(v),
                        _ => None,
                    })
                    .collect();
                Arc::new(Int64Array::from(vals))
            }
            ArrowColType::Float64 => {
                let vals: Vec<Option<f64>> = rows
                    .iter()
                    .map(|r| match r[col_idx] {
                        CellValue::Float64(v) => Some(v),
                        _ => None,
                    })
                    .collect();
                Arc::new(Float64Array::from(vals))
            }
            ArrowColType::Boolean => {
                let vals: Vec<Option<bool>> = rows
                    .iter()
                    .map(|r| match r[col_idx] {
                        CellValue::Boolean(v) => Some(v),
                        _ => None,
                    })
                    .collect();
                Arc::new(BooleanArray::from(vals))
            }
            ArrowColType::Date32 => {
                let vals: Vec<Option<i32>> = rows
                    .iter()
                    .map(|r| match r[col_idx] {
                        CellValue::Date32(v) => Some(v),
                        _ => None,
                    })
                    .collect();
                Arc::new(Date32Array::from(vals))
            }
            ArrowColType::Utf8 => {
                let vals: Vec<Option<&str>> = rows
                    .iter()
                    .map(|r| match &r[col_idx] {
                        CellValue::Utf8(s) => Some(s.as_str()),
                        _ => None,
                    })
                    .collect();
                Arc::new(StringArray::from(vals))
            }
        };
        arrays.push(arr);
    }
    RecordBatch::try_new(schema.clone(), arrays).map_err(|_| BusinessError::internal())
}

// ============================================================================
// Filter Validation & Keyset Chunk Fetching
// ============================================================================

fn validate_filters(filters: &[DatasetFilter], table_columns: &[ColumnSpec]) -> BusinessResult<()> {
    let allowed: HashSet<&str> = table_columns.iter().map(|c| c.name.as_str()).collect();
    for f in filters {
        if !allowed.contains(f.column.as_str()) {
            return Err(BusinessError::bad_request(
                "invalid_filter_column",
                format!("过滤字段不存在于目标表允许列中: {}", f.column),
            ));
        }
        if !matches!(
            f.op.as_str(),
            "eq" | "ne"
                | "gt"
                | "gte"
                | "lt"
                | "lte"
                | "contains"
                | "in"
                | "is_null"
                | "is_not_null"
        ) {
            return Err(BusinessError::bad_request(
                "invalid_filter_op",
                format!("不支持的过滤操作符: {}", f.op),
            ));
        }
        if f.op == "in" && !f.value.is_array() {
            return Err(BusinessError::bad_request(
                "invalid_filter_value",
                "in 过滤条件的值必须为数组",
            ));
        }
    }
    Ok(())
}

fn json_to_sql_param(v: &Value) -> BusinessResult<SqlValue> {
    match v {
        Value::Null => Ok(SqlValue::Null),
        Value::Bool(b) => Ok(SqlValue::Integer(if *b { 1 } else { 0 })),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(SqlValue::Integer(i))
            } else if let Some(f) = n.as_f64() {
                Ok(SqlValue::Real(f))
            } else {
                Err(BusinessError::bad_request(
                    "invalid_filter_value",
                    "无法解析过滤数值",
                ))
            }
        }
        Value::String(s) => Ok(SqlValue::Text(s.clone())),
        _ => Err(BusinessError::bad_request(
            "invalid_filter_value",
            "过滤值仅支持基础标量类型",
        )),
    }
}

fn matches_dynamic_filter(cell: &CellValue, filter: &DatasetFilter) -> bool {
    match filter.op.as_str() {
        "is_null" => matches!(cell, CellValue::Null),
        "is_not_null" => !matches!(cell, CellValue::Null),
        "eq" => match (cell, &filter.value) {
            (CellValue::Utf8(s), Value::String(v)) => s == v,
            (CellValue::Int64(i), Value::Number(n)) => n.as_i64() == Some(*i),
            (CellValue::Float64(f), Value::Number(n)) => n.as_f64() == Some(*f),
            (CellValue::Boolean(b), Value::Bool(v)) => b == v,
            (CellValue::Date32(d), Value::String(v)) => parse_iso_date_days(v) == Some(*d),
            _ => false,
        },
        "ne" => !matches_dynamic_filter(
            cell,
            &DatasetFilter {
                column: filter.column.clone(),
                op: "eq".into(),
                value: filter.value.clone(),
            },
        ),
        "contains" => match (cell, &filter.value) {
            (CellValue::Utf8(s), Value::String(v)) => s.contains(v.as_str()),
            _ => false,
        },
        "in" => match &filter.value {
            Value::Array(items) => items.iter().any(|item| {
                matches_dynamic_filter(
                    cell,
                    &DatasetFilter {
                        column: filter.column.clone(),
                        op: "eq".into(),
                        value: item.clone(),
                    },
                )
            }),
            _ => false,
        },
        "gt" | "gte" | "lt" | "lte" => {
            let cmp = match (cell, &filter.value) {
                (CellValue::Int64(a), Value::Number(n)) => n.as_i64().map(|b| a.cmp(&b)),
                (CellValue::Float64(a), Value::Number(n)) => {
                    n.as_f64().and_then(|b| a.partial_cmp(&b))
                }
                (CellValue::Utf8(a), Value::String(b)) => Some(a.cmp(b)),
                (CellValue::Date32(a), Value::String(b)) => {
                    parse_iso_date_days(b).map(|bd| a.cmp(&bd))
                }
                _ => None,
            };
            matches!(
                (filter.op.as_str(), cmp),
                ("gt", Some(std::cmp::Ordering::Greater))
                    | (
                        "gte",
                        Some(std::cmp::Ordering::Greater | std::cmp::Ordering::Equal)
                    )
                    | ("lt", Some(std::cmp::Ordering::Less))
                    | (
                        "lte",
                        Some(std::cmp::Ordering::Less | std::cmp::Ordering::Equal)
                    )
            )
        }
        _ => false,
    }
}

/// Reads ONE 5k-keyset page from a core business table using an isolated RO connection.
#[allow(clippy::too_many_arguments)]
fn fetch_core_keyset_chunk(
    conn: &Connection,
    table_name: &str,
    pk_column: &str,
    selected_cols: &[ColumnSpec],
    filters: &[DatasetFilter],
    access: AnalyticsAccessLevel,
    last_pk: Option<&str>,
    fetch_limit: usize,
) -> BusinessResult<Vec<(String, Vec<CellValue>)>> {
    // Always select pk_column first for deterministic keyset pagination, followed by requested cols.
    let mut select_parts = Vec::with_capacity(selected_cols.len() + 1);
    select_parts.push(pk_column.to_owned());
    for c in selected_cols {
        select_parts.push(c.name.clone());
    }

    let mut sql = format!(
        "SELECT {} FROM {table_name} WHERE 1=1",
        select_parts.join(", ")
    );
    let mut binds: Vec<SqlValue> = Vec::new();

    for f in filters {
        match f.op.as_str() {
            "is_null" => sql.push_str(&format!(" AND {} IS NULL", f.column)),
            "is_not_null" => sql.push_str(&format!(" AND {} IS NOT NULL", f.column)),
            "eq" => {
                sql.push_str(&format!(" AND {} = ?", f.column));
                binds.push(json_to_sql_param(&f.value)?);
            }
            "ne" => {
                sql.push_str(&format!(" AND {} <> ?", f.column));
                binds.push(json_to_sql_param(&f.value)?);
            }
            "gt" => {
                sql.push_str(&format!(" AND {} > ?", f.column));
                binds.push(json_to_sql_param(&f.value)?);
            }
            "gte" => {
                sql.push_str(&format!(" AND {} >= ?", f.column));
                binds.push(json_to_sql_param(&f.value)?);
            }
            "lt" => {
                sql.push_str(&format!(" AND {} < ?", f.column));
                binds.push(json_to_sql_param(&f.value)?);
            }
            "lte" => {
                sql.push_str(&format!(" AND {} <= ?", f.column));
                binds.push(json_to_sql_param(&f.value)?);
            }
            "contains" => {
                let needle = f.value.as_str().ok_or_else(|| {
                    BusinessError::bad_request("invalid_filter_value", "contains 值必须为字符串")
                })?;
                sql.push_str(&format!(" AND instr({}, ?) > 0", f.column));
                binds.push(SqlValue::Text(needle.to_owned()));
            }
            "in" => {
                let items = f.value.as_array().ok_or_else(|| {
                    BusinessError::bad_request("invalid_filter_value", "in 值必须为数组")
                })?;
                if items.is_empty() {
                    sql.push_str(" AND 1=0");
                } else {
                    sql.push_str(&format!(" AND {} IN (", f.column));
                    for (idx, item) in items.iter().enumerate() {
                        if idx > 0 {
                            sql.push_str(", ");
                        }
                        sql.push('?');
                        binds.push(json_to_sql_param(item)?);
                    }
                    sql.push(')');
                }
            }
            _ => unreachable!("validated above"),
        }
    }

    if let Some(cursor) = last_pk {
        sql.push_str(&format!(" AND {pk_column} > ?"));
        binds.push(SqlValue::Text(cursor.to_owned()));
    }
    sql.push_str(&format!(" ORDER BY {pk_column} ASC LIMIT ?"));
    binds.push(SqlValue::Integer(fetch_limit as i64));

    let mut stmt = conn.prepare(&sql)?;
    let mapped = stmt.query_map(rusqlite::params_from_iter(binds), |row| {
        let pk: String = row.get(0)?;
        let mut cells = Vec::with_capacity(selected_cols.len());
        for (i, col) in selected_cols.iter().enumerate() {
            let raw: SqlValue = row.get(i + 1)?;
            let cell = apply_mask(sql_value_to_cell(raw, col.col_type), col.pii_mask, access);
            cells.push(cell);
        }
        Ok((pk, cells))
    })?;

    let mut out = Vec::with_capacity(fetch_limit.min(KEYSET_CHUNK_SIZE + 1));
    for item in mapped {
        out.push(item?);
    }
    Ok(out)
}

type DynamicKeysetChunk = (Vec<(String, Vec<CellValue>)>, Option<String>, bool);

/// Reads ONE 5k-keyset page from a dynamic business object in `app_records`.
#[allow(clippy::too_many_arguments)]
fn fetch_dynamic_keyset_chunk(
    conn: &Connection,
    space_id: &str,
    object_def: &ObjectDef,
    all_cols: &[ColumnSpec],
    selected_cols: &[ColumnSpec],
    filters: &[DatasetFilter],
    last_pk: Option<&str>,
    fetch_limit: usize,
) -> BusinessResult<DynamicKeysetChunk> {
    let mut sql = String::from(
        "SELECT record_id, subject_id, revision, updated_at, body_json
         FROM app_records
         WHERE space_id = ? AND collection = ? AND deleted_at IS NULL",
    );
    let mut binds: Vec<SqlValue> = vec![
        SqlValue::Text(space_id.to_owned()),
        SqlValue::Text(object_def.id.clone()),
    ];
    if let Some(cursor) = last_pk {
        sql.push_str(" AND record_id > ?");
        binds.push(SqlValue::Text(cursor.to_owned()));
    }
    sql.push_str(" ORDER BY record_id ASC LIMIT ?");
    binds.push(SqlValue::Integer(fetch_limit as i64));

    let mut stmt = conn.prepare(&sql)?;
    let raw_rows: Vec<(String, Option<String>, i64, i64, String)> = stmt
        .query_map(rusqlite::params_from_iter(binds), |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<rusqlite::Result<_>>()?;

    let raw_reached_limit = raw_rows.len() >= fetch_limit;
    let last_scanned_pk = raw_rows.last().map(|r| r.0.clone());

    let col_types: HashMap<&str, ArrowColType> = all_cols
        .iter()
        .map(|c| (c.name.as_str(), c.col_type))
        .collect();

    let mut matched = Vec::with_capacity(raw_rows.len());
    for (record_id, subject_id, revision, updated_at, body_raw) in raw_rows {
        let parsed: Value = serde_json::from_str(&body_raw).unwrap_or_else(|_| json!({}));
        let visible = project_visible_body(object_def, &parsed, false, false);

        let eval_col = |name: &str| -> CellValue {
            match name {
                "record_id" => CellValue::Utf8(record_id.clone()),
                "subject_id" => subject_id
                    .as_ref()
                    .map(|s| CellValue::Utf8(s.clone()))
                    .unwrap_or(CellValue::Null),
                "revision" => CellValue::Int64(revision),
                "updated_at" => CellValue::Int64(updated_at),
                other => {
                    let ct = col_types.get(other).copied().unwrap_or(ArrowColType::Utf8);
                    json_value_to_cell(visible.get(other), ct)
                }
            }
        };

        if !filters.is_empty()
            && !filters
                .iter()
                .all(|f| matches_dynamic_filter(&eval_col(&f.column), f))
        {
            continue;
        }

        let mut cells = Vec::with_capacity(selected_cols.len());
        for col in selected_cols {
            cells.push(eval_col(&col.name));
        }
        matched.push((record_id, cells));
    }

    Ok((matched, last_scanned_pk, raw_reached_limit))
}

// ============================================================================
// Hashing Writer + Temp File Guard
// ============================================================================

struct HashingWriter<W: Write> {
    inner: W,
    hasher: Sha256,
    written: u64,
}

impl<W: Write> HashingWriter<W> {
    fn new(inner: W) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
            written: 0,
        }
    }

    fn finish(mut self) -> io::Result<(W, String, u64)> {
        self.inner.flush()?;
        let digest = hex::encode(self.hasher.finalize());
        Ok((self.inner, digest, self.written))
    }
}

impl<W: Write> Write for HashingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.hasher.update(&buf[..n]);
        self.written += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn ensure_datasets_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(dir)
}

fn open_private_temp_file(path: &Path) -> io::Result<File> {
    let mut opts = fs::OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

// ============================================================================
// HTTP Handlers
// ============================================================================

pub(crate) fn describe_datasets_sync(
    conn: &Connection,
    actor: &VerifiedActor,
) -> BusinessResult<Value> {
    let access = authorize_analytics_actor(conn, actor)?;

    let mut sources = core_table_sources();
    sources.extend(dynamic_table_sources(conn, None)?);

    let tables: Vec<DatasetTableDescriptor> = sources
        .into_iter()
        .map(|src| DatasetTableDescriptor {
            table: src.name().to_owned(),
            label: src.label().to_owned(),
            kind: src.kind().to_owned(),
            acl_mask: access.as_mask_label().to_owned(),
            default_row_cap: DEFAULT_ROW_CAP,
            max_row_cap: MAX_ROW_CAP,
            columns: src
                .columns()
                .iter()
                .map(|c| c.to_descriptor(access))
                .collect(),
        })
        .collect();

    Ok(json!({
        "aclMask": access.as_mask_label(),
        "format": DATASET_FORMAT_ARROW_IPC_GZIP,
        "keysetChunkSize": KEYSET_CHUNK_SIZE,
        "defaultRowCap": DEFAULT_ROW_CAP,
        "maxRowCap": MAX_ROW_CAP,
        "tables": tables,
    }))
}

const FORBIDDEN_READONLY_KEYWORDS: &[&str] = &[
    "pragma",
    "attach",
    "detach",
    "insert",
    "update",
    "delete",
    "drop",
    "alter",
    "create",
    "replace",
    "vacuum",
    "reindex",
    "savepoint",
    "release",
    "begin",
    "commit",
    "rollback",
    "trigger",
    "explain",
    "load_extension",
    "sqlite_master",
    "sqlite_schema",
    "sqlite_temp_master",
    "sqlite_temp_schema",
];

fn extract_sql_tokens(sql: &str) -> BusinessResult<Vec<String>> {
    let bytes = sql.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        // Reject SQL comments outright so forbidden tables/keywords cannot be smuggled.
        if b == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            return Err(BusinessError::bad_request(
                "invalid_readonly_sql",
                "只读 SQL 不允许包含行注释 (--)",
            ));
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            return Err(BusinessError::bad_request(
                "invalid_readonly_sql",
                "只读 SQL 不允许包含块注释 (/* */)",
            ));
        }
        // Skip single-quoted string literals safely (handling escaped '').
        if b == b'\'' {
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        // Double-quoted, backtick-quoted, or bracket-quoted identifiers must still be inspected!
        if b == b'"' || b == b'`' || b == b'[' {
            let close = if b == b'[' { b']' } else { b };
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i] != close {
                i += 1;
            }
            let ident = sql[start..i].trim();
            if !ident.is_empty() {
                tokens.push(ident.to_ascii_lowercase());
            }
            if i < bytes.len() {
                i += 1;
            }
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            tokens.push(sql[start..i].to_ascii_lowercase());
            continue;
        }
        i += 1;
    }
    Ok(tokens)
}

fn validate_readonly_sql(raw: &str) -> BusinessResult<String> {
    let cleaned = raw
        .trim()
        .trim_end_matches(|c: char| c.is_whitespace() || c == ';')
        .trim();
    if cleaned.is_empty() {
        return Err(BusinessError::bad_request(
            "invalid_readonly_sql",
            "SQL 查询语句不能为空",
        ));
    }
    if cleaned.len() > 8_192 || cleaned.contains('\0') {
        return Err(BusinessError::bad_request(
            "invalid_readonly_sql",
            "SQL 查询语句超出允许长度或包含非法字符",
        ));
    }
    if cleaned.contains(';') {
        return Err(BusinessError::bad_request(
            "invalid_readonly_sql",
            "仅允许执行单条只读 SQL 语句，禁止包含多条语句分号",
        ));
    }

    let tokens = extract_sql_tokens(cleaned)?;
    let Some(first) = tokens.first() else {
        return Err(BusinessError::bad_request(
            "invalid_readonly_sql",
            "无法解析 SQL 查询语句",
        ));
    };
    if first != "select" && first != "with" {
        return Err(BusinessError::bad_request(
            "invalid_readonly_sql",
            "只读分析查询必须以 SELECT 或 WITH 开头",
        ));
    }

    for tok in &tokens {
        if FORBIDDEN_READONLY_KEYWORDS.contains(&tok.as_str()) {
            return Err(BusinessError::forbidden(
                "forbidden_readonly_sql",
                format!("只读分析查询禁止使用关键字或系统对象: {tok}"),
            ));
        }
        if is_forbidden_system_table(tok) {
            return Err(BusinessError::forbidden(
                "forbidden_sql_table",
                format!("只读分析查询禁止访问受保护的系统或敏感数据表: {tok}"),
            ));
        }
    }

    Ok(cleaned.to_owned())
}

fn infer_pii_mask_for_column(col_name: &str) -> Option<PiiMask> {
    let lower = col_name.to_ascii_lowercase();
    if lower == "phone" || lower.ends_with("_phone") || lower == "mobile" {
        Some(PiiMask::Phone)
    } else if lower == "email" || lower.ends_with("_email") {
        Some(PiiMask::Email)
    } else {
        None
    }
}

pub(crate) fn run_readonly_sql_sync(
    state: &Snapshot,
    actor: &VerifiedActor,
    sql: &str,
    max_rows: usize,
) -> BusinessResult<Value> {
    let cleaned_sql = validate_readonly_sql(sql)?;
    let conn = state.read_connection()?;
    let access = authorize_analytics_actor(&conn, actor)?;

    let limit = max_rows.clamp(1, 200);
    let mut stmt = conn.prepare(&cleaned_sql).map_err(|err| {
        BusinessError::bad_request(
            "sql_prepare_error",
            format!("只读 SQL 语法或表名校验失败: {err}"),
        )
    })?;

    let col_count = stmt.column_count();
    let col_names: Vec<String> = stmt.column_names().map(str::to_owned).collect();
    let mut col_types: Vec<String> = vec![String::new(); col_count];
    let col_masks: Vec<Option<PiiMask>> = col_names
        .iter()
        .map(|name| infer_pii_mask_for_column(name))
        .collect();

    let mut rows_iter = stmt.query([]).map_err(|err| {
        BusinessError::bad_request("sql_execution_error", format!("只读 SQL 执行失败: {err}"))
    })?;

    let mut out_rows: Vec<Value> = Vec::new();
    let mut truncated = false;
    while let Some(row) = rows_iter.next().map_err(|err| {
        BusinessError::bad_request("sql_execution_error", format!("只读 SQL 读取失败: {err}"))
    })? {
        if out_rows.len() >= limit {
            truncated = true;
            break;
        }
        let mut obj = serde_json::Map::with_capacity(col_count);
        for i in 0..col_count {
            let val_ref = row.get_ref(i).map_err(|err| {
                BusinessError::bad_request("sql_execution_error", format!("读取列值失败: {err}"))
            })?;
            let (json_val, inferred_ty) = match val_ref {
                rusqlite::types::ValueRef::Null => (Value::Null, ""),
                rusqlite::types::ValueRef::Integer(n) => (json!(n), "INTEGER"),
                rusqlite::types::ValueRef::Real(f) => {
                    if f.is_finite() {
                        (json!(f), "REAL")
                    } else {
                        (Value::Null, "REAL")
                    }
                }
                rusqlite::types::ValueRef::Text(bytes) => {
                    let raw = String::from_utf8_lossy(bytes).into_owned();
                    let masked = if access == AnalyticsAccessLevel::StaffMasked {
                        match col_masks[i] {
                            Some(PiiMask::Phone) => mask_phone(&raw),
                            Some(PiiMask::Email) => mask_email(&raw),
                            None => raw,
                        }
                    } else {
                        raw
                    };
                    (Value::String(masked), "TEXT")
                }
                rusqlite::types::ValueRef::Blob(b) => (Value::String(hex::encode(b)), "BLOB"),
            };
            if col_types[i].is_empty() && !inferred_ty.is_empty() {
                col_types[i] = inferred_ty.to_owned();
            }
            obj.insert(col_names[i].clone(), json_val);
        }
        out_rows.push(Value::Object(obj));
    }

    let columns: Vec<Value> = col_names
        .into_iter()
        .zip(col_types)
        .map(|(name, ty)| {
            json!({
                "name": name,
                "type": if ty.is_empty() { "TEXT".to_owned() } else { ty },
            })
        })
        .collect();
    let row_count = out_rows.len();

    Ok(json!({
        "columns": columns,
        "rows": out_rows,
        "rowCount": row_count,
        "truncated": truncated,
        "sql": cleaned_sql,
    }))
}

pub(crate) async fn describe_datasets(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let value = describe_datasets_sync(&conn, &actor)?;
        Ok(Json(value))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn prepare_dataset(
    State(state): State<Snapshot>,
    Extension(config): Extension<AnalyticsConfig>,
    principal: RequestPrincipal,
    Json(req): Json<PrepareDatasetRequest>,
) -> BusinessResult<Json<DatasetManifest>> {
    spawn_blocking(move || {
        let row_cap = req.limit.unwrap_or(DEFAULT_ROW_CAP);
        if row_cap == 0 || row_cap > MAX_ROW_CAP {
            return Err(BusinessError::bad_request(
                "invalid_row_cap",
                format!("limit 必须在 1 到 {MAX_ROW_CAP} 之间"),
            ));
        }
        let ttl_secs = req.ttl_seconds.unwrap_or(DEFAULT_DATASET_TTL_SECS);
        if !(1..=MAX_DATASET_TTL_SECS).contains(&ttl_secs) {
            return Err(BusinessError::bad_request(
                "invalid_ttl",
                "ttlSeconds 必须在 1 到 86400 秒之间",
            ));
        }

        // Step 1: Verify actor, ACL, resolve table & schema using a short-lived RO connection.
        let (actor, access, grant_epoch, table_source, selected_cols, filters, space_id) = {
            let conn = state.read_connection()?;
            let actor = verify_live_principal(&conn, &principal)?;
            // Reject sensitive/system tables explicitly even before role resolution.
            let raw_norm = req
                .table
                .trim()
                .strip_prefix("dynamic:")
                .unwrap_or(req.table.trim());
            if is_forbidden_system_table(raw_norm) {
                return Err(BusinessError::forbidden(
                    "forbidden_dataset_table",
                    format!("禁止导出受保护的系统或敏感数据表: {}", req.table),
                ));
            }
            let access = authorize_analytics_actor(&conn, &actor)?;
            let grant_epoch = compute_actor_grant_epoch(&conn, &actor.user_id)?;
            let table_source = resolve_table_source(&conn, &req.table, req.space_id.as_deref())?;

            let all_cols = table_source.columns();
            let selected_cols: Vec<ColumnSpec> = match req.columns.as_deref() {
                Some(requested) if !requested.is_empty() => {
                    let mut out = Vec::with_capacity(requested.len());
                    let mut seen = HashSet::new();
                    for name in requested {
                        let Some(spec) = all_cols.iter().find(|c| c.name == *name) else {
                            return Err(BusinessError::bad_request(
                                "unknown_dataset_column",
                                format!("列不存在或未授权: {name}"),
                            ));
                        };
                        if seen.insert(spec.name.clone()) {
                            out.push(spec.clone());
                        }
                    }
                    out
                }
                _ => all_cols.to_vec(),
            };

            let filters = req.filters.clone().unwrap_or_default();
            validate_filters(&filters, all_cols)?;

            let space_id = match &table_source {
                TableSource::Dynamic { space_id, .. } => space_id.clone(),
                TableSource::Core { .. } => req
                    .space_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("business_workspace")
                    .to_owned(),
            };

            (
                actor,
                access,
                grant_epoch,
                table_source,
                selected_cols,
                filters,
                space_id,
            )
        }; // <-- RO connection released before file creation & chunk loop!

        // Step 2: Prepare scoped temp file & Arrow IPC + Gzip stream writer.
        let dataset_id = format!("ds_{}", Uuid::new_v4().simple());
        let file_name = format!("{dataset_id}.arrow.gz");
        let tmp_name = format!("{dataset_id}.arrow.gz.tmp");
        ensure_datasets_dir(&config.datasets_dir).map_err(|_| BusinessError::internal())?;
        let tmp_path = config.datasets_dir.join(&tmp_name);
        let final_path = config.datasets_dir.join(&file_name);
        let mut temp_guard = TempFileGuard::new(tmp_path.clone());

        let arrow_fields: Vec<Field> = selected_cols
            .iter()
            .map(|c| {
                // Keep nullable=true in Arrow schema if dynamic or nullable so nulls never fail encoding.
                Field::new(&c.name, c.col_type.to_arrow_data_type(), c.nullable)
            })
            .collect();
        let arrow_schema = Arc::new(Schema::new(arrow_fields));
        let schema_descriptors: Vec<DatasetColumnDescriptor> = selected_cols
            .iter()
            .map(|c| c.to_descriptor(access))
            .collect();

        let as_of_ms = now_ms()?;
        let out_file = open_private_temp_file(&tmp_path).map_err(|_| BusinessError::internal())?;
        let hashing_writer = HashingWriter::new(BufWriter::with_capacity(64 * 1024, out_file));
        let gz_encoder = GzEncoder::new(hashing_writer, Compression::fast());
        let mut ipc_writer = StreamWriter::try_new(gz_encoder, &arrow_schema)
            .map_err(|_| BusinessError::internal())?;

        // Step 3: 5,000-row keyset chunked scan — releases RO connection between every chunk
        // so SQLite WAL passive checkpointing is NEVER starved!
        let mut total_rows: usize = 0;
        let mut truncated = false;
        let mut last_pk: Option<String> = None;

        match &table_source {
            TableSource::Core {
                table_name,
                pk_column,
                ..
            } => loop {
                let remaining = row_cap.saturating_sub(total_rows);
                if remaining == 0 {
                    break;
                }
                let batch_target = remaining.min(KEYSET_CHUNK_SIZE);
                let fetch_limit = batch_target + 1;

                let mut chunk = {
                    let ro_conn = state.read_connection()?;
                    fetch_core_keyset_chunk(
                        &ro_conn,
                        table_name,
                        pk_column,
                        &selected_cols,
                        &filters,
                        access,
                        last_pk.as_deref(),
                        fetch_limit,
                    )?
                }; // <-- RO connection dropped here before Arrow encoding/gzipping!

                let has_more = chunk.len() > batch_target;
                if has_more {
                    chunk.truncate(batch_target);
                }

                if !chunk.is_empty() {
                    last_pk = Some(chunk.last().unwrap().0.clone());
                    let rows_only: Vec<Vec<CellValue>> =
                        chunk.into_iter().map(|(_, cells)| cells).collect();
                    let count = rows_only.len();
                    let batch = build_record_batch(&arrow_schema, &selected_cols, &rows_only)?;
                    ipc_writer
                        .write(&batch)
                        .map_err(|_| BusinessError::internal())?;
                    total_rows += count;
                }

                if total_rows >= row_cap {
                    if has_more {
                        truncated = true;
                    }
                    break;
                }
                if !has_more {
                    break;
                }
            },
            TableSource::Dynamic {
                space_id: dyn_space,
                object_def,
                columns: all_cols,
                ..
            } => {
                let mut buffered: Vec<Vec<CellValue>> = Vec::new();
                loop {
                    let (matched, scanned_last_pk, raw_reached_limit) = {
                        let ro_conn = state.read_connection()?;
                        fetch_dynamic_keyset_chunk(
                            &ro_conn,
                            dyn_space,
                            object_def,
                            all_cols,
                            &selected_cols,
                            &filters,
                            last_pk.as_deref(),
                            KEYSET_CHUNK_SIZE,
                        )?
                    }; // <-- RO connection released between every 5k scan!

                    if let Some(pk) = scanned_last_pk {
                        last_pk = Some(pk);
                    }

                    for (_, cells) in matched {
                        if total_rows + buffered.len() >= row_cap {
                            truncated = true;
                            break;
                        }
                        buffered.push(cells);
                        if buffered.len() >= KEYSET_CHUNK_SIZE {
                            let batch =
                                build_record_batch(&arrow_schema, &selected_cols, &buffered)?;
                            ipc_writer
                                .write(&batch)
                                .map_err(|_| BusinessError::internal())?;
                            total_rows += buffered.len();
                            buffered.clear();
                        }
                    }

                    if truncated || !raw_reached_limit {
                        break;
                    }
                }
                if !buffered.is_empty() {
                    let batch = build_record_batch(&arrow_schema, &selected_cols, &buffered)?;
                    ipc_writer
                        .write(&batch)
                        .map_err(|_| BusinessError::internal())?;
                    total_rows += buffered.len();
                }
            }
        }

        // Step 4: Finalize Arrow IPC EOS, Gzip trailer, fsync, and atomic rename.
        ipc_writer.finish().map_err(|_| BusinessError::internal())?;
        let gz_encoder = ipc_writer
            .into_inner()
            .map_err(|_| BusinessError::internal())?;
        let hashing_writer = gz_encoder.finish().map_err(|_| BusinessError::internal())?;
        let (buf_writer, digest, byte_size) = hashing_writer
            .finish()
            .map_err(|_| BusinessError::internal())?;
        let file = buf_writer
            .into_inner()
            .map_err(|_| BusinessError::internal())?;
        file.sync_all().map_err(|_| BusinessError::internal())?;
        drop(file);

        fs::rename(&tmp_path, &final_path).map_err(|_| BusinessError::internal())?;
        temp_guard.disarm();

        // Step 5: Persist manifest row in `analytics_datasets`.
        let created_at = now_ms()?;
        let expires_at = created_at + ttl_secs * 1_000;
        let source_spec_json = serde_json::to_string(&json!({
            "table": table_source.name(),
            "columns": selected_cols.iter().map(|c| &c.name).collect::<Vec<_>>(),
            "filters": filters,
            "limit": row_cap,
            "aclMask": access.as_mask_label(),
        }))
        .unwrap_or_else(|_| "{}".into());
        let schema_json =
            serde_json::to_string(&schema_descriptors).unwrap_or_else(|_| "[]".into());

        {
            let mut conn = state.write_connection()?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "INSERT INTO analytics_datasets(
                    dataset_id, actor_id, space_id, source_spec_json, schema_json,
                    as_of_ms, row_count, truncated, digest, format, file_path,
                    byte_size, grant_epoch, expires_at, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    dataset_id,
                    actor.user_id,
                    space_id,
                    source_spec_json,
                    schema_json,
                    as_of_ms,
                    total_rows as i64,
                    i64::from(truncated),
                    digest,
                    DATASET_FORMAT_ARROW_IPC_GZIP,
                    file_name,
                    byte_size as i64,
                    grant_epoch,
                    expires_at,
                    created_at,
                ],
            )?;
            tx.commit()?;
        }

        let stream_url = format!("/api/analytics/datasets/{dataset_id}/stream");
        Ok(Json(DatasetManifest {
            dataset_id,
            table: table_source.name().to_owned(),
            space_id,
            as_of_ms,
            row_count: total_rows as i64,
            truncated,
            schema: schema_descriptors,
            digest,
            format: DATASET_FORMAT_ARROW_IPC_GZIP.to_owned(),
            byte_size: byte_size as i64,
            expires_at,
            created_at,
            stream_url,
        }))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

struct StoredDatasetMeta {
    actor_id: String,
    row_count: i64,
    truncated: bool,
    digest: String,
    file_path: String,
    byte_size: i64,
    grant_epoch: i64,
    expires_at: i64,
}

pub(crate) async fn stream_dataset(
    State(state): State<Snapshot>,
    Extension(config): Extension<AnalyticsConfig>,
    principal: RequestPrincipal,
    AxumPath(dataset_id): AxumPath<String>,
) -> BusinessResult<Response> {
    let datasets_dir = config.datasets_dir.clone();
    let meta = spawn_blocking(move || -> BusinessResult<StoredDatasetMeta> {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;

        let row: Option<StoredDatasetMeta> = conn
            .prepare_cached(
                "SELECT actor_id, row_count, truncated, digest, file_path, byte_size, grant_epoch, expires_at
                 FROM analytics_datasets
                 WHERE dataset_id=?1",
            )?
            .query_row([&dataset_id], |r| {
                Ok(StoredDatasetMeta {
                    actor_id: r.get(0)?,
                    row_count: r.get(1)?,
                    truncated: r.get::<_, i64>(2)? != 0,
                    digest: r.get(3)?,
                    file_path: r.get(4)?,
                    byte_size: r.get(5)?,
                    grant_epoch: r.get(6)?,
                    expires_at: r.get(7)?,
                })
            })
            .optional()?;
        let Some(meta) = row else {
            return Err(BusinessError::not_found(
                "dataset_not_found",
                "未找到指定的分析数据集",
            ));
        };

        // 1. Strict live actor ownership check!
        if meta.actor_id != actor.user_id {
            return Err(BusinessError::forbidden(
                "forbidden_dataset_owner",
                "禁止跨用户读取其他主体的分析数据集快照",
            ));
        }

        // 2. Live expiry check!
        let now = now_ms()?;
        if meta.expires_at <= now {
            if is_safe_dataset_filename(&meta.file_path) {
                let _ = fs::remove_file(datasets_dir.join(&meta.file_path));
            }
            return Err(BusinessError::gone(
                "dataset_expired",
                "该分析数据集快照已过期，请重新生成",
            ));
        }

        // 3. Re-verify live role & grant_epoch!
        let _access = authorize_analytics_actor(&conn, &actor)?;
        let current_epoch = compute_actor_grant_epoch(&conn, &actor.user_id)?;
        if current_epoch != meta.grant_epoch {
            return Err(BusinessError::forbidden(
                "dataset_grant_changed",
                "当前账号权限已变更，原快照已失效，请重新生成",
            ));
        }

        Ok(meta)
    })
    .await
    .map_err(|_| BusinessError::internal())??;

    if !is_safe_dataset_filename(&meta.file_path) {
        return Err(BusinessError::internal());
    }
    let full_path = config.datasets_dir.join(&meta.file_path);
    let file = tokio::fs::File::open(&full_path).await.map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound {
            BusinessError::gone("dataset_file_missing", "数据集文件已清理，请重新生成")
        } else {
            BusinessError::internal()
        }
    })?;

    let stream = ReaderStream::with_capacity(file, STREAM_CHUNK_SIZE);
    let body = Body::from_stream(stream);

    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/vnd.apache.arrow.stream"),
        )
        .header(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"))
        .header(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        )
        .header(
            header::CONTENT_LENGTH,
            HeaderValue::from_str(&meta.byte_size.to_string())
                .map_err(|_| BusinessError::internal())?,
        )
        .header(
            HeaderName::from_static("x-dataset-digest"),
            HeaderValue::from_str(&meta.digest).map_err(|_| BusinessError::internal())?,
        )
        .header(
            HeaderName::from_static("x-dataset-row-count"),
            HeaderValue::from_str(&meta.row_count.to_string())
                .map_err(|_| BusinessError::internal())?,
        )
        .header(
            HeaderName::from_static("x-dataset-truncated"),
            HeaderValue::from_static(if meta.truncated { "true" } else { "false" }),
        )
        .body(body)
        .map_err(|_| BusinessError::internal())?;
    response
        .headers_mut()
        .insert(header::VARY, HeaderValue::from_static("Authorization"));
    Ok(response)
}

fn is_safe_dataset_filename(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}
