//! Zero-DDL Dynamic Records (`app_records`), Synchronous Secondary Projections
//! (`business_field_index` & `business_record_links`), Relation Integrity (`onDelete`),
//! Subject ACL Isolation, and Fast Indexed / Relation-Join Querying (ADR 0027).
use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension, Transaction, params, types::Value as SqlValue};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::{
    rules,
    schema::{
        BusinessDefinitionDoc, DefinitionStatus, FieldDef, FieldType, ObjectDef, ObjectStorage,
        RelationOnDelete, SubjectScope, canonical_target_object, extract_index_values,
        load_definition, parse_date_epoch_ms, parse_datetime_epoch_ms, project_visible_body,
        validate_field_value,
    },
};
use crate::{
    business::{
        BusinessError, BusinessResult, VerifiedActor, json_field_or_empty_obj,
        template::DEFAULT_DEFINITION_ID,
    },
    dataspace::{is_safe_name, notify_auth_change, validate_json_value},
};

// ============================================================================
// Caller ACL Scope & Workspace DataSpace Provisioning
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CallerScope {
    SpaceWide { can_write: bool },
    SubjectOnly { subject_id: String, can_write: bool },
}

impl CallerScope {
    pub fn can_write(&self) -> bool {
        match self {
            Self::SpaceWide { can_write } | Self::SubjectOnly { can_write, .. } => *can_write,
        }
    }

    pub fn subject_id(&self) -> Option<&str> {
        match self {
            Self::SpaceWide { .. } => None,
            Self::SubjectOnly { subject_id, .. } => Some(subject_id.as_str()),
        }
    }
}

pub(crate) fn resolve_caller_scope(
    conn: &Connection,
    actor: &VerifiedActor,
    space_id: &str,
) -> BusinessResult<CallerScope> {
    // 1. Explicit DataSpace membership takes precedence (enforces subject-scoped grants & viewers).
    let member_row: Option<(String, Option<String>)> = conn
        .prepare_cached(
            "SELECT role, subject_id FROM data_space_members
             WHERE space_id=?1 AND user_id=?2 AND revoked_at IS NULL",
        )?
        .query_row(params![space_id, &actor.user_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;
    if let Some((role, subject_id)) = member_row {
        let can_write = matches!(role.as_str(), "owner" | "editor");
        return Ok(match subject_id {
            Some(sid) if !sid.trim().is_empty() => CallerScope::SubjectOnly {
                subject_id: sid,
                can_write,
            },
            _ => CallerScope::SpaceWide { can_write },
        });
    }

    // 2. Admins, managers, ops, and active employees receive space-wide access.
    if actor.is_admin_or_manager() {
        return Ok(CallerScope::SpaceWide { can_write: true });
    }
    let active_employee: bool = conn
        .prepare_cached("SELECT 1 FROM business_employees WHERE account_id=?1 AND status='active'")?
        .exists([&actor.user_id])?;
    if active_employee {
        return Ok(CallerScope::SpaceWide { can_write: true });
    }

    // 3. Account bound to a non-archived business member receives strict subject-scoped access!
    let bound_member_id: Option<String> = conn
        .prepare_cached(
            "SELECT member_id FROM business_members
             WHERE account_id=?1 AND status<>'archived'",
        )?
        .query_row([&actor.user_id], |r| r.get(0))
        .optional()?;
    if let Some(member_id) = bound_member_id {
        return Ok(CallerScope::SubjectOnly {
            subject_id: member_id,
            can_write: true,
        });
    }

    Err(BusinessError::forbidden(
        "forbidden_business_role",
        "当前账号无权访问该业务数据空间",
    ))
}

/// Ensures the workspace `data_spaces` row and caller membership exist inside the write transaction.
pub(crate) fn ensure_business_space(
    tx: &Transaction<'_>,
    space_id: &str,
    owner_user_id: &str,
    now: i64,
) -> BusinessResult<()> {
    tx.execute(
        "INSERT OR IGNORE INTO data_spaces(
            space_id, app_id, owner_id, mode, title,
            head_seq, min_retained_seq, schema_version, mergeable_fields_json,
            created_at, updated_at, deleted_at
         ) VALUES (?1, 'business_core', ?2, 'shared', 'Business Workspace', 0, 0, 1, '[]', ?3, ?3, NULL)",
        params![space_id, owner_user_id, now],
    )?;

    let grant_id = format!("grt_{}", Uuid::new_v4().simple());
    tx.execute(
        "INSERT OR IGNORE INTO data_space_members(
            space_id, user_id, role, grant_id, subject_id, joined_seq, invited_by, created_at, revoked_at
         ) VALUES (?1, ?2, 'owner', ?3, NULL, 0, ?2, ?4, NULL)",
        params![space_id, owner_user_id, grant_id, now],
    )?;
    Ok(())
}

fn ensure_actor_space_member(
    tx: &Transaction<'_>,
    space_id: &str,
    actor: &VerifiedActor,
    scope: &CallerScope,
    now: i64,
) -> BusinessResult<()> {
    ensure_business_space(tx, space_id, &actor.user_id, now)?;
    let (role, subj) = match scope {
        CallerScope::SpaceWide { can_write } => {
            (if *can_write { "editor" } else { "viewer" }, None)
        }
        CallerScope::SubjectOnly {
            subject_id,
            can_write,
        } => (
            if *can_write { "editor" } else { "viewer" },
            Some(subject_id.as_str()),
        ),
    };
    let grant_id = format!("grt_{}", Uuid::new_v4().simple());
    tx.execute(
        "INSERT OR IGNORE INTO data_space_members(
            space_id, user_id, role, grant_id, subject_id, joined_seq, invited_by, created_at, revoked_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?2, ?6, NULL)",
        params![space_id, &actor.user_id, role, grant_id, subj, now],
    )?;
    Ok(())
}

// ============================================================================
// Relation Target Validation (Uniform `invalid_relation_target`, Zero Oracle)
// ============================================================================

fn invalid_relation_target_err(field_id: &str) -> BusinessError {
    BusinessError::bad_request("invalid_relation_target", "关联目标不存在或无权访问")
        .with_details(json!({ "fieldId": field_id }))
}

pub(crate) fn verify_relation_target(
    conn: &Connection,
    doc: &BusinessDefinitionDoc,
    space_id: &str,
    target_object: &str,
    dst_id: &str,
    scope: &CallerScope,
    field_id: &str,
) -> BusinessResult<String> {
    let dst_canonical = canonical_target_object(target_object);
    let visible = match dst_canonical.as_str() {
        "business_members" => {
            let exists: bool = conn
                .prepare_cached(
                    "SELECT 1 FROM business_members WHERE member_id=?1 AND status<>'archived'",
                )?
                .exists([dst_id])?;
            if !exists {
                false
            } else {
                match scope {
                    CallerScope::SpaceWide { .. } => true,
                    CallerScope::SubjectOnly { subject_id, .. } => subject_id == dst_id,
                }
            }
        }
        "business_employees" => conn
            .prepare_cached(
                "SELECT 1 FROM business_employees WHERE employee_id=?1 AND status<>'archived'",
            )?
            .exists([dst_id])?,
        "business_services" => conn
            .prepare_cached(
                "SELECT 1 FROM business_services WHERE service_id=?1 AND status='active'",
            )?
            .exists([dst_id])?,
        "business_teams" => conn
            .prepare_cached("SELECT 1 FROM business_teams WHERE team_id=?1 AND status='active'")?
            .exists([dst_id])?,
        "business_appointments" => {
            let row: Option<String> = conn
                .prepare_cached(
                    "SELECT member_id FROM business_appointments
                     WHERE appointment_id=?1 AND status<>'cancelled'",
                )?
                .query_row([dst_id], |r| r.get(0))
                .optional()?;
            match (row, scope) {
                (Some(_), CallerScope::SpaceWide { .. }) => true,
                (Some(mid), CallerScope::SubjectOnly { subject_id, .. }) => &mid == subject_id,
                (None, _) => false,
            }
        }
        "business_tasks" => {
            let row: Option<Option<String>> = conn
                .prepare_cached(
                    "SELECT member_id FROM business_tasks
                     WHERE task_id=?1 AND status<>'cancelled'",
                )?
                .query_row([dst_id], |r| r.get(0))
                .optional()?;
            match (row, scope) {
                (Some(_), CallerScope::SpaceWide { .. }) => true,
                (Some(Some(mid)), CallerScope::SubjectOnly { subject_id, .. }) => {
                    &mid == subject_id
                }
                _ => false,
            }
        }
        dynamic_obj_id => {
            let target_def = doc
                .find_object(dynamic_obj_id)
                .filter(|o| o.status == DefinitionStatus::Active);
            let Some(target_def) = target_def else {
                return Err(invalid_relation_target_err(field_id));
            };
            let rec_subject: Option<Option<String>> = conn
                .prepare_cached(
                    "SELECT subject_id FROM app_records
                     WHERE space_id=?1 AND collection=?2 AND record_id=?3 AND deleted_at IS NULL",
                )?
                .query_row(params![space_id, dynamic_obj_id, dst_id], |r| r.get(0))
                .optional()?;
            match (rec_subject, scope) {
                (Some(_), CallerScope::SpaceWide { .. }) => true,
                (Some(Some(rs)), CallerScope::SubjectOnly { subject_id, .. }) => &rs == subject_id,
                (Some(None), CallerScope::SubjectOnly { .. }) => {
                    target_def.subject_scope == SubjectScope::None
                }
                (None, _) => false,
            }
        }
    };

    if !visible {
        return Err(invalid_relation_target_err(field_id));
    }
    Ok(dst_canonical)
}

