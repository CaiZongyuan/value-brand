//! Non-destructive dynamic definition planning, CSCAP-confirmed apply, lossless `_raw_history`
//! type conversions, rollback planning & execution, R3 hard purge, fenced background index
//! backfills (`business.backfill_field_index`), 3-way template merge, and pure template export.
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::task::spawn_blocking;
use uuid::Uuid;

use super::{
    projections::{ensure_business_space, rebuild_field_index_sync},
    schema::{
        BACKFILL_CHUNK_SIZE, BusinessDefinitionDoc, ConversionOutcome, DefinitionOrigin,
        DefinitionStatus, FieldDef, FieldType, LocalizedLabel, MAX_TYPE_SCAN_SAMPLES, ObjectDef,
        RelationOnDelete, SYNC_BACKFILL_THRESHOLD, SubjectScope, ViewDef, ViewScope,
        check_immutable_safety_boundary, classify_and_convert_value, extract_index_values,
        is_fixed_core_object_id, is_protected_object_id, load_definition, validate_definition,
    },
};
use crate::{
    Snapshot,
    business::{
        BusinessError, BusinessResult, VerifiedActor, canonical_json, cscap,
        json_field_or_empty_obj, sha256_hex, template::DEFAULT_DEFINITION_ID,
    },
    dataspace::SpaceNotifier,
    jobs::{DurableJob, JobError, JobOutcome, assert_fencing_token},
};

pub const BACKFILL_FIELD_INDEX_JOB_ACTION: &str = "business.backfill_field_index";

// ============================================================================
// Typed Patch Operations
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefinitionPatch {
    #[serde(default)]
    pub definition_id: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub expected_base_revision: Option<i64>,
    #[serde(default)]
    pub plan_digest: Option<String>,
    pub ops: Vec<DefinitionPatchOp>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum DefinitionPatchOp {
    AddObject {
        object: ObjectDef,
    },
    #[serde(rename_all = "camelCase")]
    UpdateObject {
        object_id: String,
        #[serde(default)]
        label: Option<LocalizedLabel>,
        #[serde(default)]
        subject_scope: Option<SubjectScope>,
    },
    #[serde(alias = "delete_object", rename_all = "camelCase")]
    ArchiveObject {
        object_id: String,
    },
    #[serde(rename_all = "camelCase")]
    RestoreObject {
        object_id: String,
    },
    #[serde(rename_all = "camelCase")]
    AddField {
        object_id: String,
        field: FieldDef,
    },
    #[serde(rename_all = "camelCase")]
    UpdateField {
        object_id: String,
        field_id: String,
        #[serde(default)]
        label: Option<LocalizedLabel>,
        #[serde(rename = "type", default)]
        field_type: Option<FieldType>,
        #[serde(default)]
        required: Option<bool>,
        #[serde(default)]
        indexed: Option<bool>,
        #[serde(default)]
        options: Option<Vec<String>>,
        #[serde(default)]
        target_object: Option<String>,
        #[serde(default)]
        on_delete: Option<RelationOnDelete>,
    },
    #[serde(alias = "delete_field", rename_all = "camelCase")]
    ArchiveField {
        object_id: String,
        field_id: String,
    },
    #[serde(rename_all = "camelCase")]
    RestoreField {
        object_id: String,
        field_id: String,
    },
    UpsertView {
        view: ViewDef,
    },
    #[serde(alias = "delete_view", rename_all = "camelCase")]
    ArchiveView {
        view_id: String,
    },
}

// ============================================================================
// Planning Structures
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeConversionScan {
    pub object_id: String,
    pub field_id: String,
    pub from_type: FieldType,
    pub to_type: FieldType,
    pub total_records: usize,
    pub lossless: usize,
    pub lossy: usize,
    #[serde(rename = "parse_error")]
    pub parse_error: usize,
    pub null: usize,
    pub sample_failing_record_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundLinkCheck {
    pub object_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field_id: Option<String>,
    pub inbound_link_count: usize,
    pub restrict_link_count: usize,
    pub active_rule_ref_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexBackfillPlan {
    pub object_id: String,
    pub field_id: String,
    pub row_count: usize,
    pub mode: String, // "sync" | "async_job" | "drop"
}

#[derive(Clone, Debug)]
pub struct ComputedDefinitionPlan {
    pub definition_id: String,
    pub base_revision: i64,
    pub next_revision: i64,
    pub plan_digest: String,
    pub rollbackable: bool,
    pub affected_count: usize,
    pub affected_objects: Vec<String>,
    pub before_doc: BusinessDefinitionDoc,
    pub after_doc: BusinessDefinitionDoc,
    pub type_scans: Vec<TypeConversionScan>,
    pub inbound_checks: Vec<InboundLinkCheck>,
    pub index_backfills: Vec<IndexBackfillPlan>,
    pub warnings: Vec<String>,
    pub expires_at: i64,
    pub summary: String,
    pub canonical_plan: Value,
    pub preview_data: Value,
}

type InMemoryApplyPlan = (
    BusinessDefinitionDoc,
    Vec<(String, String, FieldDef, FieldDef)>, // type/enum changes: (obj_id, field_id, old_field, new_field)
    Vec<(String, Option<String>)>,             // archived targets: (obj_id, Option<field_id>)
    Vec<(String, String, bool)>,               // index changes: (obj_id, field_id, needs_rebuild)
    Vec<String>,                               // touched object IDs
);

fn apply_ops_in_memory(
    before: &BusinessDefinitionDoc,
    ops: &[DefinitionPatchOp],
    actor: &VerifiedActor,
    now: i64,
) -> BusinessResult<InMemoryApplyPlan> {
    let mut doc = before.clone();
    let mut type_changes = Vec::new();
    let mut archived_targets = Vec::new();
    let mut index_changes = Vec::new();
    let mut touched_objects: HashSet<String> = HashSet::new();

    for op in ops {
        match op {
            DefinitionPatchOp::AddObject { object } => {
                if is_protected_object_id(&object.id) {
                    return Err(BusinessError::forbidden(
                        "immutable_safety_boundary",
                        format!("禁止创建受保护的系统对象「{}」", object.id),
                    ));
                }
                if doc.find_object(&object.id).is_some() {
                    return Err(BusinessError::conflict(
                        "object_already_exists",
                        format!("对象「{}」已存在", object.id),
                    ));
                }
                let mut new_obj = object.clone();
                if new_obj.label.zh_cn.trim().is_empty() {
                    new_obj.label.zh_cn = new_obj.id.clone();
                }
                for f in &mut new_obj.fields {
                    if f.indexed && f.status == DefinitionStatus::Active {
                        index_changes.push((new_obj.id.clone(), f.id.clone(), true));
                    }
                    if f.field_type == FieldType::Relation && f.on_delete.is_none() {
                        f.on_delete = Some(RelationOnDelete::Restrict);
                    }
                }
                touched_objects.insert(new_obj.id.clone());
                doc.objects.push(new_obj);
            }
            DefinitionPatchOp::UpdateObject {
                object_id,
                label,
                subject_scope,
            } => {
                if is_protected_object_id(object_id) {
                    return Err(BusinessError::forbidden(
                        "immutable_safety_boundary",
                        format!("禁止修改受保护系统对象「{object_id}」"),
                    ));
                }
                let obj = doc.find_object_mut(object_id).ok_or_else(|| {
                    BusinessError::not_found(
                        "object_not_found",
                        format!("对象「{object_id}」不存在"),
                    )
                })?;
                if let Some(l) = label {
                    obj.label = l.clone();
                }
                if let Some(ss) = subject_scope {
                    obj.subject_scope = *ss;
                }
                touched_objects.insert(object_id.clone());
            }
            DefinitionPatchOp::ArchiveObject { object_id } => {
                if is_protected_object_id(object_id) || is_fixed_core_object_id(object_id) {
                    return Err(BusinessError::forbidden(
                        "immutable_safety_boundary",
                        format!("系统或核心对象「{object_id}」不允许归档或删除"),
                    ));
                }
                let obj = doc.find_object_mut(object_id).ok_or_else(|| {
                    BusinessError::not_found(
                        "object_not_found",
                        format!("对象「{object_id}」不存在"),
                    )
                })?;
                obj.status = DefinitionStatus::Archived;
                obj.archived_at = Some(now);
                archived_targets.push((object_id.clone(), None));
                touched_objects.insert(object_id.clone());
            }
            DefinitionPatchOp::RestoreObject { object_id } => {
                let obj = doc.find_object_mut(object_id).ok_or_else(|| {
                    BusinessError::not_found(
                        "object_not_found",
                        format!("对象「{object_id}」不存在"),
                    )
                })?;
                obj.status = DefinitionStatus::Active;
                obj.archived_at = None;
                for f in &obj.fields {
                    if f.status == DefinitionStatus::Active && f.indexed {
                        index_changes.push((object_id.clone(), f.id.clone(), true));
                    }
                }
                touched_objects.insert(object_id.clone());
            }
            DefinitionPatchOp::AddField { object_id, field } => {
                if is_protected_object_id(object_id) {
                    return Err(BusinessError::forbidden(
                        "immutable_safety_boundary",
                        format!("禁止向受保护系统表「{object_id}」添加字段"),
                    ));
                }
                let obj = doc.find_object_mut(object_id).ok_or_else(|| {
                    BusinessError::not_found(
                        "object_not_found",
                        format!("对象「{object_id}」不存在"),
                    )
                })?;
                if obj.find_field(&field.id).is_some() {
                    return Err(BusinessError::conflict(
                        "field_already_exists",
                        format!("对象「{object_id}」已存在字段「{}」", field.id),
                    ));
                }
                let mut new_f = field.clone();
                if new_f.field_type == FieldType::Relation && new_f.on_delete.is_none() {
                    new_f.on_delete = Some(RelationOnDelete::Restrict);
                }
                if new_f.indexed && new_f.status == DefinitionStatus::Active {
                    index_changes.push((object_id.clone(), new_f.id.clone(), true));
                }
                obj.fields.push(new_f);
                touched_objects.insert(object_id.clone());
            }
            DefinitionPatchOp::UpdateField {
                object_id,
                field_id,
                label,
                field_type,
                required,
                indexed,
                options,
                target_object,
                on_delete,
            } => {
                if is_protected_object_id(object_id) {
                    return Err(BusinessError::forbidden(
                        "immutable_safety_boundary",
                        format!("禁止修改受保护系统表「{object_id}」的字段"),
                    ));
                }
                let obj = doc.find_object_mut(object_id).ok_or_else(|| {
                    BusinessError::not_found(
                        "object_not_found",
                        format!("对象「{object_id}」不存在"),
                    )
                })?;
                let field = obj.find_field_mut(field_id).ok_or_else(|| {
                    BusinessError::not_found(
                        "field_not_found",
                        format!("字段「{object_id}.{field_id}」不存在"),
                    )
                })?;
                let old_field = field.clone();
                if let Some(l) = label {
                    field.label = l.clone();
                }
                if let Some(ft) = field_type {
                    field.field_type = *ft;
                }
                if let Some(req) = required {
                    field.required = *req;
                }
                if let Some(idx) = indexed {
                    field.indexed = *idx;
                }
                if let Some(opts) = options {
                    field.options = Some(opts.clone());
                }
                if let Some(target) = target_object {
                    field.target_object = Some(target.clone());
                }
                if let Some(od) = on_delete {
                    field.on_delete = Some(*od);
                }
                if field.field_type == FieldType::Relation && field.on_delete.is_none() {
                    field.on_delete = Some(RelationOnDelete::Restrict);
                }

                let type_changed = old_field.field_type != field.field_type
                    || (field.field_type == FieldType::Enum && old_field.options != field.options);
                if type_changed {
                    type_changes.push((
                        object_id.clone(),
                        field_id.clone(),
                        old_field.clone(),
                        field.clone(),
                    ));
                }
                if !old_field.indexed && field.indexed {
                    index_changes.push((object_id.clone(), field_id.clone(), true));
                } else if old_field.indexed && !field.indexed {
                    index_changes.push((object_id.clone(), field_id.clone(), false));
                } else if field.indexed && type_changed {
                    index_changes.push((object_id.clone(), field_id.clone(), true));
                }
                touched_objects.insert(object_id.clone());
            }
            DefinitionPatchOp::ArchiveField {
                object_id,
                field_id,
            } => {
                if is_protected_object_id(object_id) {
                    return Err(BusinessError::forbidden(
                        "immutable_safety_boundary",
                        format!("禁止归档受保护系统表「{object_id}」的字段"),
                    ));
                }
                let obj = doc.find_object_mut(object_id).ok_or_else(|| {
                    BusinessError::not_found(
                        "object_not_found",
                        format!("对象「{object_id}」不存在"),
                    )
                })?;
                let field = obj.find_field_mut(field_id).ok_or_else(|| {
                    BusinessError::not_found(
                        "field_not_found",
                        format!("字段「{object_id}.{field_id}」不存在"),
                    )
                })?;
                field.status = DefinitionStatus::Archived;
                field.archived_at = Some(now);
                if field.indexed {
                    index_changes.push((object_id.clone(), field_id.clone(), false));
                }
                archived_targets.push((object_id.clone(), Some(field_id.clone())));
                touched_objects.insert(object_id.clone());
            }
            DefinitionPatchOp::RestoreField {
                object_id,
                field_id,
            } => {
                let obj = doc.find_object_mut(object_id).ok_or_else(|| {
                    BusinessError::not_found(
                        "object_not_found",
                        format!("对象「{object_id}」不存在"),
                    )
                })?;
                let field = obj.find_field_mut(field_id).ok_or_else(|| {
                    BusinessError::not_found(
                        "field_not_found",
                        format!("字段「{object_id}.{field_id}」不存在"),
                    )
                })?;
                field.status = DefinitionStatus::Active;
                field.archived_at = None;
                if field.indexed {
                    index_changes.push((object_id.clone(), field_id.clone(), true));
                }
                touched_objects.insert(object_id.clone());
            }
            DefinitionPatchOp::UpsertView { view } => {
                let mut v = view.clone();
                if v.scope == ViewScope::Personal {
                    v.owner_user_id = Some(actor.user_id.clone());
                } else {
                    v.owner_user_id = None;
                }
                if let Some(existing) = doc
                    .views
                    .iter_mut()
                    .find(|x| x.id == v.id && x.owner_user_id == v.owner_user_id)
                {
                    *existing = v;
                } else {
                    doc.views.push(v);
                }
            }
            DefinitionPatchOp::ArchiveView { view_id } => {
                let view = doc
                    .views
                    .iter_mut()
                    .find(|v| v.id == *view_id)
                    .ok_or_else(|| {
                        BusinessError::not_found(
                            "view_not_found",
                            format!("视图「{view_id}」不存在"),
                        )
                    })?;
                view.status = DefinitionStatus::Archived;
            }
        }
    }

    validate_definition(&doc)?;
    let mut touched_vec: Vec<String> = touched_objects.into_iter().collect();
    touched_vec.sort();
    Ok((
        doc,
        type_changes,
        archived_targets,
        index_changes,
        touched_vec,
    ))
}

/// R0 read-only dry-run planner for `definition.plan` and pre-approval calculation for `definition.apply`.
pub(crate) fn plan_definition_patch(
    conn: &Connection,
    actor: &VerifiedActor,
    raw_input: &Value,
    now: i64,
) -> BusinessResult<ComputedDefinitionPlan> {
    // 1. Immutable safety boundary check BEFORE serde parsing!
    check_immutable_safety_boundary(raw_input)?;

    let patch: DefinitionPatch = serde_json::from_value(raw_input.clone()).map_err(|err| {
        BusinessError::bad_request(
            "invalid_definition_patch",
            format!("业务定义补丁格式无效: {err}"),
        )
    })?;
    if patch.ops.is_empty() {
        return Err(BusinessError::bad_request(
            "empty_definition_patch",
            "ops 不能为空",
        ));
    }

    let definition_id = patch
        .definition_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_DEFINITION_ID)
        .to_owned();

    let (base_revision, before_doc) = load_definition(conn, &definition_id)?;
    if let Some(expected) = patch.expected_base_revision
        && expected != base_revision
    {
        return Err(BusinessError::conflict(
            "definition_revision_conflict",
            format!("业务定义版本冲突：期望 r{expected}，当前为 r{base_revision}"),
        ));
    }

    let (after_doc, type_changes, archived_targets, index_changes, touched_objects) =
        apply_ops_in_memory(&before_doc, &patch.ops, actor, now)?;

    let space_id = after_doc.effective_space_id().to_owned();
    let mut warnings = Vec::new();
    let mut total_affected: usize = 0;

    // 2. Scan existing records for all type conversions -> { lossless, lossy, parse_error, null } + up to 5 samples!
    let mut type_scans = Vec::new();
    for (obj_id, field_id, old_field, new_field) in &type_changes {
        let mut scan = TypeConversionScan {
            object_id: obj_id.clone(),
            field_id: field_id.clone(),
            from_type: old_field.field_type,
            to_type: new_field.field_type,
            total_records: 0,
            lossless: 0,
            lossy: 0,
            parse_error: 0,
            null: 0,
            sample_failing_record_ids: Vec::new(),
        };

        let mut stmt = conn.prepare_cached(
            "SELECT record_id, body_json
             FROM app_records
             WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL
             ORDER BY record_id ASC",
        )?;
        let rows = stmt.query_map(params![&space_id, obj_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (rec_id, body_raw) = row?;
            scan.total_records += 1;
            let body = json_field_or_empty_obj(&body_raw);
            let old_val = body.get(field_id).unwrap_or(&Value::Null);
            match classify_and_convert_value(old_val, new_field) {
                ConversionOutcome::Null => scan.null += 1,
                ConversionOutcome::Lossless(_) => scan.lossless += 1,
                ConversionOutcome::Lossy { .. } => scan.lossy += 1,
                ConversionOutcome::ParseError { .. } => {
                    scan.parse_error += 1;
                    if scan.sample_failing_record_ids.len() < MAX_TYPE_SCAN_SAMPLES {
                        scan.sample_failing_record_ids.push(rec_id);
                    }
                }
            }
        }
        total_affected += scan.total_records;
        if scan.lossy > 0 {
            warnings.push(format!(
                "字段「{obj_id}.{field_id}」改型将产生 {} 条有损转换（原值自动备份至 _raw_history）",
                scan.lossy
            ));
        }
        if scan.parse_error > 0 {
            warnings.push(format!(
                "字段「{obj_id}.{field_id}」改型检测到 {} 条无法解析记录（原值保留于 _raw_history，可无损回滚）",
                scan.parse_error
            ));
        }
        type_scans.push(scan);
    }

    // 3. Check inbound business_record_links and active business_rules on archive ops.
    let mut inbound_checks = Vec::new();
    for (obj_id, field_opt) in &archived_targets {
        let (inbound_count, restrict_count): (i64, i64) = match field_opt {
            None => conn.query_row(
                "SELECT count(*), coalesce(sum(CASE WHEN on_delete='restrict' THEN 1 ELSE 0 END), 0)
                 FROM business_record_links
                 WHERE space_id=?1 AND dst_object=?2",
                params![&space_id, obj_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?,
            Some(fid) => conn.query_row(
                "SELECT count(*), coalesce(sum(CASE WHEN on_delete='restrict' THEN 1 ELSE 0 END), 0)
                 FROM business_record_links
                 WHERE space_id=?1 AND src_object=?2 AND field_id=?3",
                params![&space_id, obj_id, fid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?,
        };
        let active_rules: i64 = conn.query_row(
            "SELECT count(*) FROM business_rules WHERE object_id=?1 AND enabled=1",
            [obj_id],
            |r| r.get(0),
        )?;
        let record_count: i64 = conn.query_row(
            "SELECT count(*) FROM app_records WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL",
            params![&space_id, obj_id],
            |r| r.get(0),
        )?;
        total_affected += record_count.max(0) as usize;
        if inbound_count > 0 {
            warnings.push(format!(
                "归档「{}」涉及 {} 条关联链接（归档保留底层数据且可回滚，硬清理需先解除所有入向链接）",
                obj_id, inbound_count
            ));
        }
        if active_rules > 0 {
            warnings.push(format!(
                "对象「{obj_id}」存在 {active_rules} 条已启用规则，归档前请确认业务影响"
            ));
        }
        inbound_checks.push(InboundLinkCheck {
            object_id: obj_id.clone(),
            field_id: field_opt.clone(),
            inbound_link_count: inbound_count.max(0) as usize,
            restrict_link_count: restrict_count.max(0) as usize,
            active_rule_ref_count: active_rules.max(0) as usize,
        });
    }

    // 4. Plan business_field_index rebuilds (sync <= 5,000 rows, else async fenced durable_jobs).
    let mut index_backfills = Vec::new();
    let mut seen_idx = HashSet::new();
    for (obj_id, field_id, rebuild) in &index_changes {
        if !seen_idx.insert((obj_id.clone(), field_id.clone())) {
            continue;
        }
        let row_count: i64 = conn.query_row(
            "SELECT count(*) FROM app_records WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL",
            params![&space_id, obj_id],
            |r| r.get(0),
        )?;
        let count_usize = row_count.max(0) as usize;
        let mode = if !*rebuild {
            "drop".to_owned()
        } else if count_usize <= SYNC_BACKFILL_THRESHOLD {
            "sync".to_owned()
        } else {
            warnings.push(format!(
                "索引字段「{obj_id}.{field_id}」超过 {SYNC_BACKFILL_THRESHOLD} 行（当前 {count_usize} 行），将通过 durable_jobs 分批回填"
            ));
            "async_job".to_owned()
        };
        index_backfills.push(IndexBackfillPlan {
            object_id: obj_id.clone(),
            field_id: field_id.clone(),
            row_count: count_usize,
            mode,
        });
    }

    let summary = patch
        .summary
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("Apply {} schema op(s)", patch.ops.len()));
    let next_revision = base_revision + 1;

    let type_conversion_specs: Vec<Value> = type_changes
        .iter()
        .map(|(oid, fid, _, _)| json!({ "objectId": oid, "fieldId": fid }))
        .collect();

    let canonical_plan = json!({
        "commandId": "definition.apply",
        "definitionId": definition_id,
        "baseRevision": base_revision,
        "nextRevision": next_revision,
        "summary": summary,
        "afterDefinition": after_doc,
        "typeConversions": type_conversion_specs,
        "indexBackfills": index_backfills,
    });
    let plan_digest = sha256_hex(canonical_json(&canonical_plan).as_bytes());
    if let Some(expected_digest) = patch.plan_digest.as_deref()
        && expected_digest != plan_digest
    {
        return Err(BusinessError::conflict(
            "plan_digest_mismatch",
            "提供的 planDigest 与当前计算结果不一致，请重新执行 definition.plan",
        ));
    }

    let expires_at = now + cscap::R2_APPROVAL_TTL_MS;
    let before_val = serde_json::to_value(&before_doc).map_err(|_| BusinessError::internal())?;
    let after_val = serde_json::to_value(&after_doc).map_err(|_| BusinessError::internal())?;
    let diff = json!({
        "before": before_val,
        "after": after_val,
        "ops": patch.ops,
        "typeScans": type_scans,
        "inboundLinkChecks": inbound_checks,
        "indexBackfills": index_backfills,
    });

    let preview_data = json!({
        "definitionId": definition_id,
        "baseRevision": base_revision,
        "nextRevision": next_revision,
        "planDigest": plan_digest,
        "rollbackable": true,
        "affectedCount": total_affected.max(patch.ops.len()),
        "affectedObjects": touched_objects,
        "typeScans": type_scans,
        "inboundLinkChecks": inbound_checks,
        "indexBackfills": index_backfills,
        "before": before_val,
        "after": after_val,
        "diff": diff,
        "warnings": warnings,
        "expiresAt": expires_at,
    });

    Ok(ComputedDefinitionPlan {
        definition_id,
        base_revision,
        next_revision,
        plan_digest,
        rollbackable: true,
        affected_count: total_affected.max(patch.ops.len()),
        affected_objects: touched_objects,
        before_doc,
        after_doc,
        type_scans,
        inbound_checks,
        index_backfills,
        warnings,
        expires_at,
        summary,
        canonical_plan,
        preview_data,
    })
}

/// Persists a new definition revision atomically into `business_definitions` and `business_definition_revisions`.
pub(crate) fn persist_definition_revision(
    tx: &Transaction<'_>,
    definition_id: &str,
    expected_base_rev: i64,
    doc: &BusinessDefinitionDoc,
    change_summary: &str,
    actor_user_id: &str,
    now: i64,
) -> BusinessResult<(i64, String)> {
    let current_rev: i64 = tx
        .query_row(
            "SELECT current_revision FROM business_definitions WHERE definition_id=?1",
            [definition_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);
    if current_rev != expected_base_rev {
        return Err(BusinessError::conflict(
            "definition_revision_conflict",
            format!("业务定义版本已变更：期望 r{expected_base_rev}，当前为 r{current_rev}"),
        ));
    }

    let next_rev = current_rev + 1;
    let doc_val = serde_json::to_value(doc).map_err(|_| BusinessError::internal())?;
    let def_canonical = canonical_json(&doc_val);
    let def_digest = sha256_hex(def_canonical.as_bytes());
    let title = if doc.title.trim().is_empty() {
        "业务工作区"
    } else {
        doc.title.as_str()
    };

    if current_rev == 0 {
        tx.execute(
            "INSERT INTO business_definitions(
                definition_id, name, current_revision, definition_json, updated_by, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                definition_id,
                title,
                next_rev,
                def_canonical,
                actor_user_id,
                now,
            ],
        )?;
    } else {
        tx.execute(
            "UPDATE business_definitions
             SET name=?1, current_revision=?2, definition_json=?3, updated_by=?4, updated_at=?5
             WHERE definition_id=?6",
            params![
                title,
                next_rev,
                def_canonical,
                actor_user_id,
                now,
                definition_id,
            ],
        )?;
    }

    tx.execute(
        "INSERT INTO business_definition_revisions(
            definition_id, revision, definition_json, digest, change_summary, created_by, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            definition_id,
            next_rev,
            def_canonical,
            def_digest,
            change_summary,
            actor_user_id,
            now,
        ],
    )?;

    Ok((next_rev, def_digest))
}

/// Applies a CSCAP-approved `definition.apply` canonical plan inside a single `BEGIN IMMEDIATE` transaction.
pub(crate) fn execute_definition_apply(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    plan: &Value,
    now: i64,
) -> BusinessResult<Value> {
    let definition_id = plan
        .get("definitionId")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_DEFINITION_ID);
    let base_revision = plan
        .get("baseRevision")
        .and_then(Value::as_i64)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 baseRevision"))?;
    let summary = plan
        .get("summary")
        .and_then(Value::as_str)
        .unwrap_or("Apply schema definition");
    let after_doc: BusinessDefinitionDoc = serde_json::from_value(
        plan.get("afterDefinition")
            .cloned()
            .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 afterDefinition"))?,
    )
    .map_err(|_| BusinessError::bad_request("invalid_plan", "afterDefinition 解析失败"))?;
    validate_definition(&after_doc)?;

    let (next_rev, def_digest) = persist_definition_revision(
        tx,
        definition_id,
        base_revision,
        &after_doc,
        summary,
        &actor.user_id,
        now,
    )?;

    let space_id = after_doc.effective_space_id();
    ensure_business_space(tx, space_id, &actor.user_id, now)?;

    // 1. Perform lossless type conversions, backing up original values into `body_json._raw_history["<field>@r<base_rev>"]`!
    let mut converted_records: usize = 0;
    if let Some(conversions) = plan.get("typeConversions").and_then(Value::as_array) {
        for item in conversions {
            let Some(obj_id) = item.get("objectId").and_then(Value::as_str) else {
                continue;
            };
            let Some(field_id) = item.get("fieldId").and_then(Value::as_str) else {
                continue;
            };
            let Some(obj_def) = after_doc.find_object(obj_id) else {
                continue;
            };
            let Some(target_field) = obj_def.find_field(field_id) else {
                continue;
            };

            let rows: Vec<(String, Option<String>, i64, String)> = {
                let mut stmt = tx.prepare_cached(
                    "SELECT record_id, subject_id, revision, body_json
                     FROM app_records
                     WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL
                     ORDER BY record_id ASC",
                )?;
                let mapped = stmt.query_map(params![space_id, obj_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                })?;
                mapped.collect::<rusqlite::Result<_>>()?
            };

            let history_key = format!("{field_id}@r{base_revision}");
            for (record_id, subject_id, rev, body_raw) in rows {
                let mut body = json_field_or_empty_obj(&body_raw);
                let Some(body_obj) = body.as_object_mut() else {
                    continue;
                };
                let old_val = body_obj.get(field_id).cloned().unwrap_or(Value::Null);
                if old_val.is_null() {
                    continue;
                }

                let new_val = match classify_and_convert_value(&old_val, target_field) {
                    ConversionOutcome::Null => Value::Null,
                    ConversionOutcome::Lossless(v) => v,
                    ConversionOutcome::Lossy { converted, .. } => converted,
                    ConversionOutcome::ParseError { .. } => Value::Null,
                };

                // Preserve exact pre-conversion value in `_raw_history["<field>@r<N>"]`.
                let history_map = body_obj
                    .entry("_raw_history".to_owned())
                    .or_insert_with(|| Value::Object(Map::new()));
                if !history_map.is_object() {
                    *history_map = Value::Object(Map::new());
                }
                if let Some(hm) = history_map.as_object_mut() {
                    hm.entry(history_key.clone()).or_insert(old_val);
                }
                body_obj.insert(field_id.to_owned(), new_val);

                let next_rec_rev = rev + 1;
                let updated_body_json =
                    serde_json::to_string(&body).map_err(|_| BusinessError::internal())?;
                tx.execute(
                    "UPDATE app_records
                     SET revision=?1, body_json=?2, updated_by=?3, updated_at=?4
                     WHERE space_id=?5 AND collection=?6 AND record_id=?7",
                    params![
                        next_rec_rev,
                        &updated_body_json,
                        &actor.user_id,
                        now,
                        space_id,
                        obj_id,
                        &record_id,
                    ],
                )?;
                let head_seq: i64 = tx.query_row(
                    "UPDATE data_spaces SET head_seq = head_seq + 1, updated_at = ?1
                     WHERE space_id = ?2 RETURNING head_seq",
                    params![now, space_id],
                    |r| r.get(0),
                )?;
                tx.execute(
                    "INSERT INTO app_changes(
                        space_id, seq, collection, record_id, subject_id,
                        op, revision, actor_id, body_json, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, 'update', ?6, ?7, ?8, ?9)",
                    params![
                        space_id,
                        head_seq,
                        obj_id,
                        &record_id,
                        subject_id,
                        next_rec_rev,
                        &actor.user_id,
                        &updated_body_json,
                        now,
                    ],
                )?;
                converted_records += 1;
            }
        }
    }

    // 2. Maintain `business_field_index` (drop, sync rebuild <= 5k rows, or enqueue fenced `durable_jobs`).
    let mut index_rebuilt_sync = Vec::new();
    let mut backfill_job_ids = Vec::new();
    if let Some(backfills) = plan.get("indexBackfills").and_then(Value::as_array) {
        for bf in backfills {
            let Some(obj_id) = bf.get("objectId").and_then(Value::as_str) else {
                continue;
            };
            let Some(field_id) = bf.get("fieldId").and_then(Value::as_str) else {
                continue;
            };
            let mode = bf.get("mode").and_then(Value::as_str).unwrap_or("sync");
            if mode == "drop" {
                tx.execute(
                    "DELETE FROM business_field_index WHERE space_id=?1 AND object_id=?2 AND field_id=?3",
                    params![space_id, obj_id, field_id],
                )?;
                continue;
            }
            let Some(obj_def) = after_doc.find_object(obj_id) else {
                continue;
            };
            let Some(field_def) = obj_def.find_field(field_id) else {
                continue;
            };
            if obj_def.status != DefinitionStatus::Active
                || field_def.status != DefinitionStatus::Active
                || !field_def.indexed
            {
                continue;
            }

            let live_count: i64 = tx.query_row(
                "SELECT count(*) FROM app_records WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL",
                params![space_id, obj_id],
                |r| r.get(0),
            )?;
            if (live_count.max(0) as usize) <= SYNC_BACKFILL_THRESHOLD {
                let indexed = rebuild_field_index_sync(tx, space_id, obj_id, field_def, now)?;
                index_rebuilt_sync.push(json!({
                    "objectId": obj_id,
                    "fieldId": field_id,
                    "indexedRows": indexed,
                }));
            } else {
                let job_id = enqueue_backfill_chunk_in_tx(
                    tx,
                    space_id,
                    &actor.user_id,
                    definition_id,
                    next_rev,
                    obj_id,
                    field_id,
                    None,
                    now,
                )?;
                backfill_job_ids.push(job_id);
            }
        }
    }

    Ok(json!({
        "definitionId": definition_id,
        "definitionRevision": next_rev,
        "digest": def_digest,
        "convertedRecords": converted_records,
        "indexRebuiltSync": index_rebuilt_sync,
        "backfillJobIds": backfill_job_ids,
        "definition": after_doc,
    }))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn enqueue_backfill_chunk_in_tx(
    tx: &Transaction<'_>,
    space_id: &str,
    account_id: &str,
    definition_id: &str,
    definition_revision: i64,
    object_id: &str,
    field_id: &str,
    after_record_id: Option<&str>,
    now: i64,
) -> BusinessResult<String> {
    let cursor_suffix = after_record_id.unwrap_or("start");
    let idem_key = format!(
        "backfill:{definition_id}:r{definition_revision}:{object_id}:{field_id}:{cursor_suffix}"
    );
    let existing: Option<String> = tx
        .prepare_cached("SELECT job_id FROM durable_jobs WHERE space_id=?1 AND idempotency_key=?2")?
        .query_row(params![space_id, &idem_key], |r| r.get(0))
        .optional()?;
    if let Some(job_id) = existing {
        return Ok(job_id);
    }

    let job_id = Uuid::new_v4().to_string();
    let payload = json!({
        "spaceId": space_id,
        "definitionId": definition_id,
        "definitionRevision": definition_revision,
        "objectId": object_id,
        "fieldId": field_id,
        "afterRecordId": after_record_id,
        "chunkSize": BACKFILL_CHUNK_SIZE,
    });
    let payload_json = canonical_json(&payload);
    tx.execute(
        "INSERT INTO durable_jobs(
            job_id, space_id, account_id, action, payload_json, trigger_kind,
            due_at, state, attempt, max_attempts, lease_owner, lease_until,
            fencing_token, deadline_at, idempotency_key, quota_reservation_id,
            result_json, last_error, created_at, updated_at
         ) VALUES (?1,?2,?3,?4,?5,'once',?6,'queued',0,5,NULL,NULL,0,NULL,?7,NULL,NULL,NULL,?6,?6)",
        params![
            &job_id,
            space_id,
            account_id,
            BACKFILL_FIELD_INDEX_JOB_ACTION,
            &payload_json,
            now,
            &idem_key,
        ],
    )?;
    Ok(job_id)
}

/// Fenced `BusinessJobExecutor` handler for `"business.backfill_field_index"` (1k keyset chunks).
pub(crate) async fn run_backfill_field_index_job(
    state: Snapshot,
    _notifier: Arc<SpaceNotifier>,
    job: DurableJob,
) -> JobOutcome {
    let space_id = match job.payload.get("spaceId").and_then(Value::as_str) {
        Some(v) => v.to_owned(),
        None => return JobOutcome::PermanentError("invalid_backfill_payload:spaceId".into()),
    };
    let definition_id = job
        .payload
        .get("definitionId")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_DEFINITION_ID)
        .to_owned();
    let definition_revision = job
        .payload
        .get("definitionRevision")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let object_id = match job.payload.get("objectId").and_then(Value::as_str) {
        Some(v) => v.to_owned(),
        None => return JobOutcome::PermanentError("invalid_backfill_payload:objectId".into()),
    };
    let field_id = match job.payload.get("fieldId").and_then(Value::as_str) {
        Some(v) => v.to_owned(),
        None => return JobOutcome::PermanentError("invalid_backfill_payload:fieldId".into()),
    };
    let after_record_id = job
        .payload
        .get("afterRecordId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let chunk_size = job
        .payload
        .get("chunkSize")
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1, BACKFILL_CHUNK_SIZE))
        .unwrap_or(BACKFILL_CHUNK_SIZE);

    let job_id = job.job_id.clone();
    let fencing_token = job.fencing_token;
    let account_id = job.account_id.clone();

    let res = spawn_blocking(move || -> Result<Value, JobError> {
        let mut db = state.write_connection().map_err(|_| JobError::Internal)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;

        // 1. Always verify fencing token inside BEGIN IMMEDIATE before mutating anything.
        assert_fencing_token(&tx, &job_id, fencing_token)?;

        // 2. Check live definition still marks object & field active + indexed.
        let (live_rev, doc) =
            load_definition(&tx, &definition_id).map_err(|_| JobError::Internal)?;
        let Some(obj_def) = doc.find_object(&object_id) else {
            tx.commit()?;
            return Ok(json!({ "skipped": true, "reason": "object_removed" }));
        };
        let Some(field_def) = obj_def.find_field(&field_id) else {
            tx.commit()?;
            return Ok(json!({ "skipped": true, "reason": "field_removed" }));
        };
        if obj_def.status != DefinitionStatus::Active
            || field_def.status != DefinitionStatus::Active
            || !field_def.indexed
        {
            tx.commit()?;
            return Ok(json!({ "skipped": true, "reason": "field_not_indexed_or_archived" }));
        }

        let rows: Vec<(String, Option<String>, String, i64)> = {
            if let Some(after_id) = &after_record_id {
                let mut stmt = tx.prepare_cached(
                    "SELECT record_id, subject_id, body_json, updated_at
                     FROM app_records
                     WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL
                       AND record_id > ?3
                     ORDER BY record_id ASC
                     LIMIT ?4",
                )?;
                let mapped = stmt.query_map(
                    params![&space_id, &object_id, after_id, chunk_size as i64],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )?;
                mapped.collect::<rusqlite::Result<_>>()?
            } else {
                let mut stmt = tx.prepare_cached(
                    "SELECT record_id, subject_id, body_json, updated_at
                     FROM app_records
                     WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL
                     ORDER BY record_id ASC
                     LIMIT ?3",
                )?;
                let mapped = stmt
                    .query_map(params![&space_id, &object_id, chunk_size as i64], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                    })?;
                mapped.collect::<rusqlite::Result<_>>()?
            }
        };

        let mut indexed = 0usize;
        let mut last_record_id: Option<String> = None;
        for (record_id, subject_id, body_raw, updated_at) in &rows {
            last_record_id = Some(record_id.clone());
            let body = json_field_or_empty_obj(body_raw);
            let val = body.get(&field_id).unwrap_or(&Value::Null);
            if let Some((val_text, val_num)) = extract_index_values(field_def, val) {
                tx.prepare_cached(
                    "INSERT INTO business_field_index(
                        space_id, object_id, field_id, val_text, val_num,
                        record_id, subject_id, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(space_id, object_id, field_id, record_id)
                     DO UPDATE SET val_text=excluded.val_text,
                                   val_num=excluded.val_num,
                                   subject_id=excluded.subject_id,
                                   updated_at=excluded.updated_at",
                )?
                .execute(params![
                    &space_id, &object_id, &field_id, val_text, val_num, record_id, subject_id,
                    updated_at,
                ])?;
                indexed += 1;
            } else {
                tx.prepare_cached(
                    "DELETE FROM business_field_index
                     WHERE space_id=?1 AND object_id=?2 AND field_id=?3 AND record_id=?4",
                )?
                .execute(params![&space_id, &object_id, &field_id, record_id])?;
            }
        }

        let mut next_job_id: Option<String> = None;
        if rows.len() == chunk_size
            && let Some(last_id) = last_record_id.as_deref()
        {
            let now = crate::jobs::now_ms();
            next_job_id = Some(
                enqueue_backfill_chunk_in_tx(
                    &tx,
                    &space_id,
                    &account_id,
                    &definition_id,
                    if definition_revision > 0 {
                        definition_revision
                    } else {
                        live_rev
                    },
                    &object_id,
                    &field_id,
                    Some(last_id),
                    now,
                )
                .map_err(|_| JobError::Internal)?,
            );
        }

        tx.commit()?;
        Ok(json!({
            "spaceId": space_id,
            "objectId": object_id,
            "fieldId": field_id,
            "scanned": rows.len(),
            "indexed": indexed,
            "nextJobId": next_job_id,
            "complete": next_job_id.is_none(),
        }))
    })
    .await;

    match res {
        Ok(Ok(data)) => JobOutcome::Succeeded(data),
        Ok(Err(JobError::StaleFencingToken)) => {
            JobOutcome::PermanentError("stale_fencing_token".into())
        }
        Ok(Err(err)) => JobOutcome::RetryableError(format!("backfill_failed:{err}")),
        Err(_) => JobOutcome::RetryableError("backfill_join_error".into()),
    }
}