// ============================================================================
// Synchronous Secondary Projection Maintenance (`business_field_index` & `business_record_links`)
// ============================================================================

pub(crate) fn sync_field_index_for_record(
    tx: &Transaction<'_>,
    space_id: &str,
    obj_def: &ObjectDef,
    record_id: &str,
    subject_id: Option<&str>,
    body: &Value,
    now: i64,
) -> BusinessResult<()> {
    tx.prepare_cached(
        "DELETE FROM business_field_index
         WHERE space_id=?1 AND object_id=?2 AND record_id=?3",
    )?
    .execute(params![space_id, &obj_def.id, record_id])?;

    for field in obj_def.active_fields().filter(|f| f.indexed) {
        let val = body.get(&field.id).unwrap_or(&Value::Null);
        if let Some((val_text, val_num)) = extract_index_values(field, val) {
            tx.prepare_cached(
                "INSERT INTO business_field_index(
                    space_id, object_id, field_id, val_text, val_num,
                    record_id, subject_id, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?
            .execute(params![
                space_id,
                &obj_def.id,
                &field.id,
                val_text,
                val_num,
                record_id,
                subject_id,
                now,
            ])?;
        }
    }
    Ok(())
}

pub(crate) fn rebuild_field_index_sync(
    tx: &Transaction<'_>,
    space_id: &str,
    object_id: &str,
    field_def: &FieldDef,
    _now: i64,
) -> BusinessResult<usize> {
    tx.execute(
        "DELETE FROM business_field_index
         WHERE space_id=?1 AND object_id=?2 AND field_id=?3",
        params![space_id, object_id, &field_def.id],
    )?;

    let rows: Vec<(String, Option<String>, String, i64)> = {
        let mut stmt = tx.prepare_cached(
            "SELECT record_id, subject_id, body_json, updated_at
             FROM app_records
             WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL
             ORDER BY record_id ASC",
        )?;
        let mapped = stmt.query_map(params![space_id, object_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?;
        mapped.collect::<rusqlite::Result<_>>()?
    };

    let mut count = 0usize;
    for (record_id, subject_id, body_raw, updated_at) in rows {
        let body = json_field_or_empty_obj(&body_raw);
        let val = body.get(&field_def.id).unwrap_or(&Value::Null);
        if let Some((val_text, val_num)) = extract_index_values(field_def, val) {
            tx.prepare_cached(
                "INSERT INTO business_field_index(
                    space_id, object_id, field_id, val_text, val_num,
                    record_id, subject_id, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?
            .execute(params![
                space_id,
                object_id,
                &field_def.id,
                val_text,
                val_num,
                &record_id,
                subject_id,
                updated_at,
            ])?;
            count += 1;
        }
    }
    Ok(count)
}

pub(crate) fn sync_record_links_for_record(
    tx: &Transaction<'_>,
    space_id: &str,
    obj_def: &ObjectDef,
    record_id: &str,
    body: &Value,
    now: i64,
) -> BusinessResult<()> {
    tx.prepare_cached(
        "DELETE FROM business_record_links
         WHERE space_id=?1 AND src_object=?2 AND src_id=?3",
    )?
    .execute(params![space_id, &obj_def.id, record_id])?;

    for field in obj_def
        .active_fields()
        .filter(|f| f.field_type == FieldType::Relation)
    {
        let Some(target) = field.target_object.as_deref() else {
            continue;
        };
        let Some(dst_id) = body
            .get(&field.id)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let dst_object = canonical_target_object(target);
        let on_delete = field.on_delete.unwrap_or(RelationOnDelete::Restrict);
        tx.prepare_cached(
            "INSERT OR REPLACE INTO business_record_links(
                space_id, src_object, src_id, field_id, dst_object, dst_id, on_delete, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )?
        .execute(params![
            space_id,
            &obj_def.id,
            record_id,
            &field.id,
            dst_object,
            dst_id,
            on_delete.as_str(),
            now,
        ])?;
    }
    Ok(())
}

// ============================================================================
// O(log N) Inbound Relation Integrity (`onDelete: restrict | nullify | cascade_archive`)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundLinkRef {
    pub src_object: String,
    pub src_id: String,
    pub field_id: String,
    pub on_delete: String,
}

#[derive(Clone, Debug, Default)]
pub struct InboundDeleteImpact {
    pub restrict: Vec<InboundLinkRef>,
    pub nullify: Vec<InboundLinkRef>,
    pub cascade_archive: Vec<InboundLinkRef>,
}

/// Inspects inbound links to `(dst_object, dst_id)` in O(log N) using `idx_brl_target`.
pub(crate) fn inspect_inbound_links_on_delete(
    conn: &Connection,
    space_id: &str,
    dst_object: &str,
    dst_id: &str,
) -> BusinessResult<InboundDeleteImpact> {
    let canonical = canonical_target_object(dst_object);
    let mut stmt = conn.prepare_cached(
        "SELECT src_object, src_id, field_id, on_delete
         FROM business_record_links
         WHERE space_id=?1 AND dst_object=?2 AND dst_id=?3
         ORDER BY src_object ASC, src_id ASC, field_id ASC",
    )?;
    let rows = stmt.query_map(params![space_id, &canonical, dst_id], |r| {
        Ok(InboundLinkRef {
            src_object: r.get(0)?,
            src_id: r.get(1)?,
            field_id: r.get(2)?,
            on_delete: r.get(3)?,
        })
    })?;
    let mut impact = InboundDeleteImpact::default();
    for item in rows {
        let link = item?;
        match link.on_delete.as_str() {
            "nullify" => impact.nullify.push(link),
            "cascade_archive" => impact.cascade_archive.push(link),
            _ => impact.restrict.push(link),
        }
    }
    Ok(impact)
}

/// Enforces `onDelete: restrict | nullify | cascade_archive` atomically inside `BEGIN IMMEDIATE`
/// using `idx_brl_target`. Called on `member.archive`, `employee.archive`, and `record.archive`.
pub(crate) fn enforce_inbound_links_on_delete(
    tx: &Transaction<'_>,
    space_id: &str,
    dst_object: &str,
    dst_id: &str,
    actor_user_id: &str,
    now: i64,
) -> BusinessResult<Value> {
    let mut visited: HashSet<(String, String)> = HashSet::new();
    let mut nullified = 0usize;
    let mut cascaded = 0usize;
    enforce_inbound_links_recursive(
        tx,
        space_id,
        dst_object,
        dst_id,
        actor_user_id,
        now,
        &mut visited,
        &mut nullified,
        &mut cascaded,
    )?;
    Ok(json!({
        "nullifiedLinks": nullified,
        "cascadedArchives": cascaded,
    }))
}

#[allow(clippy::too_many_arguments)]
fn enforce_inbound_links_recursive(
    tx: &Transaction<'_>,
    space_id: &str,
    dst_object: &str,
    dst_id: &str,
    actor_user_id: &str,
    now: i64,
    visited: &mut HashSet<(String, String)>,
    nullified: &mut usize,
    cascaded: &mut usize,
) -> BusinessResult<()> {
    let canonical = canonical_target_object(dst_object);
    if !visited.insert((canonical.clone(), dst_id.to_owned())) {
        return Ok(());
    }

    let impact = inspect_inbound_links_on_delete(tx, space_id, &canonical, dst_id)?;
    if !impact.restrict.is_empty() {
        return Err(BusinessError::conflict(
            "relation_restrict_violation",
            format!(
                "存在 {} 条受限关联记录引用 {}:{dst_id}，禁止归档或删除",
                impact.restrict.len(),
                canonical
            ),
        )
        .with_details(json!({
            "dstObject": canonical,
            "dstId": dst_id,
            "blockingLinks": impact.restrict,
        })));
    }

    // 1. Handle `onDelete: nullify`
    for link in &impact.nullify {
        let rec: Option<(Option<String>, i64, String)> = tx
            .prepare_cached(
                "SELECT subject_id, revision, body_json
                 FROM app_records
                 WHERE space_id=?1 AND collection=?2 AND record_id=?3 AND deleted_at IS NULL",
            )?
            .query_row(params![space_id, &link.src_object, &link.src_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?;
        if let Some((subject_id, rev, body_raw)) = rec {
            let mut body = json_field_or_empty_obj(&body_raw);
            if let Some(map) = body.as_object_mut() {
                map.insert(link.field_id.clone(), Value::Null);
            }
            let next_rev = rev + 1;
            let body_json = serde_json::to_string(&body).map_err(|_| BusinessError::internal())?;
            tx.execute(
                "UPDATE app_records
                 SET revision=?1, body_json=?2, updated_by=?3, updated_at=?4
                 WHERE space_id=?5 AND collection=?6 AND record_id=?7",
                params![
                    next_rev,
                    &body_json,
                    actor_user_id,
                    now,
                    space_id,
                    &link.src_object,
                    &link.src_id,
                ],
            )?;
            let head_seq: Option<i64> = tx
                .query_row(
                    "UPDATE data_spaces SET head_seq = head_seq + 1, updated_at = ?1
                     WHERE space_id = ?2 RETURNING head_seq",
                    params![now, space_id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(seq) = head_seq {
                tx.execute(
                    "INSERT INTO app_changes(
                        space_id, seq, collection, record_id, subject_id,
                        op, revision, actor_id, body_json, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, 'update', ?6, ?7, ?8, ?9)",
                    params![
                        space_id,
                        seq,
                        &link.src_object,
                        &link.src_id,
                        subject_id,
                        next_rev,
                        actor_user_id,
                        &body_json,
                        now,
                    ],
                )?;
            }
            tx.execute(
                "DELETE FROM business_field_index
                 WHERE space_id=?1 AND object_id=?2 AND field_id=?3 AND record_id=?4",
                params![space_id, &link.src_object, &link.field_id, &link.src_id],
            )?;
        }
        tx.execute(
            "DELETE FROM business_record_links
             WHERE space_id=?1 AND src_object=?2 AND src_id=?3 AND field_id=?4 AND dst_id=?5",
            params![
                space_id,
                &link.src_object,
                &link.src_id,
                &link.field_id,
                dst_id
            ],
        )?;
        *nullified += 1;
    }

    // 2. Handle `onDelete: cascade_archive`
    for link in &impact.cascade_archive {
        // First recursively enforce inbound links on the cascaded source record itself!
        enforce_inbound_links_recursive(
            tx,
            space_id,
            &link.src_object,
            &link.src_id,
            actor_user_id,
            now,
            visited,
            nullified,
            cascaded,
        )?;
        let rec: Option<(Option<String>, i64)> = tx
            .prepare_cached(
                "SELECT subject_id, revision
                 FROM app_records
                 WHERE space_id=?1 AND collection=?2 AND record_id=?3 AND deleted_at IS NULL",
            )?
            .query_row(params![space_id, &link.src_object, &link.src_id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;
        if let Some((subject_id, rev)) = rec {
            let next_rev = rev + 1;
            tx.execute(
                "UPDATE app_records
                 SET deleted_at=?1, revision=?2, updated_by=?3, updated_at=?1
                 WHERE space_id=?4 AND collection=?5 AND record_id=?6",
                params![
                    now,
                    next_rev,
                    actor_user_id,
                    space_id,
                    &link.src_object,
                    &link.src_id,
                ],
            )?;
            let head_seq: Option<i64> = tx
                .query_row(
                    "UPDATE data_spaces SET head_seq = head_seq + 1, updated_at = ?1
                     WHERE space_id = ?2 RETURNING head_seq",
                    params![now, space_id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(seq) = head_seq {
                tx.execute(
                    "INSERT INTO app_changes(
                        space_id, seq, collection, record_id, subject_id,
                        op, revision, actor_id, body_json, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, 'delete', ?6, ?7, NULL, ?8)",
                    params![
                        space_id,
                        seq,
                        &link.src_object,
                        &link.src_id,
                        subject_id,
                        next_rev,
                        actor_user_id,
                        now,
                    ],
                )?;
            }
            tx.execute(
                "DELETE FROM business_field_index
                 WHERE space_id=?1 AND object_id=?2 AND record_id=?3",
                params![space_id, &link.src_object, &link.src_id],
            )?;
            tx.execute(
                "DELETE FROM business_record_links
                 WHERE space_id=?1 AND src_object=?2 AND src_id=?3",
                params![space_id, &link.src_object, &link.src_id],
            )?;
            *cascaded += 1;
        } else {
            tx.execute(
                "DELETE FROM business_record_links
                 WHERE space_id=?1 AND src_object=?2 AND src_id=?3 AND field_id=?4 AND dst_id=?5",
                params![
                    space_id,
                    &link.src_object,
                    &link.src_id,
                    &link.field_id,
                    dst_id
                ],
            )?;
        }
    }

    Ok(())
}

// ============================================================================
// Dynamic L2 Record CRUD (`record.create`, `record.update`, `record.archive`, `record.get`)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicRecordView {
    pub record_id: String,
    pub object_id: String,
    pub space_id: String,
    pub subject_id: Option<String>,
    pub revision: i64,
    pub body: Value,
    pub updated_by: String,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub links: Option<Vec<Value>>,
}

fn load_active_dynamic_object(
    conn: &Connection,
    definition_id: &str,
    object_id: &str,
) -> BusinessResult<(BusinessDefinitionDoc, ObjectDef)> {
    let (_rev, doc) = load_definition(conn, definition_id)?;
    let obj = doc.find_object(object_id).ok_or_else(|| {
        BusinessError::not_found(
            "object_not_found",
            format!("动态业务对象「{object_id}」不存在"),
        )
    })?;
    if obj.status != DefinitionStatus::Active {
        return Err(BusinessError::not_found(
            "object_archived",
            format!("动态业务对象「{object_id}」已归档不可访问"),
        ));
    }
    if obj.storage != ObjectStorage::DataspaceCollection {
        return Err(BusinessError::bad_request(
            "fixed_core_object_requires_dedicated_command",
            format!("固定核心对象「{object_id}」请使用专用核心命令操作"),
        ));
    }
    let cloned = obj.clone();
    Ok((doc, cloned))
}

fn resolve_space_id(doc: &BusinessDefinitionDoc, input: &Value) -> String {
    input
        .get("spaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| doc.effective_space_id().to_owned())
}

#[allow(clippy::too_many_arguments)]
fn resolve_and_validate_record_body(
    conn: &Connection,
    doc: &BusinessDefinitionDoc,
    obj_def: &ObjectDef,
    space_id: &str,
    scope: &CallerScope,
    raw_body: &Value,
    explicit_subject_id: Option<&str>,
    is_update: bool,
    existing_body: Option<&Value>,
) -> BusinessResult<(Value, Option<String>)> {
    validate_json_value(raw_body, 0)
        .map_err(|e| BusinessError::bad_request("invalid_body", e.message))?;
    let Some(in_obj) = raw_body.as_object() else {
        return Err(BusinessError::bad_request(
            "invalid_body",
            "记录 body 必须是 JSON 对象",
        ));
    };

    let mut merged = if let Some(Value::Object(prev)) = existing_body {
        prev.clone()
    } else {
        Map::new()
    };

    // Merge incoming keys (reject reserved `_raw_history` tampering from callers).
    for (k, v) in in_obj {
        if k == "_raw_history" || k.starts_with('_') {
            return Err(BusinessError::bad_request(
                "reserved_field_name",
                format!("不允许直接写入内部保留字段「{k}」"),
            ));
        }
        merged.insert(k.clone(), v.clone());
    }

    // Validate every active field against schema & verify relation targets (zero existence oracle!).
    let mut member_rel_subject: Option<String> = None;
    for field in obj_def.active_fields() {
        let val = merged.get(&field.id).cloned().unwrap_or(Value::Null);
        let normalized = validate_field_value(field, &val)
            .map_err(|msg| BusinessError::bad_request("field_validation_failed", msg))?;

        if field.field_type == FieldType::Relation
            && let Some(dst_id) = normalized.as_str()
            && let Some(target_obj) = field.target_object.as_deref()
        {
            let canonical_target =
                verify_relation_target(conn, doc, space_id, target_obj, dst_id, scope, &field.id)?;
            if canonical_target == "business_members" && member_rel_subject.is_none() {
                member_rel_subject = Some(dst_id.to_owned());
            }
        }
        if !normalized.is_null() || merged.contains_key(&field.id) {
            merged.insert(field.id.clone(), normalized);
        }
    }

    // Determine effective `subject_id` (for SubjectScope::Member, strictly binds `business_member.member_id`!).
    let effective_subject = match obj_def.subject_scope {
        SubjectScope::Member => {
            let candidate = explicit_subject_id
                .map(str::to_owned)
                .or(member_rel_subject)
                .or_else(|| {
                    if !is_update {
                        scope.subject_id().map(str::to_owned)
                    } else {
                        None
                    }
                });
            let Some(sid) = candidate else {
                return Err(BusinessError::bad_request(
                    "missing_member_subject",
                    format!(
                        "会员作用域对象「{}」必须指定有效会员 subjectId 或会员关联字段",
                        obj_def.id
                    ),
                ));
            };
            // Verify target member exists & caller can read it (uniform `invalid_relation_target`!).
            verify_relation_target(
                conn,
                doc,
                space_id,
                "business_members",
                &sid,
                scope,
                "subjectId",
            )?;
            Some(sid)
        }
        SubjectScope::Employee => {
            let sid = explicit_subject_id.map(str::to_owned);
            if let Some(ref emp_id) = sid {
                verify_relation_target(
                    conn,
                    doc,
                    space_id,
                    "business_employees",
                    emp_id,
                    scope,
                    "subjectId",
                )?;
            }
            sid
        }
        SubjectScope::Team => {
            let sid = explicit_subject_id.map(str::to_owned);
            if let Some(ref team_id) = sid {
                verify_relation_target(
                    conn,
                    doc,
                    space_id,
                    "business_teams",
                    team_id,
                    scope,
                    "subjectId",
                )?;
            }
            sid
        }
        SubjectScope::None => match scope {
            CallerScope::SubjectOnly { subject_id, .. } => {
                if let Some(exp) = explicit_subject_id
                    && exp != subject_id
                {
                    return Err(invalid_relation_target_err("subjectId"));
                }
                Some(subject_id.clone())
            }
            CallerScope::SpaceWide { .. } => explicit_subject_id.map(str::to_owned),
        },
    };

    Ok((Value::Object(merged), effective_subject))
}

#[derive(Clone, Debug)]
pub struct PreparedRecordCreate {
    pub definition_id: String,
    pub space_id: String,
    pub object_id: String,
    pub record_id: String,
    pub subject_id: Option<String>,
    pub body: Value,
    pub canonical_plan: Value,
}

pub(crate) fn prepare_record_create(
    conn: &Connection,
    actor: &VerifiedActor,
    input: &Value,
) -> BusinessResult<PreparedRecordCreate> {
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

    let (doc, obj_def) = load_active_dynamic_object(conn, &definition_id, &object_id)?;
    let space_id = resolve_space_id(&doc, input);
    let scope = resolve_caller_scope(conn, actor, &space_id)?;
    if !scope.can_write() {
        return Err(BusinessError::forbidden(
            "forbidden_viewer",
            "只读成员无权创建业务记录",
        ));
    }

    let record_id = match input
        .get("recordId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(id) => {
            if !is_safe_name(id, 256) {
                return Err(BusinessError::bad_request(
                    "invalid_record_id",
                    "recordId 无效",
                ));
            }
            let exists: Option<Option<String>> = conn
                .prepare_cached(
                    "SELECT subject_id FROM app_records
                     WHERE space_id=?1 AND collection=?2 AND record_id=?3 AND deleted_at IS NULL",
                )?
                .query_row(params![&space_id, &object_id, id], |r| r.get(0))
                .optional()?;
            if let Some(existing_subj) = exists {
                if let Some(caller_subj) = scope.subject_id()
                    && existing_subj.as_deref() != Some(caller_subj)
                {
                    return Err(BusinessError::not_found(
                        "record_not_found",
                        "记录不存在或无权访问",
                    ));
                }
                return Err(BusinessError::conflict(
                    "record_already_exists",
                    format!("记录「{object_id}:{id}」已存在"),
                ));
            }
            id.to_owned()
        }
        None => format!("rec_{}", Uuid::new_v4().simple()),
    };

    let explicit_subject = input
        .get("subjectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let raw_body = input.get("body").cloned().unwrap_or_else(|| json!({}));

    let (validated_body, subject_id) = resolve_and_validate_record_body(
        conn,
        &doc,
        &obj_def,
        &space_id,
        &scope,
        &raw_body,
        explicit_subject,
        false,
        None,
    )?;

    let canonical_plan = json!({
        "commandId": "record.create",
        "definitionId": definition_id,
        "spaceId": space_id,
        "objectId": object_id,
        "recordId": record_id,
        "subjectId": subject_id,
        "body": validated_body,
    });

    Ok(PreparedRecordCreate {
        definition_id,
        space_id,
        object_id,
        record_id,
        subject_id,
        body: validated_body,
        canonical_plan,
    })
}

pub(crate) fn execute_record_create(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    plan: &Value,
    causal_depth: i64,
    now: i64,
) -> BusinessResult<(DynamicRecordView, Vec<String>)> {
    let definition_id = plan
        .get("definitionId")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_DEFINITION_ID);
    let object_id = plan
        .get("objectId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 objectId"))?;
    let record_id = plan
        .get("recordId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 recordId"))?;
    let raw_body = plan.get("body").cloned().unwrap_or_else(|| json!({}));
    let explicit_subject = plan.get("subjectId").and_then(Value::as_str);

    let (doc, obj_def) = load_active_dynamic_object(tx, definition_id, object_id)?;
    let space_id = resolve_space_id(&doc, plan);
    let scope = resolve_caller_scope(tx, actor, &space_id)?;
    if !scope.can_write() {
        return Err(BusinessError::forbidden(
            "forbidden_viewer",
            "只读成员无权创建业务记录",
        ));
    }

    // Re-validate fields & relations atomically inside BEGIN IMMEDIATE!
    let (validated_body, subject_id) = resolve_and_validate_record_body(
        tx,
        &doc,
        &obj_def,
        &space_id,
        &scope,
        &raw_body,
        explicit_subject,
        false,
        None,
    )?;

    ensure_actor_space_member(tx, &space_id, actor, &scope, now)?;
    let body_json =
        serde_json::to_string(&validated_body).map_err(|_| BusinessError::internal())?;

    let existing: Option<(i64, Option<i64>)> = tx
        .prepare_cached(
            "SELECT revision, deleted_at FROM app_records
             WHERE space_id=?1 AND collection=?2 AND record_id=?3",
        )?
        .query_row(params![&space_id, object_id, record_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;

    let next_rev = match existing {
        Some((_, None)) => {
            return Err(BusinessError::conflict(
                "record_already_exists",
                format!("记录「{object_id}:{record_id}」已存在"),
            ));
        }
        Some((prev_rev, Some(_))) => {
            let next = prev_rev + 1;
            tx.execute(
                "UPDATE app_records
                 SET subject_id=?1, revision=?2, body_json=?3, updated_by=?4, updated_at=?5, deleted_at=NULL
                 WHERE space_id=?6 AND collection=?7 AND record_id=?8",
                params![
                    subject_id,
                    next,
                    &body_json,
                    &actor.user_id,
                    now,
                    &space_id,
                    object_id,
                    record_id,
                ],
            )?;
            next
        }
        None => {
            tx.execute(
                "INSERT INTO app_records(
                    space_id, collection, record_id, subject_id, unique_key,
                    revision, body_json, updated_by, updated_at, deleted_at
                 ) VALUES (?1, ?2, ?3, ?4, NULL, 1, ?5, ?6, ?7, NULL)",
                params![
                    &space_id,
                    object_id,
                    record_id,
                    subject_id,
                    &body_json,
                    &actor.user_id,
                    now,
                ],
            )?;
            1
        }
    };

    let head_seq: i64 = tx.query_row(
        "UPDATE data_spaces SET head_seq = head_seq + 1, updated_at = ?1
         WHERE space_id = ?2 RETURNING head_seq",
        params![now, &space_id],
        |r| r.get(0),
    )?;
    tx.execute(
        "INSERT INTO app_changes(
            space_id, seq, collection, record_id, subject_id,
            op, revision, actor_id, body_json, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'insert', ?6, ?7, ?8, ?9)",
        params![
            &space_id,
            head_seq,
            object_id,
            record_id,
            subject_id,
            next_rev,
            &actor.user_id,
            &body_json,
            now,
        ],
    )?;

    // Synchronously maintain `business_field_index` and `business_record_links` inside the SAME tx!
    sync_field_index_for_record(
        tx,
        &space_id,
        &obj_def,
        record_id,
        subject_id.as_deref(),
        &validated_body,
        now,
    )?;
    sync_record_links_for_record(tx, &space_id, &obj_def, record_id, &validated_body, now)?;
    let _ = notify_auth_change(tx, &actor.user_id, "dataSpace", &space_id);

    // Evaluate & enqueue edge-triggered rules inside the SAME tx!
    let event_id = format!("ev_{}_{}", space_id, head_seq);
    let enqueued_jobs = rules::enqueue_matching_rules_in_tx(
        tx,
        &space_id,
        object_id,
        "record.created",
        &event_id,
        record_id,
        subject_id.as_deref(),
        None,
        &validated_body,
        causal_depth,
        now,
    )?;

    let view = DynamicRecordView {
        record_id: record_id.to_owned(),
        object_id: object_id.to_owned(),
        space_id,
        subject_id,
        revision: next_rev,
        body: project_visible_body(&obj_def, &validated_body, false, false),
        updated_by: actor.user_id.clone(),
        updated_at: now,
        links: None,
    };
    Ok((view, enqueued_jobs))
}

#[derive(Clone, Debug)]
pub struct PreparedRecordUpdate {
    pub definition_id: String,
    pub space_id: String,
    pub object_id: String,
    pub record_id: String,
    pub subject_id: Option<String>,
    pub current_revision: i64,
    pub before_body: Value,
    pub after_body: Value,
    pub canonical_plan: Value,
}

pub(crate) fn prepare_record_update(
    conn: &Connection,
    actor: &VerifiedActor,
    input: &Value,
    expected_revision: Option<i64>,
) -> BusinessResult<PreparedRecordUpdate> {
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
    let record_id = input
        .get("recordId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| BusinessError::bad_request("invalid_input", "缺少 recordId"))?
        .to_owned();

    let (doc, obj_def) = load_active_dynamic_object(conn, &definition_id, &object_id)?;
    let space_id = resolve_space_id(&doc, input);
    let scope = resolve_caller_scope(conn, actor, &space_id)?;
    if !scope.can_write() {
        return Err(BusinessError::forbidden(
            "forbidden_viewer",
            "只读成员无权修改业务记录",
        ));
    }

    let existing: Option<(Option<String>, i64, String)> = conn
        .prepare_cached(
            "SELECT subject_id, revision, body_json
             FROM app_records
             WHERE space_id=?1 AND collection=?2 AND record_id=?3 AND deleted_at IS NULL",
        )?
        .query_row(params![&space_id, &object_id, &record_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()?;
    let Some((existing_subj, current_rev, body_raw)) = existing else {
        return Err(BusinessError::not_found(
            "record_not_found",
            "记录不存在或无权访问",
        ));
    };

    if let Some(caller_subj) = scope.subject_id()
        && existing_subj.as_deref() != Some(caller_subj)
    {
        return Err(BusinessError::not_found(
            "record_not_found",
            "记录不存在或无权访问",
        ));
    }
    if let Some(exp) = expected_revision
        && exp != current_rev
    {
        return Err(BusinessError::conflict(
            "version_conflict",
            format!("记录版本冲突：期望 r{exp}，当前为 r{current_rev}"),
        ));
    }

    let existing_body = json_field_or_empty_obj(&body_raw);
    let raw_patch = input.get("body").cloned().unwrap_or_else(|| json!({}));
    let (validated_body, next_subject) = resolve_and_validate_record_body(
        conn,
        &doc,
        &obj_def,
        &space_id,
        &scope,
        &raw_patch,
        existing_subj.as_deref(),
        true,
        Some(&existing_body),
    )?;

    let canonical_plan = json!({
        "commandId": "record.update",
        "definitionId": definition_id,
        "spaceId": space_id,
        "objectId": object_id,
        "recordId": record_id,
        "expectedRevision": current_rev,
        "subjectId": next_subject,
        "body": validated_body,
    });

    Ok(PreparedRecordUpdate {
        definition_id,
        space_id,
        object_id,
        record_id,
        subject_id: next_subject,
        current_revision: current_rev,
        before_body: project_visible_body(&obj_def, &existing_body, false, false),
        after_body: project_visible_body(&obj_def, &validated_body, false, false),
        canonical_plan,
    })
}

pub(crate) fn execute_record_update(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    plan: &Value,
    causal_depth: i64,
    now: i64,
) -> BusinessResult<(DynamicRecordView, Vec<String>)> {
    let definition_id = plan
        .get("definitionId")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_DEFINITION_ID);
    let object_id = plan
        .get("objectId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 objectId"))?;
    let record_id = plan
        .get("recordId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 recordId"))?;
    let expected_rev = plan.get("expectedRevision").and_then(Value::as_i64);

    let (doc, obj_def) = load_active_dynamic_object(tx, definition_id, object_id)?;
    let space_id = resolve_space_id(&doc, plan);
    let scope = resolve_caller_scope(tx, actor, &space_id)?;
    if !scope.can_write() {
        return Err(BusinessError::forbidden(
            "forbidden_viewer",
            "只读成员无权修改业务记录",
        ));
    }

    let existing: Option<(Option<String>, i64, String)> = tx
        .prepare_cached(
            "SELECT subject_id, revision, body_json
             FROM app_records
             WHERE space_id=?1 AND collection=?2 AND record_id=?3 AND deleted_at IS NULL",
        )?
        .query_row(params![&space_id, object_id, record_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()?;
    let Some((existing_subj, current_rev, old_body_raw)) = existing else {
        return Err(BusinessError::not_found(
            "record_not_found",
            "记录不存在或无权访问",
        ));
    };
    if let Some(caller_subj) = scope.subject_id()
        && existing_subj.as_deref() != Some(caller_subj)
    {
        return Err(BusinessError::not_found(
            "record_not_found",
            "记录不存在或无权访问",
        ));
    }
    if let Some(exp) = expected_rev
        && exp != current_rev
    {
        return Err(BusinessError::conflict(
            "version_conflict",
            format!("记录版本冲突：期望 r{exp}，当前为 r{current_rev}"),
        ));
    }

    let old_body = json_field_or_empty_obj(&old_body_raw);
    let raw_body = plan.get("body").cloned().unwrap_or_else(|| json!({}));
    // Strip `_raw_history` from incoming plan body if present, and re-preserve existing `_raw_history`!
    let mut incoming_clean = raw_body.clone();
    if let Some(m) = incoming_clean.as_object_mut() {
        m.remove("_raw_history");
    }
    let (mut validated_body, subject_id) = resolve_and_validate_record_body(
        tx,
        &doc,
        &obj_def,
        &space_id,
        &scope,
        &incoming_clean,
        existing_subj.as_deref(),
        true,
        Some(&old_body),
    )?;
    if let Some(hist) = old_body.get("_raw_history").cloned()
        && let Some(m) = validated_body.as_object_mut()
    {
        m.insert("_raw_history".into(), hist);
    }

    ensure_actor_space_member(tx, &space_id, actor, &scope, now)?;
    let next_rev = current_rev + 1;
    let body_json =
        serde_json::to_string(&validated_body).map_err(|_| BusinessError::internal())?;

    tx.execute(
        "UPDATE app_records
         SET subject_id=?1, revision=?2, body_json=?3, updated_by=?4, updated_at=?5
         WHERE space_id=?6 AND collection=?7 AND record_id=?8 AND deleted_at IS NULL",
        params![
            subject_id,
            next_rev,
            &body_json,
            &actor.user_id,
            now,
            &space_id,
            object_id,
            record_id,
        ],
    )?;

    let head_seq: i64 = tx.query_row(
        "UPDATE data_spaces SET head_seq = head_seq + 1, updated_at = ?1
         WHERE space_id = ?2 RETURNING head_seq",
        params![now, &space_id],
        |r| r.get(0),
    )?;
    tx.execute(
        "INSERT INTO app_changes(
            space_id, seq, collection, record_id, subject_id,
            op, revision, actor_id, body_json, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'update', ?6, ?7, ?8, ?9)",
        params![
            &space_id,
            head_seq,
            object_id,
            record_id,
            subject_id,
            next_rev,
            &actor.user_id,
            &body_json,
            now,
        ],
    )?;

    // Synchronously update `business_field_index` and `business_record_links`!
    sync_field_index_for_record(
        tx,
        &space_id,
        &obj_def,
        record_id,
        subject_id.as_deref(),
        &validated_body,
        now,
    )?;
    sync_record_links_for_record(tx, &space_id, &obj_def, record_id, &validated_body, now)?;
    let _ = notify_auth_change(tx, &actor.user_id, "dataSpace", &space_id);

    // Evaluate & enqueue edge-triggered rules with `(Some(&old_body), &validated_body)`!
    let event_id = format!("ev_{}_{}", space_id, head_seq);
    let enqueued_jobs = rules::enqueue_matching_rules_in_tx(
        tx,
        &space_id,
        object_id,
        "record.updated",
        &event_id,
        record_id,
        subject_id.as_deref(),
        Some(&old_body),
        &validated_body,
        causal_depth,
        now,
    )?;

    let view = DynamicRecordView {
        record_id: record_id.to_owned(),
        object_id: object_id.to_owned(),
        space_id,
        subject_id,
        revision: next_rev,
        body: project_visible_body(&obj_def, &validated_body, false, false),
        updated_by: actor.user_id.clone(),
        updated_at: now,
        links: None,
    };
    Ok((view, enqueued_jobs))
}

#[derive(Clone, Debug)]
pub struct PreparedRecordArchive {
    pub space_id: String,
    pub object_id: String,
    pub record_id: String,
    pub before: Value,
    pub warnings: Vec<String>,
    pub canonical_plan: Value,
}

pub(crate) fn prepare_record_archive(
    conn: &Connection,
    actor: &VerifiedActor,
    input: &Value,
) -> BusinessResult<PreparedRecordArchive> {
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
    let record_id = input
        .get("recordId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| BusinessError::bad_request("invalid_input", "缺少 recordId"))?
        .to_owned();

    let (doc, obj_def) = load_active_dynamic_object(conn, &definition_id, &object_id)?;
    let space_id = resolve_space_id(&doc, input);
    let scope = resolve_caller_scope(conn, actor, &space_id)?;
    if !scope.can_write() {
        return Err(BusinessError::forbidden(
            "forbidden_viewer",
            "只读成员无权归档业务记录",
        ));
    }

    let existing: Option<(Option<String>, i64, String)> = conn
        .prepare_cached(
            "SELECT subject_id, revision, body_json
             FROM app_records
             WHERE space_id=?1 AND collection=?2 AND record_id=?3 AND deleted_at IS NULL",
        )?
        .query_row(params![&space_id, &object_id, &record_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()?;
    let Some((subj, rev, body_raw)) = existing else {
        return Err(BusinessError::not_found(
            "record_not_found",
            "记录不存在或无权访问",
        ));
    };
    if let Some(caller_subj) = scope.subject_id()
        && subj.as_deref() != Some(caller_subj)
    {
        return Err(BusinessError::not_found(
            "record_not_found",
            "记录不存在或无权访问",
        ));
    }

    let impact = inspect_inbound_links_on_delete(conn, &space_id, &object_id, &record_id)?;
    if !impact.restrict.is_empty() {
        return Err(BusinessError::conflict(
            "relation_restrict_violation",
            format!(
                "存在 {} 条受限关联记录引用 {object_id}:{record_id}，禁止归档",
                impact.restrict.len()
            ),
        )
        .with_details(json!({ "blockingLinks": impact.restrict })));
    }

    let mut warnings = Vec::new();
    if !impact.nullify.is_empty() {
        warnings.push(format!(
            "归档将置空 {} 条关联记录的引用字段（onDelete: nullify）",
            impact.nullify.len()
        ));
    }
    if !impact.cascade_archive.is_empty() {
        warnings.push(format!(
            "归档将级联归档 {} 条关联子记录（onDelete: cascade_archive）",
            impact.cascade_archive.len()
        ));
    }

    let before = json!({
        "recordId": record_id,
        "objectId": object_id,
        "subjectId": subj,
        "revision": rev,
        "body": project_visible_body(&obj_def, &json_field_or_empty_obj(&body_raw), false, false),
    });
    let canonical_plan = json!({
        "commandId": "record.archive",
        "definitionId": definition_id,
        "spaceId": space_id,
        "objectId": object_id,
        "recordId": record_id,
    });

    Ok(PreparedRecordArchive {
        space_id,
        object_id,
        record_id,
        before,
        warnings,
        canonical_plan,
    })
}

pub(crate) fn execute_record_archive(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    plan: &Value,
    causal_depth: i64,
    now: i64,
) -> BusinessResult<(Value, Vec<String>)> {
    let definition_id = plan
        .get("definitionId")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_DEFINITION_ID);
    let object_id = plan
        .get("objectId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 objectId"))?;
    let record_id = plan
        .get("recordId")
        .and_then(Value::as_str)
        .ok_or_else(|| BusinessError::bad_request("invalid_plan", "缺少 recordId"))?;

    let (doc, _obj_def) = load_active_dynamic_object(tx, definition_id, object_id)?;
    let space_id = resolve_space_id(&doc, plan);
    let scope = resolve_caller_scope(tx, actor, &space_id)?;
    if !scope.can_write() {
        return Err(BusinessError::forbidden(
            "forbidden_viewer",
            "只读成员无权归档业务记录",
        ));
    }

    let existing: Option<(Option<String>, i64, String)> = tx
        .prepare_cached(
            "SELECT subject_id, revision, body_json
             FROM app_records
             WHERE space_id=?1 AND collection=?2 AND record_id=?3 AND deleted_at IS NULL",
        )?
        .query_row(params![&space_id, object_id, record_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()?;
    let Some((subj, rev, old_body_raw)) = existing else {
        return Err(BusinessError::not_found(
            "record_not_found",
            "记录不存在或已归档",
        ));
    };
    if let Some(caller_subj) = scope.subject_id()
        && subj.as_deref() != Some(caller_subj)
    {
        return Err(BusinessError::not_found(
            "record_not_found",
            "记录不存在或无权访问",
        ));
    }

    // Enforce inbound `onDelete: restrict | nullify | cascade_archive` via idx_brl_target!
    let link_impact =
        enforce_inbound_links_on_delete(tx, &space_id, object_id, record_id, &actor.user_id, now)?;

    let next_rev = rev + 1;
    tx.execute(
        "UPDATE app_records
         SET deleted_at=?1, revision=?2, updated_by=?3, updated_at=?1
         WHERE space_id=?4 AND collection=?5 AND record_id=?6",
        params![
            now,
            next_rev,
            &actor.user_id,
            &space_id,
            object_id,
            record_id
        ],
    )?;
    let head_seq: i64 = tx.query_row(
        "UPDATE data_spaces SET head_seq = head_seq + 1, updated_at = ?1
         WHERE space_id = ?2 RETURNING head_seq",
        params![now, &space_id],
        |r| r.get(0),
    )?;
    tx.execute(
        "INSERT INTO app_changes(
            space_id, seq, collection, record_id, subject_id,
            op, revision, actor_id, body_json, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'delete', ?6, ?7, NULL, ?8)",
        params![
            &space_id,
            head_seq,
            object_id,
            record_id,
            subj,
            next_rev,
            &actor.user_id,
            now,
        ],
    )?;

    tx.execute(
        "DELETE FROM business_field_index WHERE space_id=?1 AND object_id=?2 AND record_id=?3",
        params![&space_id, object_id, record_id],
    )?;
    tx.execute(
        "DELETE FROM business_record_links WHERE space_id=?1 AND src_object=?2 AND src_id=?3",
        params![&space_id, object_id, record_id],
    )?;

    let old_body = json_field_or_empty_obj(&old_body_raw);
    let event_id = format!("ev_{}_{}", space_id, head_seq);
    let enqueued_jobs = rules::enqueue_matching_rules_in_tx(
        tx,
        &space_id,
        object_id,
        "record.archived",
        &event_id,
        record_id,
        subj.as_deref(),
        Some(&old_body),
        &old_body,
        causal_depth,
        now,
    )?;

    Ok((
        json!({
            "recordId": record_id,
            "objectId": object_id,
            "spaceId": space_id,
            "archivedAt": now,
            "revision": next_rev,
            "linkImpact": link_impact,
        }),
        enqueued_jobs,
    ))
}

// ============================================================================
// R0 Dynamic Record Get & Fast Indexed / Relation-Join Query (`record.get`, `record.query`)
// ============================================================================

pub(crate) fn get_dynamic_record(
    conn: &Connection,
    actor: &VerifiedActor,
    input: &Value,
) -> BusinessResult<DynamicRecordView> {
    let definition_id = input
        .get("definitionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_DEFINITION_ID);
    let object_id = input
        .get("objectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| BusinessError::bad_request("invalid_input", "缺少 objectId"))?;
    let record_id = input
        .get("recordId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| BusinessError::bad_request("invalid_input", "缺少 recordId"))?;

    let (doc, obj_def) = load_active_dynamic_object(conn, definition_id, object_id)?;
    let space_id = resolve_space_id(&doc, input);
    let scope = resolve_caller_scope(conn, actor, &space_id)?;
    let include_raw_history = input
        .get("includeRawHistory")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        && actor.is_admin_or_manager();
    let include_links = input
        .get("includeLinks")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let row: Option<(Option<String>, i64, String, String, i64)> = conn
        .prepare_cached(
            "SELECT subject_id, revision, body_json, updated_by, updated_at
             FROM app_records
             WHERE space_id=?1 AND collection=?2 AND record_id=?3 AND deleted_at IS NULL",
        )?
        .query_row(params![&space_id, object_id, record_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })
        .optional()?;
    let Some((subj, rev, body_raw, updated_by, updated_at)) = row else {
        return Err(BusinessError::not_found(
            "record_not_found",
            "记录不存在或无权访问",
        ));
    };
    if let Some(caller_subj) = scope.subject_id()
        && subj.as_deref() != Some(caller_subj)
    {
        return Err(BusinessError::not_found(
            "record_not_found",
            "记录不存在或无权访问",
        ));
    }

    let raw_body = json_field_or_empty_obj(&body_raw);
    let links = if include_links {
        Some(load_visible_links(
            conn, &space_id, object_id, record_id, &scope,
        )?)
    } else {
        None
    };

    Ok(DynamicRecordView {
        record_id: record_id.to_owned(),
        object_id: object_id.to_owned(),
        space_id,
        subject_id: subj,
        revision: rev,
        body: project_visible_body(&obj_def, &raw_body, false, include_raw_history),
        updated_by,
        updated_at,
        links,
    })
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryFilter {
    field: String,
    op: String,
    #[serde(default)]
    value: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LinkFilterInput {
    #[serde(default)]
    field_id: Option<String>,
    dst_object: String,
    dst_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuerySortInput {
    field: String,
    #[serde(default = "default_desc")]
    direction: String,
}

fn default_desc() -> String {
    "desc".into()
}

/// Fast dynamic record query using `business_field_index` (for indexed filters & sorts),
/// `business_record_links` (for O(log N) relation joins), and strict subject ACL enforcement.
pub(crate) fn query_dynamic_records(
    conn: &Connection,
    actor: &VerifiedActor,
    input: &Value,
) -> BusinessResult<Value> {
    let definition_id = input
        .get("definitionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_DEFINITION_ID);
    let object_id = input
        .get("objectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| BusinessError::bad_request("invalid_input", "缺少 objectId"))?;

    let (doc, obj_def) = load_active_dynamic_object(conn, definition_id, object_id)?;
    let space_id = resolve_space_id(&doc, input);
    let scope = resolve_caller_scope(conn, actor, &space_id)?;

    let requested_subject = input
        .get("subjectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    // Subject ACL intersection: SubjectOnly callers can NEVER read another subject's records!
    let effective_subject: Option<String> = match (&scope, &requested_subject) {
        (CallerScope::SubjectOnly { subject_id, .. }, Some(req)) if req != subject_id => {
            return Ok(json!({
                "objectId": object_id,
                "spaceId": space_id,
                "records": [],
                "total": 0,
                "queryPlan": {
                    "usedFieldIndex": false,
                    "usedLinkIndex": false,
                    "subjectScoped": true,
                }
            }));
        }
        (CallerScope::SubjectOnly { subject_id, .. }, _) => Some(subject_id.clone()),
        (CallerScope::SpaceWide { .. }, req) => req.clone(),
    };

    let filters: Vec<QueryFilter> = input
        .get("filters")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|err| {
            BusinessError::bad_request("invalid_filters", format!("filters 无效: {err}"))
        })?
        .unwrap_or_default();

    let mut link_filter: Option<LinkFilterInput> = input
        .get("linkFilter")
        .cloned()
        .filter(|v| !v.is_null())
        .map(serde_json::from_value)
        .transpose()
        .map_err(|err| {
            BusinessError::bad_request("invalid_link_filter", format!("linkFilter 无效: {err}"))
        })?;

    let sort: Option<QuerySortInput> = input
        .get("sort")
        .cloned()
        .filter(|v| !v.is_null())
        .map(serde_json::from_value)
        .transpose()
        .map_err(|err| BusinessError::bad_request("invalid_sort", format!("sort 无效: {err}")))?;

    let include_links = input
        .get("includeLinks")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let include_raw_history = input
        .get("includeRawHistory")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        && actor.is_admin_or_manager();
    let limit = input
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(50)
        .clamp(1, 200) as usize;

    // Auto-promote equality filter on a `relation` field into an O(log N) `business_record_links` join!
    if link_filter.is_none() {
        for f in &filters {
            if f.op == "eq"
                && let Some(dst_id) = f.value.as_str()
                && let Some(fdef) = obj_def.find_field(&f.field)
                && fdef.status == DefinitionStatus::Active
                && fdef.field_type == FieldType::Relation
                && let Some(target_obj) = fdef.target_object.as_deref()
            {
                link_filter = Some(LinkFilterInput {
                    field_id: Some(fdef.id.clone()),
                    dst_object: canonical_target_object(target_obj),
                    dst_id: dst_id.to_owned(),
                });
                break;
            }
        }
    }

    // Choose primary `business_field_index` field for indexed filtering or sorting!
    let mut primary_index_filter: Option<(usize, &FieldDef, &QueryFilter)> = None;
    for (idx, f) in filters.iter().enumerate() {
        if let Some(fdef) = obj_def.find_field(&f.field)
            && fdef.status == DefinitionStatus::Active
            && fdef.indexed
            && matches!(
                f.op.as_str(),
                "eq" | "gt" | "gte" | "lt" | "lte" | "prefix" | "in"
            )
        {
            primary_index_filter = Some((idx, fdef, f));
            break;
        }
    }
    let sort_index_field: Option<&FieldDef> = sort.as_ref().and_then(|s| {
        obj_def
            .find_field(&s.field)
            .filter(|f| f.status == DefinitionStatus::Active && f.indexed)
    });

    // Build dynamic parameterized SQL joining `app_records` with `business_field_index` and/or `business_record_links`.
    let mut sql = String::from(
        "SELECT r.record_id, r.subject_id, r.revision, r.body_json, r.updated_by, r.updated_at
         FROM app_records r",
    );
    let mut bind_params: Vec<SqlValue> = Vec::new();

    let mut used_field_index = false;
    let mut indexed_field_name: Option<String> = None;
    let mut used_link_index = false;

    // Track whether the primary index join also matches the sort field.
    let mut joined_bfi_field: Option<&FieldDef> = None;

    if let Some((_, fdef, f)) = primary_index_filter {
        used_field_index = true;
        indexed_field_name = Some(fdef.id.clone());
        joined_bfi_field = Some(fdef);
        bind_params.push(SqlValue::Text(fdef.id.clone()));
        let p_fid = bind_params.len();
        sql.push_str(&format!(
            " JOIN business_field_index bfi
                ON bfi.space_id = r.space_id
               AND bfi.object_id = r.collection
               AND bfi.record_id = r.record_id
               AND bfi.field_id = ?{p_fid}"
        ));
        append_bfi_predicate(&mut sql, &mut bind_params, "bfi", fdef, f)?;
    } else if let Some(sdef) = sort_index_field {
        used_field_index = true;
        indexed_field_name = Some(sdef.id.clone());
        joined_bfi_field = Some(sdef);
        bind_params.push(SqlValue::Text(sdef.id.clone()));
        let p_fid = bind_params.len();
        sql.push_str(&format!(
            " LEFT JOIN business_field_index bfi
                ON bfi.space_id = r.space_id
               AND bfi.object_id = r.collection
               AND bfi.record_id = r.record_id
               AND bfi.field_id = ?{p_fid}"
        ));
    }

    // Add a second `business_field_index` join if sort is on a DIFFERENT indexed field than the primary filter!
    let mut sort_bfi_alias: Option<(&str, &FieldDef)> = None;
    if let Some(sdef) = sort_index_field {
        if joined_bfi_field.is_some_and(|jf| jf.id == sdef.id) {
            sort_bfi_alias = Some(("bfi", sdef));
        } else {
            used_field_index = true;
            bind_params.push(SqlValue::Text(sdef.id.clone()));
            let p_sfid = bind_params.len();
            sql.push_str(&format!(
                " LEFT JOIN business_field_index bfi_sort
                    ON bfi_sort.space_id = r.space_id
                   AND bfi_sort.object_id = r.collection
                   AND bfi_sort.record_id = r.record_id
                   AND bfi_sort.field_id = ?{p_sfid}"
            ));
            sort_bfi_alias = Some(("bfi_sort", sdef));
        }
    }

    if let Some(lf) = &link_filter {
        used_link_index = true;
        let dst_obj = canonical_target_object(&lf.dst_object);
        bind_params.push(SqlValue::Text(dst_obj));
        let p_dobj = bind_params.len();
        bind_params.push(SqlValue::Text(lf.dst_id.clone()));
        let p_did = bind_params.len();
        sql.push_str(&format!(
            " JOIN business_record_links brl
                ON brl.space_id = r.space_id
               AND brl.src_object = r.collection
               AND brl.src_id = r.record_id
               AND brl.dst_object = ?{p_dobj}
               AND brl.dst_id = ?{p_did}"
        ));
        if let Some(fid) = &lf.field_id {
            bind_params.push(SqlValue::Text(fid.clone()));
            let p_lfid = bind_params.len();
            sql.push_str(&format!(" AND brl.field_id = ?{p_lfid}"));
        }
    }

    bind_params.push(SqlValue::Text(space_id.clone()));
    let p_space = bind_params.len();
    bind_params.push(SqlValue::Text(object_id.to_owned()));
    let p_col = bind_params.len();
    sql.push_str(&format!(
        " WHERE r.space_id = ?{p_space} AND r.collection = ?{p_col} AND r.deleted_at IS NULL"
    ));

    if let Some(subj) = &effective_subject {
        bind_params.push(SqlValue::Text(subj.clone()));
        let p_subj = bind_params.len();
        sql.push_str(&format!(" AND r.subject_id = ?{p_subj}"));
    }

    // ORDER BY clause leveraging `business_field_index` whenever sorting by an indexed field!
    if let Some((alias, sdef)) = sort_bfi_alias {
        let dir = sort
            .as_ref()
            .filter(|s| s.direction.eq_ignore_ascii_case("asc"))
            .map(|_| "ASC")
            .unwrap_or("DESC");
        let col = if sdef.field_type.is_numeric_index() {
            "val_num"
        } else {
            "val_text"
        };
        sql.push_str(&format!(
            " ORDER BY {alias}.{col} IS NULL ASC, {alias}.{col} {dir}, r.updated_at DESC, r.record_id ASC"
        ));
    } else {
        sql.push_str(" ORDER BY r.updated_at DESC, r.record_id ASC");
    }

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(bind_params.iter()), |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, Option<String>>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, i64>(5)?,
        ))
    })?;

    let mut candidates: Vec<(String, Option<String>, i64, Value, String, i64)> = Vec::new();
    for row in rows {
        let (rec_id, subj, rev, body_raw, updated_by, updated_at) = row?;
        let raw_body = json_field_or_empty_obj(&body_raw);

        // Apply all remaining (non-SQL-pushed or compound) filters deterministically.
        let mut matched = true;
        for f in &filters {
            let fdef_opt = obj_def.find_field(&f.field);
            if !matches_query_filter(&raw_body, fdef_opt, f) {
                matched = false;
                break;
            }
        }
        if matched {
            candidates.push((rec_id, subj, rev, raw_body, updated_by, updated_at));
        }
    }

    // If sorting on a non-indexed field, apply deterministic in-memory sort.
    if let Some(s) = &sort
        && sort_bfi_alias.is_none()
    {
        let asc = s.direction.eq_ignore_ascii_case("asc");
        let sort_field = s.field.as_str();
        candidates.sort_by(|a, b| {
            let ord = match sort_field {
                "updatedAt" => a.5.cmp(&b.5),
                "recordId" => a.0.cmp(&b.0),
                "revision" => a.2.cmp(&b.2),
                other => compare_json_values(
                    a.3.get(other).unwrap_or(&Value::Null),
                    b.3.get(other).unwrap_or(&Value::Null),
                ),
            };
            if asc { ord } else { ord.reverse() }
        });
    }

    let total = candidates.len();
    let mut records = Vec::with_capacity(limit.min(total));
    for (rec_id, subj, rev, raw_body, updated_by, updated_at) in candidates.into_iter().take(limit)
    {
        let links = if include_links {
            Some(load_visible_links(
                conn, &space_id, object_id, &rec_id, &scope,
            )?)
        } else {
            None
        };
        records.push(DynamicRecordView {
            record_id: rec_id,
            object_id: object_id.to_owned(),
            space_id: space_id.clone(),
            subject_id: subj,
            revision: rev,
            body: project_visible_body(&obj_def, &raw_body, false, include_raw_history),
            updated_by,
            updated_at,
            links,
        });
    }

    Ok(json!({
        "objectId": object_id,
        "spaceId": space_id,
        "records": records,
        "total": total,
        "queryPlan": {
            "usedFieldIndex": used_field_index,
            "indexedField": indexed_field_name,
            "usedLinkIndex": used_link_index,
            "subjectScoped": scope.subject_id().is_some(),
        }
    }))
}

fn append_bfi_predicate(
    sql: &mut String,
    params: &mut Vec<SqlValue>,
    alias: &str,
    fdef: &FieldDef,
    f: &QueryFilter,
) -> BusinessResult<()> {
    let numeric = fdef.field_type.is_numeric_index();
    let to_num = |v: &Value| -> Option<f64> {
        match fdef.field_type {
            FieldType::Boolean => v.as_bool().map(|b| if b { 1.0 } else { 0.0 }),
            FieldType::Date => v
                .as_str()
                .and_then(parse_date_epoch_ms)
                .map(|m| m as f64)
                .or_else(|| v.as_f64()),
            FieldType::Datetime => parse_datetime_epoch_ms(v).map(|m| m as f64),
            _ => v.as_f64(),
        }
    };
    let to_text = |v: &Value| -> Option<String> {
        match v {
            Value::String(s) => Some(s.clone()),
            Value::Bool(b) => Some(if *b { "true".into() } else { "false".into() }),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        }
    };

    match f.op.as_str() {
        "eq" => {
            if numeric && let Some(num) = to_num(&f.value) {
                params.push(SqlValue::Real(num));
                sql.push_str(&format!(" AND {alias}.val_num = ?{}", params.len()));
            } else if let Some(txt) = to_text(&f.value) {
                params.push(SqlValue::Text(txt));
                sql.push_str(&format!(" AND {alias}.val_text = ?{}", params.len()));
            }
        }
        "gt" | "gte" | "lt" | "lte" => {
            let op_sql = match f.op.as_str() {
                "gt" => ">",
                "gte" => ">=",
                "lt" => "<",
                "lte" => "<=",
                _ => unreachable!(),
            };
            if numeric && let Some(num) = to_num(&f.value) {
                params.push(SqlValue::Real(num));
                sql.push_str(&format!(" AND {alias}.val_num {op_sql} ?{}", params.len()));
            } else if let Some(txt) = to_text(&f.value) {
                params.push(SqlValue::Text(txt));
                sql.push_str(&format!(" AND {alias}.val_text {op_sql} ?{}", params.len()));
            }
        }
        "prefix" => {
            if let Some(txt) = to_text(&f.value) {
                let escaped = txt
                    .replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_");
                params.push(SqlValue::Text(format!("{escaped}%")));
                sql.push_str(&format!(
                    " AND {alias}.val_text LIKE ?{} ESCAPE '\\'",
                    params.len()
                ));
            }
        }
        "in" => {
            if let Some(arr) = f.value.as_array()
                && !arr.is_empty()
            {
                let mut placeholders = Vec::with_capacity(arr.len());
                if numeric {
                    for item in arr {
                        if let Some(n) = to_num(item) {
                            params.push(SqlValue::Real(n));
                            placeholders.push(format!("?{}", params.len()));
                        }
                    }
                    if !placeholders.is_empty() {
                        sql.push_str(&format!(
                            " AND {alias}.val_num IN ({})",
                            placeholders.join(",")
                        ));
                    }
                } else {
                    for item in arr {
                        if let Some(t) = to_text(item) {
                            params.push(SqlValue::Text(t));
                            placeholders.push(format!("?{}", params.len()));
                        }
                    }
                    if !placeholders.is_empty() {
                        sql.push_str(&format!(
                            " AND {alias}.val_text IN ({})",
                            placeholders.join(",")
                        ));
                    }
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn matches_query_filter(body: &Value, _fdef: Option<&FieldDef>, f: &QueryFilter) -> bool {
    let val = body.get(&f.field).unwrap_or(&Value::Null);
    match f.op.as_str() {
        "eq" => compare_json_eq(val, &f.value),
        "ne" => !compare_json_eq(val, &f.value),
        "gt" => compare_json_values(val, &f.value).is_gt(),
        "gte" => compare_json_values(val, &f.value).is_ge(),
        "lt" => compare_json_values(val, &f.value).is_lt(),
        "lte" => compare_json_values(val, &f.value).is_le(),
        "in" => f
            .value
            .as_array()
            .is_some_and(|arr| arr.iter().any(|item| compare_json_eq(val, item))),
        "prefix" => match (val.as_str(), f.value.as_str()) {
            (Some(s), Some(p)) => s.starts_with(p),
            _ => false,
        },
        "is_null" => {
            let want_null = f.value.as_bool().unwrap_or(true);
            val.is_null() == want_null
        }
        _ => true,
    }
}

pub(crate) fn compare_json_eq(a: &Value, b: &Value) -> bool {
    if a == b {
        return true;
    }
    if let (Some(fa), Some(fb)) = (a.as_f64(), b.as_f64()) {
        return (fa - fb).abs() < f64::EPSILON;
    }
    false
}

pub(crate) fn compare_json_values(a: &Value, b: &Value) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    match (a, b) {
        (Value::Null, Value::Null) => Ordering::Equal,
        (Value::Null, _) => Ordering::Less,
        (_, Value::Null) => Ordering::Greater,
        (Value::Number(na), Value::Number(nb)) => {
            let fa = na.as_f64().unwrap_or(0.0);
            let fb = nb.as_f64().unwrap_or(0.0);
            fa.partial_cmp(&fb).unwrap_or(Ordering::Equal)
        }
        (Value::String(sa), Value::String(sb)) => sa.cmp(sb),
        (Value::Bool(ba), Value::Bool(bb)) => ba.cmp(bb),
        _ => a.to_string().cmp(&b.to_string()),
    }
}

fn load_visible_links(
    conn: &Connection,
    space_id: &str,
    src_object: &str,
    src_id: &str,
    scope: &CallerScope,
) -> BusinessResult<Vec<Value>> {
    let mut stmt = conn.prepare_cached(
        "SELECT field_id, dst_object, dst_id, on_delete
         FROM business_record_links
         WHERE space_id=?1 AND src_object=?2 AND src_id=?3
         ORDER BY field_id ASC, dst_id ASC",
    )?;
    let rows: Vec<(String, String, String, String)> = stmt
        .query_map(params![space_id, src_object, src_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?;

    let mut out = Vec::with_capacity(rows.len());
    let mut member_name_cache: HashMap<String, String> = HashMap::new();
    for (field_id, dst_object, dst_id, on_delete) in rows {
        let label = match dst_object.as_str() {
            "business_members" => {
                if let Some(caller_subj) = scope.subject_id()
                    && caller_subj != dst_id
                {
                    continue;
                }
                if let Some(name) = member_name_cache.get(&dst_id) {
                    Some(name.clone())
                } else {
                    let name: Option<String> = conn
                        .prepare_cached("SELECT name FROM business_members WHERE member_id=?1")?
                        .query_row([&dst_id], |r| r.get(0))
                        .optional()?;
                    if let Some(ref n) = name {
                        member_name_cache.insert(dst_id.clone(), n.clone());
                    }
                    name
                }
            }
            "business_employees" => conn
                .prepare_cached("SELECT name FROM business_employees WHERE employee_id=?1")?
                .query_row([&dst_id], |r| r.get(0))
                .optional()?,
            "business_services" => conn
                .prepare_cached("SELECT name FROM business_services WHERE service_id=?1")?
                .query_row([&dst_id], |r| r.get(0))
                .optional()?,
            _ => None,
        };
        out.push(json!({
            "fieldId": field_id,
            "dstObject": dst_object,
            "dstId": dst_id,
            "onDelete": on_delete,
            "label": label,
        }));
    }
    Ok(out)
}