// ============================================================================
// Rollback Plan (R0) & Rollback Apply (R2 CSCAP)
// ============================================================================

#[derive(Clone, Debug)]
pub struct ComputedRollbackPlan {
    pub definition_id: String,
    pub base_revision: i64,
    pub target_revision: i64,
    pub plan_digest: String,
    pub affected_count: usize,
    pub target_doc: BusinessDefinitionDoc,
    pub current_doc: BusinessDefinitionDoc,
    pub canonical_plan: Value,
    pub preview_data: Value,
    pub warnings: Vec<String>,
}

pub(crate) fn plan_definition_rollback(
    conn: &Connection,
    input: &Value,
    now: i64,
) -> BusinessResult<ComputedRollbackPlan> {
    let definition_id = input
        .get("definitionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_DEFINITION_ID)
        .to_owned();

    let (base_revision, current_doc) = load_definition(conn, &definition_id)?;
    if base_revision < 2 {
        return Err(BusinessError::bad_request(
            "no_prior_revision",
            "当前业务定义不存在可回滚的历史版本",
        ));
    }
    let target_revision = input
        .get("targetRevision")
        .and_then(Value::as_i64)
        .unwrap_or(base_revision - 1);
    if target_revision < 1 || target_revision >= base_revision {
        return Err(BusinessError::bad_request(
            "invalid_target_revision",
            format!("targetRevision 必须介于 1 到 {} 之间", base_revision - 1),
        ));
    }

    let target_raw: String = conn
        .prepare_cached(
            "SELECT definition_json FROM business_definition_revisions
             WHERE definition_id=?1 AND revision=?2",
        )?
        .query_row(params![&definition_id, target_revision], |r| r.get(0))
        .optional()?
        .ok_or_else(|| {
            BusinessError::not_found(
                "definition_revision_not_found",
                format!("未找到业务定义历史版本 r{target_revision}"),
            )
        })?;
    let target_doc: BusinessDefinitionDoc =
        serde_json::from_str(&target_raw).map_err(|_| BusinessError::internal())?;

    let space_id = current_doc.effective_space_id();
    let mut restored_objects = Vec::new();
    let mut restored_fields = Vec::new();
    let mut history_fields: Vec<(String, String)> = Vec::new();

    for t_obj in &target_doc.objects {
        if let Some(c_obj) = current_doc.find_object(&t_obj.id) {
            if c_obj.status == DefinitionStatus::Archived
                && t_obj.status == DefinitionStatus::Active
            {
                restored_objects.push(t_obj.id.clone());
            }
            for t_field in &t_obj.fields {
                if let Some(c_field) = c_obj.find_field(&t_field.id) {
                    if c_field.status == DefinitionStatus::Archived
                        && t_field.status == DefinitionStatus::Active
                    {
                        restored_fields.push(format!("{}.{}", t_obj.id, t_field.id));
                    }
                    if c_field.field_type != t_field.field_type
                        || c_field.options != t_field.options
                    {
                        history_fields.push((t_obj.id.clone(), t_field.id.clone()));
                    }
                }
            }
        }
    }

    // Count how many live records hold `_raw_history` entries we will losslessly restore.
    let mut records_to_restore = 0usize;
    for (obj_id, field_id) in &history_fields {
        let mut stmt = conn.prepare_cached(
            "SELECT body_json FROM app_records
             WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL",
        )?;
        let rows = stmt.query_map(params![space_id, obj_id], |r| r.get::<_, String>(0))?;
        for row in rows {
            let body = json_field_or_empty_obj(&row?);
            if find_raw_history_key(&body, field_id, target_revision).is_some() {
                records_to_restore += 1;
            }
        }
    }

    let history_field_specs: Vec<Value> = history_fields
        .iter()
        .map(|(oid, fid)| json!({ "objectId": oid, "fieldId": fid }))
        .collect();

    let canonical_plan = json!({
        "commandId": "definition.rollback",
        "definitionId": definition_id,
        "baseRevision": base_revision,
        "targetRevision": target_revision,
        "targetDefinition": target_doc,
        "historyFields": history_field_specs,
    });
    let plan_digest = sha256_hex(canonical_json(&canonical_plan).as_bytes());
    let before_val = serde_json::to_value(&current_doc).map_err(|_| BusinessError::internal())?;
    let after_val = serde_json::to_value(&target_doc).map_err(|_| BusinessError::internal())?;

    let preview_data = json!({
        "definitionId": definition_id,
        "baseRevision": base_revision,
        "targetRevision": target_revision,
        "nextRevision": base_revision + 1,
        "planDigest": plan_digest,
        "rollbackable": true,
        "restoredObjects": restored_objects,
        "restoredFields": restored_fields,
        "fieldsToRestoreFromHistory": history_field_specs,
        "recordsToRestore": records_to_restore,
        "before": before_val,
        "after": after_val,
        "expiresAt": now + cscap::R2_APPROVAL_TTL_MS,
    });

    Ok(ComputedRollbackPlan {
        definition_id,
        base_revision,
        target_revision,
        plan_digest,
        affected_count: records_to_restore + restored_objects.len() + restored_fields.len() + 1,
        target_doc,
        current_doc,
        canonical_plan,
        preview_data,
        warnings: vec![],
    })
}

fn find_raw_history_key(body: &Value, field_id: &str, target_revision: i64) -> Option<String> {
    let history = body.get("_raw_history")?.as_object()?;
    let prefix = format!("{field_id}@r");
    let mut candidates: Vec<(i64, String)> = history
        .keys()
        .filter_map(|k| {
            let rev_str = k.strip_prefix(&prefix)?;
            let rev = rev_str.parse::<i64>().ok()?;
            if rev >= target_revision {
                Some((rev, k.clone()))
            } else {
                None
            }
        })
        .collect();
    // Pick the earliest snapshot >= target_revision so chained conversions restore the exact state at target_revision!
    candidates.sort_by_key(|(rev, _)| *rev);
    candidates.into_iter().next().map(|(_, k)| k)
}

pub(crate) fn execute_definition_rollback(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    plan: &Value,
    now: i64,
) -> BusinessResult<Value> {
    let definition_id = plan
        .get("definitionId")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_DEFINITION_ID);
    let base_revision = plan
        .get("baseRevision")
        .and_then(Value::as_i64)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 baseRevision"))?;
    let target_revision = plan
        .get("targetRevision")
        .and_then(Value::as_i64)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 targetRevision"))?;
    let target_doc: BusinessDefinitionDoc = serde_json::from_value(
        plan.get("targetDefinition")
            .cloned()
            .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 targetDefinition"))?,
    )
    .map_err(|_| BusinessError::bad_request("invalid_plan", "targetDefinition 解析失败"))?;
    validate_definition(&target_doc)?;

    let (next_rev, digest) = persist_definition_revision(
        tx,
        definition_id,
        base_revision,
        &target_doc,
        &format!("Rollback definition from r{base_revision} to r{target_revision}"),
        &actor.user_id,
        now,
    )?;

    let space_id = target_doc.effective_space_id();
    ensure_business_space(tx, space_id, &actor.user_id, now)?;

    // Losslessly restore values from `_raw_history["<field>@r<N>"]`.
    let mut restored_records = 0usize;
    if let Some(history_fields) = plan.get("historyFields").and_then(Value::as_array) {
        for item in history_fields {
            let Some(obj_id) = item.get("objectId").and_then(Value::as_str) else {
                continue;
            };
            let Some(field_id) = item.get("fieldId").and_then(Value::as_str) else {
                continue;
            };
            let rows: Vec<(String, Option<String>, i64, String)> = {
                let mut stmt = tx.prepare_cached(
                    "SELECT record_id, subject_id, revision, body_json
                     FROM app_records
                     WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL
                     ORDER BY record_id ASC",
                )?;
                let mapped = stmt.query_map(params![space_id, obj_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                })?;
                mapped.collect::<rusqlite::Result<_>>()?
            };

            for (record_id, subject_id, rev, body_raw) in rows {
                let mut body = json_field_or_empty_obj(&body_raw);
                let Some(key) = find_raw_history_key(&body, field_id, target_revision) else {
                    continue;
                };
                let restored_val = body
                    .get("_raw_history")
                    .and_then(Value::as_object)
                    .and_then(|m| m.get(&key))
                    .cloned();
                let Some(restored_val) = restored_val else {
                    continue;
                };
                if let Some(obj) = body.as_object_mut() {
                    obj.insert(field_id.to_owned(), restored_val);
                    if let Some(hm) = obj.get_mut("_raw_history").and_then(Value::as_object_mut) {
                        hm.remove(&key);
                    }
                }
                let next_rec_rev = rev + 1;
                let body_json =
                    serde_json::to_string(&body).map_err(|_| BusinessError::internal())?;
                tx.execute(
                    "UPDATE app_records
                     SET revision=?1, body_json=?2, updated_by=?3, updated_at=?4
                     WHERE space_id=?5 AND collection=?6 AND record_id=?7",
                    params![
                        next_rec_rev,
                        &body_json,
                        &actor.user_id,
                        now,
                        space_id,
                        obj_id,
                        &record_id,
                    ],
                )?;
                let head_seq: i64 = tx.query_row(
                    "UPDATE data_spaces SET head_seq = head_seq + 1, updated_at = ?1
                     WHERE space_id = ?2 RETURNING head_seq",
                    params![now, space_id],
                    |r| r.get(0),
                )?;
                tx.execute(
                    "INSERT INTO app_changes(
                        space_id, seq, collection, record_id, subject_id,
                        op, revision, actor_id, body_json, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, 'update', ?6, ?7, ?8, ?9)",
                    params![
                        space_id,
                        head_seq,
                        obj_id,
                        &record_id,
                        subject_id,
                        next_rec_rev,
                        &actor.user_id,
                        &body_json,
                        now,
                    ],
                )?;
                restored_records += 1;
            }
        }
    }

    // Rebuild business_field_index for all active indexed fields in target_doc.
    let mut backfill_job_ids = Vec::new();
    for obj in &target_doc.objects {
        if obj.status != DefinitionStatus::Active {
            tx.execute(
                "DELETE FROM business_field_index WHERE space_id=?1 AND object_id=?2",
                params![space_id, &obj.id],
            )?;
            continue;
        }
        let live_count: i64 = tx.query_row(
            "SELECT count(*) FROM app_records WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL",
            params![space_id, &obj.id],
            |r| r.get(0),
        )?;
        for field in &obj.fields {
            if field.status != DefinitionStatus::Active || !field.indexed {
                tx.execute(
                    "DELETE FROM business_field_index WHERE space_id=?1 AND object_id=?2 AND field_id=?3",
                    params![space_id, &obj.id, &field.id],
                )?;
            } else if (live_count.max(0) as usize) <= SYNC_BACKFILL_THRESHOLD {
                rebuild_field_index_sync(tx, space_id, &obj.id, field, now)?;
            } else {
                let jid = enqueue_backfill_chunk_in_tx(
                    tx,
                    space_id,
                    &actor.user_id,
                    definition_id,
                    next_rev,
                    &obj.id,
                    &field.id,
                    None,
                    now,
                )?;
                backfill_job_ids.push(jid);
            }
        }
    }

    Ok(json!({
        "definitionId": definition_id,
        "definitionRevision": next_rev,
        "rolledBackToRevision": target_revision,
        "digest": digest,
        "restoredRecords": restored_records,
        "backfillJobIds": backfill_job_ids,
        "definition": target_doc,
    }))
}

// ============================================================================
// R3 Hard Purge (Archived + Zero Inbound Links + Zero Active Rule Refs)
// ============================================================================

pub(crate) fn plan_hard_purge(
    conn: &Connection,
    input: &Value,
) -> BusinessResult<(Value, Value, Vec<String>)> {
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
    let field_id = input
        .get("fieldId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    if is_protected_object_id(&object_id) || is_fixed_core_object_id(&object_id) {
        return Err(BusinessError::forbidden(
            "immutable_safety_boundary",
            "核心业务表和系统受保护表永远不允许硬清理",
        ));
    }

    let (base_rev, doc) = load_definition(conn, &definition_id)?;
    let obj = doc.find_object(&object_id).ok_or_else(|| {
        BusinessError::not_found("object_not_found", format!("对象「{object_id}」不存在"))
    })?;

    let space_id = doc.effective_space_id();
    let mut warnings = Vec::new();

    match &field_id {
        None => {
            if obj.status != DefinitionStatus::Archived {
                return Err(BusinessError::conflict(
                    "must_archive_before_purge",
                    format!("对象「{object_id}」必须先归档为 archived 后才能发起 R3 硬清理"),
                ));
            }
            let inbound: i64 = conn.query_row(
                "SELECT count(*) FROM business_record_links WHERE space_id=?1 AND dst_object=?2",
                params![space_id, &object_id],
                |r| r.get(0),
            )?;
            if inbound > 0 {
                return Err(BusinessError::conflict(
                    "hard_purge_blocked_by_links",
                    format!("对象「{object_id}」仍有 {inbound} 条入向关联链接，禁止硬清理"),
                ));
            }
            let active_rules: i64 = conn.query_row(
                "SELECT count(*) FROM business_rules WHERE object_id=?1 AND enabled=1",
                [&object_id],
                |r| r.get(0),
            )?;
            if active_rules > 0 {
                return Err(BusinessError::conflict(
                    "hard_purge_blocked_by_rules",
                    format!("对象「{object_id}」仍有 {active_rules} 条活跃规则引用，禁止硬清理"),
                ));
            }
        }
        Some(fid) => {
            let field = obj.find_field(fid).ok_or_else(|| {
                BusinessError::not_found(
                    "field_not_found",
                    format!("字段「{object_id}.{fid}」不存在"),
                )
            })?;
            if field.status != DefinitionStatus::Archived {
                return Err(BusinessError::conflict(
                    "must_archive_before_purge",
                    format!("字段「{object_id}.{fid}」必须先归档为 archived 后才能发起 R3 硬清理"),
                ));
            }
            let links: i64 = conn.query_row(
                "SELECT count(*) FROM business_record_links
                 WHERE space_id=?1 AND src_object=?2 AND field_id=?3",
                params![space_id, &object_id, fid],
                |r| r.get(0),
            )?;
            if links > 0 {
                return Err(BusinessError::conflict(
                    "hard_purge_blocked_by_links",
                    format!("字段「{object_id}.{fid}」仍有 {links} 条关联记录，禁止硬清理"),
                ));
            }
            let active_rule_refs: i64 = conn.query_row(
                "SELECT count(*) FROM business_rules
                 WHERE object_id=?1 AND enabled=1
                   AND (watch_fields_json LIKE ?2 OR filter_ast_json LIKE ?2)",
                params![&object_id, format!("%\"{fid}\"%")],
                |r| r.get(0),
            )?;
            if active_rule_refs > 0 {
                return Err(BusinessError::conflict(
                    "hard_purge_blocked_by_rules",
                    format!(
                        "字段「{object_id}.{fid}」仍有 {active_rule_refs} 条活跃规则引用，禁止硬清理"
                    ),
                ));
            }
        }
    }

    warnings.push("R3 硬清理为不可逆物理删除操作，需要 P-256 密码学签名确认".into());
    let canonical = json!({
        "commandId": "definition.hard_purge",
        "definitionId": definition_id,
        "baseRevision": base_rev,
        "objectId": object_id,
        "fieldId": field_id,
    });
    let preview = json!({
        "definitionId": definition_id,
        "baseRevision": base_rev,
        "objectId": object_id,
        "fieldId": field_id,
        "irreversible": true,
    });
    Ok((canonical, preview, warnings))
}

pub(crate) fn execute_hard_purge(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    plan: &Value,
    now: i64,
) -> BusinessResult<Value> {
    // Re-validate all R3 invariants atomically inside BEGIN IMMEDIATE!
    let _ = plan_hard_purge(tx, plan)?;

    let definition_id = plan
        .get("definitionId")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_DEFINITION_ID);
    let base_revision = plan
        .get("baseRevision")
        .and_then(Value::as_i64)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 baseRevision"))?;
    let object_id = plan
        .get("objectId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 objectId"))?;
    let field_id = plan.get("fieldId").and_then(Value::as_str);

    let (_, mut doc) = load_definition(tx, definition_id)?;
    let space_id = doc.effective_space_id().to_owned();

    let mut purged_records = 0usize;
    match field_id {
        None => {
            doc.objects.retain(|o| o.id != object_id);
            doc.views.retain(|v| v.object_id != object_id);
            tx.execute(
                "DELETE FROM business_field_index WHERE space_id=?1 AND object_id=?2",
                params![&space_id, object_id],
            )?;
            tx.execute(
                "DELETE FROM business_record_links WHERE space_id=?1 AND (src_object=?2 OR dst_object=?2)",
                params![&space_id, object_id],
            )?;
            purged_records = tx.execute(
                "DELETE FROM app_records WHERE space_id=?1 AND collection=?2",
                params![&space_id, object_id],
            )?;
        }
        Some(fid) => {
            if let Some(obj) = doc.find_object_mut(object_id) {
                obj.fields.retain(|f| f.id != fid);
            }
            for v in &mut doc.views {
                if v.object_id == object_id {
                    v.columns.retain(|c| c != fid);
                }
            }
            tx.execute(
                "DELETE FROM business_field_index WHERE space_id=?1 AND object_id=?2 AND field_id=?3",
                params![&space_id, object_id, fid],
            )?;
        }
    }

    let (next_rev, digest) = persist_definition_revision(
        tx,
        definition_id,
        base_revision,
        &doc,
        &format!(
            "R3 hard purge {}{}",
            object_id,
            field_id.map(|f| format!(".{f}")).unwrap_or_default()
        ),
        &actor.user_id,
        now,
    )?;

    Ok(json!({
        "definitionId": definition_id,
        "definitionRevision": next_rev,
        "digest": digest,
        "purgedObjectId": object_id,
        "purgedFieldId": field_id,
        "purgedRecords": purged_records,
    }))
}

// ============================================================================
// 3-Way Template Merge (`template.upgrade_plan` / `template.upgrade_apply`)
// ============================================================================

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateSchemaSnapshot {
    #[serde(default)]
    pub template_id: String,
    #[serde(default)]
    pub template_version: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub roles: Vec<String>,
    #[serde(default)]
    pub member_tiers: Vec<String>,
    #[serde(default)]
    pub objects: Vec<ObjectDef>,
    #[serde(default)]
    pub views: Vec<ViewDef>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeConflict {
    pub universal_id: String,
    pub object_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field_id: Option<String>,
    pub property: String,
    pub base_value: Value,
    pub template_value: Value,
    pub enterprise_value: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeDecision {
    pub action: String, // "fast_forward_add" | "fast_forward_update" | "preserved_custom" | "preserved_enterprise" | "detach_to_custom" | "archive_removed_empty" | "conflict_kept_enterprise" | "conflict_took_template"
    pub universal_id: String,
    pub object_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub property: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub populated_records: Option<usize>,
    pub detail: String,
}

#[derive(Clone, Debug)]
pub struct ComputedUpgradePlan {
    pub definition_id: String,
    pub base_revision: i64,
    pub merged_doc: BusinessDefinitionDoc,
    pub incoming_template: TemplateSchemaSnapshot,
    pub decisions: Vec<MergeDecision>,
    pub conflicts: Vec<MergeConflict>,
    pub detached_to_custom: Vec<MergeDecision>,
    pub canonical_plan: Value,
    pub preview_data: Value,
    pub warnings: Vec<String>,
}

fn count_populated_field_records(
    conn: &Connection,
    space_id: &str,
    object_id: &str,
    field_id: &str,
) -> BusinessResult<usize> {
    let mut stmt = conn.prepare_cached(
        "SELECT body_json FROM app_records
         WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL",
    )?;
    let rows = stmt.query_map(params![space_id, object_id], |r| r.get::<_, String>(0))?;
    let mut count = 0usize;
    for row in rows {
        let body = json_field_or_empty_obj(&row?);
        if body.get(field_id).is_some_and(|v| !v.is_null()) {
            count += 1;
        }
    }
    Ok(count)
}

fn count_live_object_records(
    conn: &Connection,
    space_id: &str,
    object_id: &str,
) -> BusinessResult<usize> {
    let n: i64 = conn.query_row(
        "SELECT count(*) FROM app_records WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL",
        params![space_id, object_id],
        |r| r.get(0),
    )?;
    Ok(n.max(0) as usize)
}

#[allow(clippy::too_many_arguments)]
fn merge_property<T: Clone + PartialEq + Serialize>(
    universal_id: &str,
    object_id: &str,
    field_id: Option<&str>,
    property: &str,
    base: &T,
    incoming: &T,
    enterprise: &T,
    resolutions: &HashMap<String, String>,
    decisions: &mut Vec<MergeDecision>,
    conflicts: &mut Vec<MergeConflict>,
) -> T {
    if enterprise == incoming {
        return enterprise.clone();
    }
    if enterprise == base && incoming != base {
        decisions.push(MergeDecision {
            action: "fast_forward_update".into(),
            universal_id: universal_id.to_owned(),
            object_id: object_id.to_owned(),
            field_id: field_id.map(str::to_owned),
            property: Some(property.to_owned()),
            populated_records: None,
            detail: format!("未定制属性 {property} 自动快进至新模板值"),
        });
        return incoming.clone();
    }
    if incoming == base && enterprise != base {
        decisions.push(MergeDecision {
            action: "preserved_enterprise".into(),
            universal_id: universal_id.to_owned(),
            object_id: object_id.to_owned(),
            field_id: field_id.map(str::to_owned),
            property: Some(property.to_owned()),
            populated_records: None,
            detail: format!("保留企业对 {property} 的自定义修改"),
        });
        return enterprise.clone();
    }

    // Genuine 3-way conflict: enterprise != base && incoming != base && enterprise != incoming!
    let conflict_key = format!("{universal_id}:{property}");
    if let Some(choice) = resolutions.get(&conflict_key)
        && choice == "take_template"
    {
        decisions.push(MergeDecision {
            action: "conflict_took_template".into(),
            universal_id: universal_id.to_owned(),
            object_id: object_id.to_owned(),
            field_id: field_id.map(str::to_owned),
            property: Some(property.to_owned()),
            populated_records: None,
            detail: format!("冲突 {property} 按决议采用新模板值"),
        });
        return incoming.clone();
    }
    conflicts.push(MergeConflict {
        universal_id: universal_id.to_owned(),
        object_id: object_id.to_owned(),
        field_id: field_id.map(str::to_owned),
        property: property.to_owned(),
        base_value: serde_json::to_value(base).unwrap_or(Value::Null),
        template_value: serde_json::to_value(incoming).unwrap_or(Value::Null),
        enterprise_value: serde_json::to_value(enterprise).unwrap_or(Value::Null),
    });
    decisions.push(MergeDecision {
        action: "conflict_kept_enterprise".into(),
        universal_id: universal_id.to_owned(),
        object_id: object_id.to_owned(),
        field_id: field_id.map(str::to_owned),
        property: Some(property.to_owned()),
        populated_records: None,
        detail: format!("属性 {property} 存在三方冲突，默认保留企业当前值"),
    });
    enterprise.clone()
}

pub(crate) fn plan_template_upgrade(
    conn: &Connection,
    input: &Value,
) -> BusinessResult<ComputedUpgradePlan> {
    check_immutable_safety_boundary(input)?;

    let definition_id = input
        .get("definitionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_DEFINITION_ID)
        .to_owned();

    let (base_revision, enterprise_doc) = load_definition(conn, &definition_id)?;
    let space_id = enterprise_doc.effective_space_id().to_owned();

    // Load base template O (explicit override or latest installed template manifest).
    let base_template: TemplateSchemaSnapshot = if let Some(raw_base) = input.get("baseTemplate") {
        serde_json::from_value(raw_base.clone()).map_err(|err| {
            BusinessError::bad_request("invalid_base_template", format!("baseTemplate 无效: {err}"))
        })?
    } else {
        let manifest_raw: Option<String> = conn
            .prepare_cached(
                "SELECT manifest_json FROM business_template_installs
                 ORDER BY installed_at DESC LIMIT 1",
            )?
            .query_row([], |r| r.get(0))
            .optional()?;
        manifest_raw
            .and_then(|s| serde_json::from_str::<TemplateSchemaSnapshot>(&s).ok())
            .unwrap_or_default()
    };

    let incoming_template: TemplateSchemaSnapshot = serde_json::from_value(
        input
            .get("incomingTemplate")
            .cloned()
            .ok_or_else(|| BusinessError::bad_request("invalid_input", "缺少 incomingTemplate"))?,
    )
    .map_err(|err| {
        BusinessError::bad_request(
            "invalid_incoming_template",
            format!("incomingTemplate 无效: {err}"),
        )
    })?;

    let resolutions: HashMap<String, String> = input
        .get("resolutions")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect()
        })
        .unwrap_or_default();

    let base_objs: HashMap<&str, &ObjectDef> = base_template
        .objects
        .iter()
        .map(|o| (o.universal_id.as_str(), o))
        .collect();
    let incoming_objs: HashMap<&str, &ObjectDef> = incoming_template
        .objects
        .iter()
        .map(|o| (o.universal_id.as_str(), o))
        .collect();
    let ent_objs: HashMap<&str, &ObjectDef> = enterprise_doc
        .objects
        .iter()
        .map(|o| (o.universal_id.as_str(), o))
        .collect();

    let mut decisions = Vec::new();
    let mut conflicts = Vec::new();
    let mut detached_to_custom = Vec::new();
    let mut merged_objects: Vec<ObjectDef> = Vec::new();
    let mut handled_uids: HashSet<String> = HashSet::new();

    // 1. Walk existing enterprise objects in order.
    for e_obj in &enterprise_doc.objects {
        handled_uids.insert(e_obj.universal_id.clone());
        let o_opt = base_objs.get(e_obj.universal_id.as_str()).copied();
        let t_opt = incoming_objs.get(e_obj.universal_id.as_str()).copied();

        match (o_opt, t_opt) {
            // Pure enterprise custom object -> always preserve untouched!
            (None, None) => {
                decisions.push(MergeDecision {
                    action: "preserved_custom".into(),
                    universal_id: e_obj.universal_id.clone(),
                    object_id: e_obj.id.clone(),
                    field_id: None,
                    property: None,
                    populated_records: None,
                    detail: "保留企业自建业务对象".into(),
                });
                merged_objects.push(e_obj.clone());
            }
            // Template removed an object that previously came from base template O!
            (Some(o_obj), None) => {
                let live_count = count_live_object_records(conn, &space_id, &e_obj.id)?;
                let mut kept = e_obj.clone();
                if live_count > 0 || e_obj != o_obj || e_obj.origin == DefinitionOrigin::Custom {
                    kept.origin = DefinitionOrigin::Custom;
                    kept.status = DefinitionStatus::Active;
                    let dec = MergeDecision {
                        action: "detach_to_custom".into(),
                        universal_id: e_obj.universal_id.clone(),
                        object_id: e_obj.id.clone(),
                        field_id: None,
                        property: None,
                        populated_records: Some(live_count),
                        detail: format!(
                            "新模板移除了对象「{}」，因含 {live_count} 条记录或已定制，自动转为企业自定义对象（不删数据）",
                            e_obj.id
                        ),
                    };
                    detached_to_custom.push(dec.clone());
                    decisions.push(dec);
                } else {
                    kept.status = DefinitionStatus::Archived;
                    decisions.push(MergeDecision {
                        action: "archive_removed_empty".into(),
                        universal_id: e_obj.universal_id.clone(),
                        object_id: e_obj.id.clone(),
                        field_id: None,
                        property: None,
                        populated_records: Some(0),
                        detail: format!("新模板移除空对象「{}」，无损归档", e_obj.id),
                    });
                }
                merged_objects.push(kept);
            }
            // Object exists in incoming template T (and possibly base O): merge object & fields!
            (o_opt, Some(t_obj)) => {
                let o_ref = o_opt.unwrap_or(t_obj);
                let mut m_obj = e_obj.clone();
                m_obj.label = merge_property(
                    &e_obj.universal_id,
                    &e_obj.id,
                    None,
                    "label",
                    &o_ref.label,
                    &t_obj.label,
                    &e_obj.label,
                    &resolutions,
                    &mut decisions,
                    &mut conflicts,
                );
                m_obj.subject_scope = merge_property(
                    &e_obj.universal_id,
                    &e_obj.id,
                    None,
                    "subjectScope",
                    &o_ref.subject_scope,
                    &t_obj.subject_scope,
                    &e_obj.subject_scope,
                    &resolutions,
                    &mut decisions,
                    &mut conflicts,
                );

                let o_fields: HashMap<&str, &FieldDef> = o_opt
                    .map(|o| {
                        o.fields
                            .iter()
                            .map(|f| (f.universal_id.as_str(), f))
                            .collect()
                    })
                    .unwrap_or_default();
                let t_fields: HashMap<&str, &FieldDef> = t_obj
                    .fields
                    .iter()
                    .map(|f| (f.universal_id.as_str(), f))
                    .collect();

                let mut merged_fields = Vec::new();
                let mut handled_field_uids: HashSet<String> = HashSet::new();

                for e_f in &e_obj.fields {
                    handled_field_uids.insert(e_f.universal_id.clone());
                    let of_opt = o_fields.get(e_f.universal_id.as_str()).copied();
                    let tf_opt = t_fields.get(e_f.universal_id.as_str()).copied();

                    match (of_opt, tf_opt) {
                        // Enterprise custom field -> preserve!
                        (None, None) => {
                            decisions.push(MergeDecision {
                                action: "preserved_custom".into(),
                                universal_id: e_f.universal_id.clone(),
                                object_id: e_obj.id.clone(),
                                field_id: Some(e_f.id.clone()),
                                property: None,
                                populated_records: None,
                                detail: format!("保留企业自建字段「{}.{}」", e_obj.id, e_f.id),
                            });
                            merged_fields.push(e_f.clone());
                        }
                        // Field removed in incoming template T!
                        (Some(o_f), None) => {
                            let populated =
                                count_populated_field_records(conn, &space_id, &e_obj.id, &e_f.id)?;
                            let mut kept = e_f.clone();
                            if populated > 0 || e_f != o_f || e_f.origin == DefinitionOrigin::Custom
                            {
                                kept.origin = DefinitionOrigin::Custom;
                                kept.status = DefinitionStatus::Active;
                                let dec = MergeDecision {
                                    action: "detach_to_custom".into(),
                                    universal_id: e_f.universal_id.clone(),
                                    object_id: e_obj.id.clone(),
                                    field_id: Some(e_f.id.clone()),
                                    property: None,
                                    populated_records: Some(populated),
                                    detail: format!(
                                        "新模板移除了含数据字段「{}.{}」({populated} 条记录)，已自动转为 origin=custom（detach_to_custom）",
                                        e_obj.id, e_f.id
                                    ),
                                };
                                detached_to_custom.push(dec.clone());
                                decisions.push(dec);
                            } else {
                                kept.status = DefinitionStatus::Archived;
                                decisions.push(MergeDecision {
                                    action: "archive_removed_empty".into(),
                                    universal_id: e_f.universal_id.clone(),
                                    object_id: e_obj.id.clone(),
                                    field_id: Some(e_f.id.clone()),
                                    property: None,
                                    populated_records: Some(0),
                                    detail: format!(
                                        "新模板移除了无数据字段「{}.{}」，无损归档",
                                        e_obj.id, e_f.id
                                    ),
                                });
                            }
                            merged_fields.push(kept);
                        }
                        // Field present in T (and O or newly matched by universalId) -> property-level 3-way merge!
                        (of_opt, Some(t_f)) => {
                            let o_f = of_opt.unwrap_or(t_f);
                            let mut mf = e_f.clone();
                            mf.label = merge_property(
                                &e_f.universal_id,
                                &e_obj.id,
                                Some(&e_f.id),
                                "label",
                                &o_f.label,
                                &t_f.label,
                                &e_f.label,
                                &resolutions,
                                &mut decisions,
                                &mut conflicts,
                            );
                            mf.field_type = merge_property(
                                &e_f.universal_id,
                                &e_obj.id,
                                Some(&e_f.id),
                                "type",
                                &o_f.field_type,
                                &t_f.field_type,
                                &e_f.field_type,
                                &resolutions,
                                &mut decisions,
                                &mut conflicts,
                            );
                            mf.required = merge_property(
                                &e_f.universal_id,
                                &e_obj.id,
                                Some(&e_f.id),
                                "required",
                                &o_f.required,
                                &t_f.required,
                                &e_f.required,
                                &resolutions,
                                &mut decisions,
                                &mut conflicts,
                            );
                            mf.indexed = merge_property(
                                &e_f.universal_id,
                                &e_obj.id,
                                Some(&e_f.id),
                                "indexed",
                                &o_f.indexed,
                                &t_f.indexed,
                                &e_f.indexed,
                                &resolutions,
                                &mut decisions,
                                &mut conflicts,
                            );
                            mf.options = merge_property(
                                &e_f.universal_id,
                                &e_obj.id,
                                Some(&e_f.id),
                                "options",
                                &o_f.options,
                                &t_f.options,
                                &e_f.options,
                                &resolutions,
                                &mut decisions,
                                &mut conflicts,
                            );
                            mf.target_object = merge_property(
                                &e_f.universal_id,
                                &e_obj.id,
                                Some(&e_f.id),
                                "targetObject",
                                &o_f.target_object,
                                &t_f.target_object,
                                &e_f.target_object,
                                &resolutions,
                                &mut decisions,
                                &mut conflicts,
                            );
                            mf.on_delete = merge_property(
                                &e_f.universal_id,
                                &e_obj.id,
                                Some(&e_f.id),
                                "onDelete",
                                &o_f.on_delete,
                                &t_f.on_delete,
                                &e_f.on_delete,
                                &resolutions,
                                &mut decisions,
                                &mut conflicts,
                            );
                            merged_fields.push(mf);
                        }
                    }
                }

                // Add brand-new fields introduced by incoming template T!
                for t_f in &t_obj.fields {
                    if !handled_field_uids.contains(&t_f.universal_id) {
                        let mut added = t_f.clone();
                        added.origin = DefinitionOrigin::Template;
                        decisions.push(MergeDecision {
                            action: "fast_forward_add".into(),
                            universal_id: added.universal_id.clone(),
                            object_id: e_obj.id.clone(),
                            field_id: Some(added.id.clone()),
                            property: None,
                            populated_records: None,
                            detail: format!("新增模板字段「{}.{}」", e_obj.id, added.id),
                        });
                        merged_fields.push(added);
                    }
                }

                m_obj.fields = merged_fields;
                merged_objects.push(m_obj);
            }
        }
    }

    // 2. Add brand-new objects introduced by incoming template T!
    for t_obj in &incoming_template.objects {
        if !handled_uids.contains(&t_obj.universal_id)
            && !ent_objs.contains_key(t_obj.universal_id.as_str())
        {
            let mut added = t_obj.clone();
            added.origin = DefinitionOrigin::Template;
            for f in &mut added.fields {
                f.origin = DefinitionOrigin::Template;
            }
            decisions.push(MergeDecision {
                action: "fast_forward_add".into(),
                universal_id: added.universal_id.clone(),
                object_id: added.id.clone(),
                field_id: None,
                property: None,
                populated_records: None,
                detail: format!("新增模板对象「{}」", added.id),
            });
            merged_objects.push(added);
        }
    }

    // 3. Merge views (preserve all personal & custom views; add new template views).
    let mut merged_views = enterprise_doc.views.clone();
    let existing_view_uids: HashSet<String> = merged_views
        .iter()
        .filter_map(|v| v.universal_id.clone())
        .collect();
    let existing_view_ids: HashSet<String> = merged_views.iter().map(|v| v.id.clone()).collect();
    for tv in &incoming_template.views {
        let already = tv
            .universal_id
            .as_ref()
            .is_some_and(|uid| existing_view_uids.contains(uid))
            || existing_view_ids.contains(&tv.id);
        if !already {
            let mut added_v = tv.clone();
            added_v.origin = DefinitionOrigin::Template;
            added_v.scope = ViewScope::Enterprise;
            added_v.owner_user_id = None;
            merged_views.push(added_v);
        }
    }

    let mut merged_doc = enterprise_doc.clone();
    if !incoming_template.template_id.is_empty() {
        merged_doc.template_id = Some(incoming_template.template_id.clone());
    }
    if !incoming_template.template_version.is_empty() {
        merged_doc.template_version = Some(incoming_template.template_version.clone());
    }
    if !incoming_template.title.is_empty() && merged_doc.title == base_template.title {
        merged_doc.title = incoming_template.title.clone();
    }
    merged_doc.objects = merged_objects;
    merged_doc.views = merged_views;
    validate_definition(&merged_doc)?;

    let mut warnings = Vec::new();
    if !conflicts.is_empty() {
        warnings.push(format!(
            "检测到 {} 项三方合并冲突（已默认保留企业值，可传入 resolutions 显式覆盖）",
            conflicts.len()
        ));
    }
    if !detached_to_custom.is_empty() {
        warnings.push(format!(
            "{} 项被模板移除但包含业务数据的字段/对象已自动转为企业自定义（detach_to_custom）",
            detached_to_custom.len()
        ));
    }

    let canonical_plan = json!({
        "commandId": "template.upgrade_apply",
        "definitionId": definition_id,
        "baseRevision": base_revision,
        "incomingTemplate": incoming_template,
        "mergedDefinition": merged_doc,
        "conflictCount": conflicts.len(),
    });
    let plan_digest = sha256_hex(canonical_json(&canonical_plan).as_bytes());
    let preview_data = json!({
        "definitionId": definition_id,
        "baseRevision": base_revision,
        "nextRevision": base_revision + 1,
        "planDigest": plan_digest,
        "hasConflicts": !conflicts.is_empty(),
        "conflicts": conflicts,
        "decisions": decisions,
        "detachedToCustom": detached_to_custom,
        "before": enterprise_doc,
        "after": merged_doc,
        "warnings": warnings,
    });

    Ok(ComputedUpgradePlan {
        definition_id,
        base_revision,
        merged_doc,
        incoming_template,
        decisions,
        conflicts,
        detached_to_custom,
        canonical_plan,
        preview_data,
        warnings,
    })
}

pub(crate) fn execute_template_upgrade(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    plan: &Value,
    now: i64,
) -> BusinessResult<Value> {
    let definition_id = plan
        .get("definitionId")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_DEFINITION_ID);
    let base_revision = plan
        .get("baseRevision")
        .and_then(Value::as_i64)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 baseRevision"))?;
    let merged_doc: BusinessDefinitionDoc = serde_json::from_value(
        plan.get("mergedDefinition")
            .cloned()
            .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 mergedDefinition"))?,
    )
    .map_err(|_| BusinessError::bad_request("invalid_plan", "mergedDefinition 解析失败"))?;
    let incoming_template: TemplateSchemaSnapshot = serde_json::from_value(
        plan.get("incomingTemplate")
            .cloned()
            .unwrap_or_else(|| json!({})),
    )
    .unwrap_or_default();

    validate_definition(&merged_doc)?;
    let (next_rev, digest) = persist_definition_revision(
        tx,
        definition_id,
        base_revision,
        &merged_doc,
        &format!(
            "3-way template upgrade to {} v{}",
            incoming_template.template_id, incoming_template.template_version
        ),
        &actor.user_id,
        now,
    )?;

    // Record the new template baseline in `business_template_installs` for future upgrades!
    let install_id = format!("tpl_{}", Uuid::new_v4().simple());
    let tpl_id = if incoming_template.template_id.is_empty() {
        merged_doc
            .template_id
            .clone()
            .unwrap_or_else(|| "custom".into())
    } else {
        incoming_template.template_id.clone()
    };
    let tpl_ver = if incoming_template.template_version.is_empty() {
        "1.0.0".into()
    } else {
        incoming_template.template_version.clone()
    };
    let manifest_json =
        canonical_json(&serde_json::to_value(&incoming_template).unwrap_or_else(|_| json!({})));
    tx.execute(
        "INSERT INTO business_template_installs(
            install_id, template_id, template_version, definition_revision,
            manifest_json, installed_by, installed_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            install_id,
            tpl_id,
            tpl_ver,
            next_rev,
            manifest_json,
            &actor.user_id,
            now,
        ],
    )?;

    // Sync any newly added indexed fields.
    let space_id = merged_doc.effective_space_id();
    ensure_business_space(tx, space_id, &actor.user_id, now)?;
    for obj in &merged_doc.objects {
        if obj.status != DefinitionStatus::Active {
            continue;
        }
        let live_count: i64 = tx.query_row(
            "SELECT count(*) FROM app_records WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL",
            params![space_id, &obj.id],
            |r| r.get(0),
        )?;
        for field in &obj.fields {
            if field.status == DefinitionStatus::Active && field.indexed {
                if (live_count.max(0) as usize) <= SYNC_BACKFILL_THRESHOLD {
                    rebuild_field_index_sync(tx, space_id, &obj.id, field, now)?;
                } else {
                    enqueue_backfill_chunk_in_tx(
                        tx,
                        space_id,
                        &actor.user_id,
                        definition_id,
                        next_rev,
                        &obj.id,
                        &field.id,
                        None,
                        now,
                    )?;
                }
            }
        }
    }

    Ok(json!({
        "installId": install_id,
        "definitionId": definition_id,
        "definitionRevision": next_rev,
        "digest": digest,
        "templateId": tpl_id,
        "templateVersion": tpl_ver,
        "definition": merged_doc,
    }))
}

// ============================================================================
// Pure Template Export (`template.export`, R0 — Zero Business Data / Secrets)
// ============================================================================

const EXPORT_ALWAYS_STRIPPED_KEYS: &[&str] = &[
    "accountid",
    "account_id",
    "userid",
    "user_id",
    "owneruserid",
    "owner_user_id",
    "owneremployeeid",
    "createdby",
    "created_by",
    "updatedby",
    "updated_by",
    "token",
    "secret",
    "password",
    "privatekey",
    "private_key",
    "servernonce",
    "apikey",
    "api_key",
    "phone",
    "email",
];

const EXPORT_ENTITY_ID_KEYS: &[&str] = &[
    "memberid",
    "member_id",
    "employeeid",
    "employee_id",
    "assigneeemployeeid",
];

fn is_template_placeholder(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| s.trim().starts_with("{{") && s.trim().ends_with("}}"))
}

fn scrub_template_export(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = BTreeMap::new();
            for (k, v) in map {
                let norm = k.to_ascii_lowercase();
                if EXPORT_ALWAYS_STRIPPED_KEYS.contains(&norm.as_str()) {
                    continue;
                }
                if EXPORT_ENTITY_ID_KEYS.contains(&norm.as_str()) && !is_template_placeholder(&v) {
                    continue;
                }
                out.insert(k, scrub_template_export(v));
            }
            let mut clean = Map::with_capacity(out.len());
            for (k, v) in out {
                clean.insert(k, v);
            }
            Value::Object(clean)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(scrub_template_export).collect()),
        other => other,
    }
}

/// R0 read-only pure template export: strips ALL business records, employees, members,
/// personal views, secrets, and `account_id`s.
pub(crate) fn export_pure_template(
    conn: &Connection,
    input: &Value,
    now: i64,
) -> BusinessResult<Value> {
    let definition_id = input
        .get("definitionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_DEFINITION_ID);
    let (def_rev, doc) = load_definition(conn, definition_id)?;

    let export_objects: Vec<ObjectDef> = doc
        .objects
        .iter()
        .filter(|o| o.status == DefinitionStatus::Active)
        .map(|o| {
            let mut clean_o = o.clone();
            clean_o.archived_at = None;
            clean_o.fields = o
                .fields
                .iter()
                .filter(|f| f.status == DefinitionStatus::Active)
                .map(|f| {
                    let mut clean_f = f.clone();
                    clean_f.archived_at = None;
                    clean_f
                })
                .collect();
            clean_o
        })
        .collect();

    // Only export enterprise views (strip all personal views and ownerUserId!).
    let export_views: Vec<ViewDef> = doc
        .views
        .iter()
        .filter(|v| v.status == DefinitionStatus::Active && v.scope == ViewScope::Enterprise)
        .map(|v| {
            let mut clean_v = v.clone();
            clean_v.owner_user_id = None;
            clean_v
        })
        .collect();

    // Export pure service catalog definitions (zero member/employee bindings).
    let services: Vec<Value> = {
        let mut stmt = conn.prepare_cached(
            "SELECT service_id, universal_id, name, name_en, module_key, description,
                    unit_minutes, default_capacity, price_cents, origin
             FROM business_services
             WHERE status='active'
             ORDER BY service_id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(json!({
                "serviceId": r.get::<_, String>(0)?,
                "universalId": r.get::<_, Option<String>>(1)?,
                "name": r.get::<_, String>(2)?,
                "nameEn": r.get::<_, String>(3)?,
                "moduleKey": r.get::<_, String>(4)?,
                "description": r.get::<_, String>(5)?,
                "unitMinutes": r.get::<_, i64>(6)?,
                "defaultCapacity": r.get::<_, i64>(7)?,
                "priceCents": r.get::<_, i64>(8)?,
                "origin": r.get::<_, String>(9)?,
            }))
        })?;
        rows.collect::<rusqlite::Result<_>>()?
    };

    // Export pure declarative rule templates (disabled by default, zero creator/account IDs, zero run logs).
    let rules: Vec<Value> = {
        let mut stmt = conn.prepare_cached(
            "SELECT object_id, name, event_kind, watch_fields_json, filter_ast_json,
                    action_command_id, action_template_json, max_per_hour
             FROM business_rules
             ORDER BY rule_id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let watch_raw: String = r.get(3)?;
            let filter_raw: String = r.get(4)?;
            let action_raw: String = r.get(6)?;
            Ok(json!({
                "objectId": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "eventKind": r.get::<_, String>(2)?,
                "watchFields": serde_json::from_str::<Value>(&watch_raw).unwrap_or_else(|_| json!([])),
                "filterAst": serde_json::from_str::<Value>(&filter_raw).unwrap_or_else(|_| json!({})),
                "actionCommandId": r.get::<_, String>(5)?,
                "actionTemplate": serde_json::from_str::<Value>(&action_raw).unwrap_or_else(|_| json!({})),
                "maxPerHour": r.get::<_, i64>(7)?,
                "enabled": false,
            }))
        })?;
        rows.collect::<rusqlite::Result<_>>()?
    };

    let raw_export = json!({
        "schemaFormat": "value-brand-template-v1",
        "templateId": doc.template_id.clone().unwrap_or_else(|| "custom_export".into()),
        "templateVersion": doc.template_version.clone().unwrap_or_else(|| format!("1.0.{def_rev}")),
        "title": doc.title,
        "exportedAt": now,
        "roles": doc.roles,
        "memberTiers": doc.member_tiers,
        "objects": export_objects,
        "views": export_views,
        "services": services,
        "rules": rules,
        "containsBusinessData": false,
    });

    Ok(scrub_template_export(raw_export))
}
