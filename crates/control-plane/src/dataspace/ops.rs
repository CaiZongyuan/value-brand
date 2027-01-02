//! Record mutations (`POST /api/spaces/{spaceId}/ops`) and allowlisted domain actions
//! (`POST /api/spaces/{spaceId}/actions/{name}`): ACL, idempotent receipts, CAS,
//! 3-way `baseValues` field merge, `unique_key` conflict mapping, dual-event `reassign`,
//! scoped notifications, and TTL + 128-op receipt pruning.
use std::collections::BTreeSet;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path},
    http::StatusCode,
    routing::post,
};
use rusqlite::{
    Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior, params,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::{
    Caller, DataSpaceError, FieldMergeConflict, LARGE_SPACE_FANOUT_THRESHOLD,
    RECEIPT_MIN_RETAIN_COUNT, RECEIPT_TTL_MS, SpaceHint, canonical_json, deserialize_double_option,
    is_forbidden_key, is_safe_id, is_safe_name, notify_auth_change, now_ms, sha256_hex,
    spaces::MergeableFields, validate_json_value,
};
use crate::Snapshot;

const MAX_OPS_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_ACTION_BODY_BYTES: usize = 512 * 1024;
const MAX_BATCH_OPS: usize = 200;

pub(super) fn routes() -> Router<Snapshot> {
    Router::new()
        .route(
            "/api/spaces/{spaceId}/ops",
            post(submit_ops).layer(DefaultBodyLimit::max(MAX_OPS_BODY_BYTES)),
        )
        .route(
            "/api/spaces/{spaceId}/actions/{name}",
            post(invoke_action).layer(DefaultBodyLimit::max(MAX_ACTION_BODY_BYTES)),
        )
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SpaceOpInput {
    pub op_id: String,
    pub op: String,
    pub collection: String,
    pub record_id: String,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub subject_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub unique_key: Option<Option<String>>,
    pub base_revision: Option<i64>,
    pub body: Option<Value>,
    pub patch: Option<Value>,
    pub base_values: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SubmitOpsRequest {
    grant_id: String,
    ops: Vec<SpaceOpInput>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ActionRequest {
    grant_id: String,
    op_id: String,
    #[serde(default = "default_empty_object")]
    input: Value,
}

fn default_empty_object() -> Value {
    Value::Object(Map::new())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpResult {
    op_id: String,
    op: String,
    collection: String,
    record_id: String,
    subject_id: Option<String>,
    unique_key: Option<String>,
    revision: i64,
    seq: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    secondary_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body: Option<Value>,
    replayed: bool,
}

struct MemberAccess {
    role: String,
    grant_id: String,
    subject_id: Option<String>,
    revoked_at: Option<i64>,
}

struct SpaceMeta {
    head_seq: i64,
    mergeable_fields: MergeableFields,
}

struct ExistingRecord {
    subject_id: Option<String>,
    unique_key: Option<String>,
    revision: i64,
    body_json: String,
    deleted_at: Option<i64>,
}

struct NotificationTracker {
    has_space_wide: bool,
    subjects: BTreeSet<String>,
    mutated: bool,
}

impl NotificationTracker {
    fn new() -> Self {
        Self {
            has_space_wide: false,
            subjects: BTreeSet::new(),
            mutated: false,
        }
    }

    fn record_subject(&mut self, subject_id: Option<&str>) {
        self.mutated = true;
        match subject_id {
            Some(s) => {
                self.subjects.insert(s.to_owned());
            }
            None => {
                self.has_space_wide = true;
            }
        }
    }
}

fn validate_op_input(op: &SpaceOpInput) -> Result<(), DataSpaceError> {
    if !is_safe_name(&op.op_id, 128) {
        return Err(DataSpaceError::bad_request(
            "invalid_op",
            "opId 不能为空或包含非法字符",
        ));
    }
    if !matches!(
        op.op.as_str(),
        "insert" | "update" | "patch" | "delete" | "reassign"
    ) {
        return Err(DataSpaceError::bad_request(
            "invalid_op",
            "不支持的操作类型",
        ));
    }
    if !is_safe_name(&op.collection, 128) {
        return Err(DataSpaceError::bad_request(
            "invalid_op",
            "collection 名称无效",
        ));
    }
    if !is_safe_name(&op.record_id, 256) {
        return Err(DataSpaceError::bad_request(
            "invalid_op",
            "recordId 名称无效",
        ));
    }
    if let Some(Some(ref sid)) = op.subject_id
        && !is_safe_name(sid, 128)
    {
        return Err(DataSpaceError::bad_request("invalid_op", "subjectId 无效"));
    }
    if let Some(Some(ref uk)) = op.unique_key
        && !is_safe_name(uk, 256)
    {
        return Err(DataSpaceError::bad_request("invalid_op", "uniqueKey 无效"));
    }
    if let Some(rev) = op.base_revision
        && rev < 1
    {
        return Err(DataSpaceError::bad_request(
            "invalid_op",
            "baseRevision 必须为正整数",
        ));
    }
    if let Some(ref body) = op.body {
        validate_json_value(body, 0)?;
    }
    if let Some(ref patch) = op.patch {
        validate_json_value(patch, 0)?;
    }
    if let Some(ref base_values) = op.base_values {
        validate_json_value(base_values, 0)?;
    }

    match op.op.as_str() {
        "insert" | "update" => {
            if op.body.is_none() {
                return Err(DataSpaceError::bad_request(
                    "invalid_op",
                    "insert/update 操作必须提供 body",
                ));
            }
        }
        "patch" => {
            if op.base_revision.is_none() {
                return Err(DataSpaceError::bad_request(
                    "invalid_patch",
                    "patch 操作必须提供 baseRevision",
                ));
            }
            if !op.patch.as_ref().is_some_and(Value::is_object) {
                return Err(DataSpaceError::bad_request(
                    "invalid_patch",
                    "patch 必须是 JSON 对象",
                ));
            }
            if !op.base_values.as_ref().is_some_and(Value::is_object) {
                return Err(DataSpaceError::bad_request(
                    "invalid_patch",
                    "patch 操作必须提供 JSON 对象格式的 baseValues",
                ));
            }
        }
        "reassign" if op.subject_id.is_none() => {
            return Err(DataSpaceError::bad_request(
                "invalid_reassign",
                "reassign 操作必须显式指定 subjectId",
            ));
        }
        _ => {}
    }
    Ok(())
}

fn op_payload_hash(op: &SpaceOpInput) -> String {
    let normalized = json!({
        "op": op.op,
        "collection": op.collection,
        "recordId": op.record_id,
        "subjectId": op.subject_id,
        "uniqueKey": op.unique_key,
        "baseRevision": op.base_revision,
        "body": op.body,
        "patch": op.patch,
        "baseValues": op.base_values,
    });
    sha256_hex(canonical_json(&normalized).as_bytes())
}

fn load_space_and_member(
    tx: &Transaction<'_>,
    space_id: &str,
    user_id: &str,
    grant_id: &str,
) -> Result<(SpaceMeta, MemberAccess), DataSpaceError> {
    let space_row: Option<(i64, String)> = tx
        .prepare_cached(
            "SELECT head_seq, mergeable_fields_json FROM data_spaces
             WHERE space_id = ?1 AND deleted_at IS NULL",
        )?
        .query_row([space_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;

    let (head_seq, mergeable_raw) = space_row
        .ok_or_else(|| DataSpaceError::not_found("space_not_found", "数据空间不存在或无权访问"))?;

    let member_row: Option<MemberAccess> = tx
        .prepare_cached(
            "SELECT role, grant_id, subject_id, revoked_at FROM data_space_members
             WHERE space_id = ?1 AND user_id = ?2",
        )?
        .query_row(params![space_id, user_id], |row| {
            Ok(MemberAccess {
                role: row.get(0)?,
                grant_id: row.get(1)?,
                subject_id: row.get(2)?,
                revoked_at: row.get(3)?,
            })
        })
        .optional()?;

    let member = member_row
        .ok_or_else(|| DataSpaceError::not_found("space_not_found", "数据空间不存在或无权访问"))?;

    if member.revoked_at.is_some() || member.grant_id != grant_id {
        return Err(DataSpaceError::conflict(
            "grant_mismatch_or_revoked",
            "成员授权已变更或已撤销，请刷新快照",
        ));
    }

    if !matches!(member.role.as_str(), "owner" | "editor") {
        return Err(DataSpaceError::forbidden(
            "forbidden_viewer",
            "只读成员无权写入数据空间",
        ));
    }

    let mergeable_fields: MergeableFields =
        serde_json::from_str(&mergeable_raw).unwrap_or_else(|_| MergeableFields::List(Vec::new()));

    Ok((
        SpaceMeta {
            head_seq,
            mergeable_fields,
        },
        member,
    ))
}

fn load_record(
    tx: &Transaction<'_>,
    space_id: &str,
    collection: &str,
    record_id: &str,
) -> Result<Option<ExistingRecord>, DataSpaceError> {
    Ok(tx
        .prepare_cached(
            "SELECT subject_id, unique_key, revision, body_json, deleted_at
             FROM app_records
             WHERE space_id = ?1 AND collection = ?2 AND record_id = ?3",
        )?
        .query_row(params![space_id, collection, record_id], |row| {
            Ok(ExistingRecord {
                subject_id: row.get(0)?,
                unique_key: row.get(1)?,
                revision: row.get(2)?,
                body_json: row.get(3)?,
                deleted_at: row.get(4)?,
            })
        })
        .optional()?)
}

fn is_unique_constraint(err: &rusqlite::Error) -> bool {
    matches!(
        err,
        rusqlite::Error::SqliteFailure(inner, _)
            if inner.code == ErrorCode::ConstraintViolation
                && matches!(inner.extended_code.get(), 2067 | 1555)
    )
}

fn map_write_error(err: rusqlite::Error) -> DataSpaceError {
    if is_unique_constraint(&err) {
        DataSpaceError::conflict("unique_key_conflict", "唯一键冲突，该资源或时段已被占用")
    } else {
        DataSpaceError::from(err)
    }
}

fn check_receipt(
    tx: &Transaction<'_>,
    space_id: &str,
    actor_id: &str,
    grant_id: &str,
    op_id: &str,
    payload_hash: &str,
) -> Result<Option<Value>, DataSpaceError> {
    let prior: Option<(String, String)> = tx
        .prepare_cached(
            "SELECT payload_hash, result_json FROM app_op_receipts
             WHERE space_id = ?1 AND actor_id = ?2 AND grant_id = ?3 AND op_id = ?4",
        )?
        .query_row(params![space_id, actor_id, grant_id, op_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;

    let Some((saved_hash, result_json)) = prior else {
        return Ok(None);
    };
    if saved_hash != payload_hash {
        return Err(DataSpaceError::conflict(
            "op_id_reused_with_different_payload",
            "同一 opId 被用于不同的操作载荷",
        ));
    }
    let val: Value = serde_json::from_str(&result_json).map_err(|_| DataSpaceError::internal())?;
    Ok(Some(val))
}

struct ReceiptKey<'a> {
    space_id: &'a str,
    actor_id: &'a str,
    grant_id: &'a str,
    op_id: &'a str,
}

fn save_receipt(
    tx: &Transaction<'_>,
    key: ReceiptKey<'_>,
    payload_hash: &str,
    result_value: &Value,
    now: i64,
) -> Result<(), DataSpaceError> {
    let result_json =
        serde_json::to_string(result_value).map_err(|_| DataSpaceError::internal())?;
    tx.prepare_cached(
        "INSERT INTO app_op_receipts(
            space_id, actor_id, grant_id, op_id, payload_hash, status, result_json, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, 200, ?6, ?7)",
    )?
    .execute(params![
        key.space_id,
        key.actor_id,
        key.grant_id,
        key.op_id,
        payload_hash,
        result_json,
        now
    ])?;
    Ok(())
}

/// Strictly prunes receipts older than 14 days while ALWAYS retaining at least the last 128 ops
/// per `(space_id, actor_id, grant_id)`.
fn prune_receipts(
    tx: &Transaction<'_>,
    space_id: &str,
    actor_id: &str,
    grant_id: &str,
    now: i64,
) -> Result<(), DataSpaceError> {
    let cutoff = now.saturating_sub(RECEIPT_TTL_MS);
    tx.prepare_cached(
        "DELETE FROM app_op_receipts
         WHERE space_id = ?1 AND actor_id = ?2 AND grant_id = ?3
           AND created_at < ?4
           AND op_id NOT IN (
               SELECT op_id FROM app_op_receipts
               WHERE space_id = ?1 AND actor_id = ?2 AND grant_id = ?3
               ORDER BY created_at DESC, op_id DESC
               LIMIT ?5
           )",
    )?
    .execute(params![
        space_id,
        actor_id,
        grant_id,
        cutoff,
        RECEIPT_MIN_RETAIN_COUNT
    ])?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn apply_single_op(
    tx: &Transaction<'_>,
    space_id: &str,
    actor_id: &str,
    member: &MemberAccess,
    space: &mut SpaceMeta,
    op: &SpaceOpInput,
    now: i64,
    tracker: &mut NotificationTracker,
    use_receipt_table: bool,
) -> Result<OpResult, DataSpaceError> {
    let payload_hash = op_payload_hash(op);
    if use_receipt_table
        && let Some(cached) = check_receipt(
            tx,
            space_id,
            actor_id,
            &member.grant_id,
            &op.op_id,
            &payload_hash,
        )?
    {
        let mut parsed: OpResult =
            serde_json::from_value(cached).map_err(|_| DataSpaceError::internal())?;
        parsed.replayed = true;
        return Ok(parsed);
    }

    // Subject-scoped write ACL enforcement BEFORE looking up record IDs on explicit forged subjects.
    if let Some(ref member_subj) = member.subject_id {
        if op.op == "reassign" {
            return Err(DataSpaceError::forbidden(
                "forbidden_reassign",
                "主体隔离成员无权转移记录归属主体",
            ));
        }
        if let Some(ref explicit_subj) = op.subject_id {
            match explicit_subj {
                Some(s) if s == member_subj => {}
                _ => {
                    return Err(DataSpaceError::forbidden(
                        "forbidden_subject_scope",
                        "不能伪造或越权指定其他主体的记录",
                    ));
                }
            }
        }
    }

    let result = match op.op.as_str() {
        "insert" => {
            let body = op
                .body
                .as_ref()
                .ok_or_else(|| DataSpaceError::bad_request("invalid_op", "缺少 body"))?;
            let body_json = serde_json::to_string(body).map_err(|_| DataSpaceError::internal())?;
            let effective_subject = match &member.subject_id {
                Some(member_subj) => Some(member_subj.clone()),
                None => op.subject_id.clone().flatten(),
            };
            let unique_key = op.unique_key.clone().flatten();

            let existing = load_record(tx, space_id, &op.collection, &op.record_id)?;
            let revision = match existing {
                Some(rec) => {
                    if let Some(ref member_subj) = member.subject_id
                        && rec.subject_id.as_deref() != Some(member_subj.as_str())
                    {
                        // Do not reveal another subject's recordId existence.
                        return Err(DataSpaceError::not_found(
                            "record_not_found",
                            "记录不存在或无权访问",
                        ));
                    }
                    if rec.deleted_at.is_none() {
                        return Err(DataSpaceError::conflict(
                            "record_already_exists",
                            "记录已存在",
                        ));
                    }
                    let next_rev = rec.revision + 1;
                    tx.prepare_cached(
                        "UPDATE app_records
                         SET subject_id = ?1, unique_key = ?2, revision = ?3, body_json = ?4,
                             updated_by = ?5, updated_at = ?6, deleted_at = NULL
                         WHERE space_id = ?7 AND collection = ?8 AND record_id = ?9",
                    )?
                    .execute(params![
                        effective_subject,
                        unique_key,
                        next_rev,
                        body_json,
                        actor_id,
                        now,
                        space_id,
                        op.collection,
                        op.record_id
                    ])
                    .map_err(map_write_error)?;
                    next_rev
                }
                None => {
                    tx.prepare_cached(
                        "INSERT INTO app_records(
                            space_id, collection, record_id, subject_id, unique_key,
                            revision, body_json, updated_by, updated_at, deleted_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8, NULL)",
                    )?
                    .execute(params![
                        space_id,
                        op.collection,
                        op.record_id,
                        effective_subject,
                        unique_key,
                        body_json,
                        actor_id,
                        now
                    ])
                    .map_err(map_write_error)?;
                    1
                }
            };

            space.head_seq += 1;
            let seq = space.head_seq;
            tx.prepare_cached(
                "INSERT INTO app_changes(
                    space_id, seq, collection, record_id, subject_id,
                    op, revision, actor_id, body_json, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'insert', ?6, ?7, ?8, ?9)",
            )?
            .execute(params![
                space_id,
                seq,
                op.collection,
                op.record_id,
                effective_subject,
                revision,
                actor_id,
                body_json,
                now
            ])?;

            tracker.record_subject(effective_subject.as_deref());
            OpResult {
                op_id: op.op_id.clone(),
                op: op.op.clone(),
                collection: op.collection.clone(),
                record_id: op.record_id.clone(),
                subject_id: effective_subject,
                unique_key,
                revision,
                seq,
                secondary_seq: None,
                body: Some(body.clone()),
                replayed: false,
            }
        }
        "update" => {
            let body = op
                .body
                .as_ref()
                .ok_or_else(|| DataSpaceError::bad_request("invalid_op", "缺少 body"))?;
            let rec =
                load_record(tx, space_id, &op.collection, &op.record_id)?.ok_or_else(|| {
                    DataSpaceError::not_found("record_not_found", "记录不存在或无权访问")
                })?;

            if let Some(ref member_subj) = member.subject_id
                && rec.subject_id.as_deref() != Some(member_subj.as_str())
            {
                return Err(DataSpaceError::not_found(
                    "record_not_found",
                    "记录不存在或无权访问",
                ));
            }
            if rec.deleted_at.is_some() {
                return Err(DataSpaceError::not_found(
                    "record_not_found",
                    "记录不存在或已删除",
                ));
            }
            if let Some(ref requested_subj) = op.subject_id
                && requested_subj != &rec.subject_id
            {
                return Err(DataSpaceError::bad_request(
                    "use_reassign_to_change_subject",
                    "修改记录归属主体请使用 reassign 操作",
                ));
            }
            if let Some(expected) = op.base_revision
                && expected != rec.revision
            {
                let mut extra = Map::new();
                extra.insert("serverRevision".into(), json!(rec.revision));
                return Err(DataSpaceError::with_extra(
                    StatusCode::CONFLICT,
                    "version_conflict",
                    "记录版本已更新，请刷新后再试",
                    extra,
                ));
            }

            let next_unique_key = match &op.unique_key {
                Some(explicit) => explicit.clone(),
                None => rec.unique_key.clone(),
            };
            let body_json = serde_json::to_string(body).map_err(|_| DataSpaceError::internal())?;
            let next_rev = rec.revision + 1;

            tx.prepare_cached(
                "UPDATE app_records
                 SET unique_key = ?1, revision = ?2, body_json = ?3, updated_by = ?4, updated_at = ?5
                 WHERE space_id = ?6 AND collection = ?7 AND record_id = ?8 AND deleted_at IS NULL",
            )?
            .execute(params![
                next_unique_key,
                next_rev,
                body_json,
                actor_id,
                now,
                space_id,
                op.collection,
                op.record_id
            ])
            .map_err(map_write_error)?;

            space.head_seq += 1;
            let seq = space.head_seq;
            tx.prepare_cached(
                "INSERT INTO app_changes(
                    space_id, seq, collection, record_id, subject_id,
                    op, revision, actor_id, body_json, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'update', ?6, ?7, ?8, ?9)",
            )?
            .execute(params![
                space_id,
                seq,
                op.collection,
                op.record_id,
                rec.subject_id,
                next_rev,
                actor_id,
                body_json,
                now
            ])?;

            tracker.record_subject(rec.subject_id.as_deref());
            OpResult {
                op_id: op.op_id.clone(),
                op: op.op.clone(),
                collection: op.collection.clone(),
                record_id: op.record_id.clone(),
                subject_id: rec.subject_id,
                unique_key: next_unique_key,
                revision: next_rev,
                seq,
                secondary_seq: None,
                body: Some(body.clone()),
                replayed: false,
            }
        }
        "patch" => {
            let base_revision = op
                .base_revision
                .ok_or_else(|| DataSpaceError::bad_request("invalid_patch", "缺少 baseRevision"))?;
            let patch_obj = op
                .patch
                .as_ref()
                .and_then(Value::as_object)
                .ok_or_else(|| DataSpaceError::bad_request("invalid_patch", "patch 必须是对象"))?;
            let base_values = op
                .base_values
                .as_ref()
                .and_then(Value::as_object)
                .ok_or_else(|| {
                    DataSpaceError::bad_request("invalid_patch", "baseValues 必须是对象")
                })?;

            let rec =
                load_record(tx, space_id, &op.collection, &op.record_id)?.ok_or_else(|| {
                    DataSpaceError::not_found("record_not_found", "记录不存在或无权访问")
                })?;

            if let Some(ref member_subj) = member.subject_id
                && rec.subject_id.as_deref() != Some(member_subj.as_str())
            {
                return Err(DataSpaceError::not_found(
                    "record_not_found",
                    "记录不存在或无权访问",
                ));
            }
            if rec.deleted_at.is_some() {
                return Err(DataSpaceError::conflict(
                    "record_deleted_conflict",
                    "记录已被删除，无法合并修改",
                ));
            }
            if base_revision > rec.revision {
                return Err(DataSpaceError::bad_request(
                    "invalid_base_revision",
                    "baseRevision 超出服务端当前版本",
                ));
            }

            let current_val: Value =
                serde_json::from_str(&rec.body_json).map_err(|_| DataSpaceError::internal())?;
            let Value::Object(mut current_map) = current_val else {
                return Err(DataSpaceError::bad_request(
                    "non_object_body_cannot_patch",
                    "非对象记录体不支持局部 patch，请使用 update 整体替换",
                ));
            };

            if rec.revision > base_revision {
                let mut conflicts = Vec::new();
                for (field, client_val) in patch_obj {
                    if is_forbidden_key(field) {
                        return Err(DataSpaceError::bad_request(
                            "forbidden_key",
                            "patch 包含非法字段名",
                        ));
                    }
                    let server_val = current_map.get(field).cloned().unwrap_or(Value::Null);
                    let base_val = base_values.get(field).cloned().unwrap_or(Value::Null);
                    let can_merge = space.mergeable_fields.allows(&op.collection, field)
                        && server_val == base_val;
                    if !can_merge {
                        conflicts.push(FieldMergeConflict {
                            field: field.clone(),
                            base_value: base_val,
                            server_value: server_val,
                            client_value: client_val.clone(),
                        });
                    }
                }
                if !conflicts.is_empty() {
                    let first = &conflicts[0];
                    let mut extra = Map::new();
                    extra.insert("field".into(), Value::String(first.field.clone()));
                    extra.insert("baseValue".into(), first.base_value.clone());
                    extra.insert("serverValue".into(), first.server_value.clone());
                    extra.insert("clientValue".into(), first.client_value.clone());
                    extra.insert("serverRevision".into(), json!(rec.revision));
                    extra.insert(
                        "conflicts".into(),
                        serde_json::to_value(&conflicts).map_err(|_| DataSpaceError::internal())?,
                    );
                    return Err(DataSpaceError::with_extra(
                        StatusCode::CONFLICT,
                        "field_merge_conflict",
                        "字段发生并发修改冲突，请核对后重试",
                        extra,
                    ));
                }
            }

            for (field, client_val) in patch_obj {
                if is_forbidden_key(field) {
                    return Err(DataSpaceError::bad_request(
                        "forbidden_key",
                        "patch 包含非法字段名",
                    ));
                }
                current_map.insert(field.clone(), client_val.clone());
            }

            let merged_body = Value::Object(current_map);
            let body_json =
                serde_json::to_string(&merged_body).map_err(|_| DataSpaceError::internal())?;
            let next_unique_key = match &op.unique_key {
                Some(explicit) => explicit.clone(),
                None => rec.unique_key.clone(),
            };
            let next_rev = rec.revision + 1;

            tx.prepare_cached(
                "UPDATE app_records
                 SET unique_key = ?1, revision = ?2, body_json = ?3, updated_by = ?4, updated_at = ?5
                 WHERE space_id = ?6 AND collection = ?7 AND record_id = ?8 AND deleted_at IS NULL",
            )?
            .execute(params![
                next_unique_key,
                next_rev,
                body_json,
                actor_id,
                now,
                space_id,
                op.collection,
                op.record_id
            ])
            .map_err(map_write_error)?;

            space.head_seq += 1;
            let seq = space.head_seq;
            tx.prepare_cached(
                "INSERT INTO app_changes(
                    space_id, seq, collection, record_id, subject_id,
                    op, revision, actor_id, body_json, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'patch', ?6, ?7, ?8, ?9)",
            )?
            .execute(params![
                space_id,
                seq,
                op.collection,
                op.record_id,
                rec.subject_id,
                next_rev,
                actor_id,
                body_json,
                now
            ])?;

            tracker.record_subject(rec.subject_id.as_deref());
            OpResult {
                op_id: op.op_id.clone(),
                op: op.op.clone(),
                collection: op.collection.clone(),
                record_id: op.record_id.clone(),
                subject_id: rec.subject_id,
                unique_key: next_unique_key,
                revision: next_rev,
                seq,
                secondary_seq: None,
                body: Some(merged_body),
                replayed: false,
            }
        }
        "delete" => {
            let rec =
                load_record(tx, space_id, &op.collection, &op.record_id)?.ok_or_else(|| {
                    DataSpaceError::not_found("record_not_found", "记录不存在或无权访问")
                })?;

            if let Some(ref member_subj) = member.subject_id
                && rec.subject_id.as_deref() != Some(member_subj.as_str())
            {
                return Err(DataSpaceError::not_found(
                    "record_not_found",
                    "记录不存在或无权访问",
                ));
            }
            if rec.deleted_at.is_some() {
                return Err(DataSpaceError::not_found(
                    "record_not_found",
                    "记录不存在或已删除",
                ));
            }
            if let Some(expected) = op.base_revision
                && expected != rec.revision
            {
                let mut extra = Map::new();
                extra.insert("serverRevision".into(), json!(rec.revision));
                return Err(DataSpaceError::with_extra(
                    StatusCode::CONFLICT,
                    "version_conflict",
                    "记录版本已更新，请刷新后再试",
                    extra,
                ));
            }

            let next_rev = rec.revision + 1;
            tx.prepare_cached(
                "UPDATE app_records
                 SET deleted_at = ?1, revision = ?2, updated_by = ?3, updated_at = ?1
                 WHERE space_id = ?4 AND collection = ?5 AND record_id = ?6 AND deleted_at IS NULL",
            )?
            .execute(params![
                now,
                next_rev,
                actor_id,
                space_id,
                op.collection,
                op.record_id
            ])?;

            space.head_seq += 1;
            let seq = space.head_seq;
            tx.prepare_cached(
                "INSERT INTO app_changes(
                    space_id, seq, collection, record_id, subject_id,
                    op, revision, actor_id, body_json, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'delete', ?6, ?7, NULL, ?8)",
            )?
            .execute(params![
                space_id,
                seq,
                op.collection,
                op.record_id,
                rec.subject_id,
                next_rev,
                actor_id,
                now
            ])?;

            tracker.record_subject(rec.subject_id.as_deref());
            OpResult {
                op_id: op.op_id.clone(),
                op: op.op.clone(),
                collection: op.collection.clone(),
                record_id: op.record_id.clone(),
                subject_id: rec.subject_id,
                unique_key: rec.unique_key,
                revision: next_rev,
                seq,
                secondary_seq: None,
                body: None,
                replayed: false,
            }
        }
        "reassign" => {
            if member.subject_id.is_some() {
                return Err(DataSpaceError::forbidden(
                    "forbidden_reassign",
                    "主体隔离成员无权转移记录归属主体",
                ));
            }
            let new_subject = op.subject_id.clone().ok_or_else(|| {
                DataSpaceError::bad_request("invalid_reassign", "reassign 必须指定目标 subjectId")
            })?;
            let rec =
                load_record(tx, space_id, &op.collection, &op.record_id)?.ok_or_else(|| {
                    DataSpaceError::not_found("record_not_found", "记录不存在或无权访问")
                })?;
            if rec.deleted_at.is_some() {
                return Err(DataSpaceError::not_found(
                    "record_not_found",
                    "记录不存在或已删除",
                ));
            }
            if let Some(expected) = op.base_revision
                && expected != rec.revision
            {
                let mut extra = Map::new();
                extra.insert("serverRevision".into(), json!(rec.revision));
                return Err(DataSpaceError::with_extra(
                    StatusCode::CONFLICT,
                    "version_conflict",
                    "记录版本已更新，请刷新后再试",
                    extra,
                ));
            }
            if rec.subject_id == new_subject {
                return Err(DataSpaceError::bad_request(
                    "same_subject_reassign",
                    "目标主体与当前主体一致",
                ));
            }

            let next_rev = rec.revision + 1;
            tx.prepare_cached(
                "UPDATE app_records
                 SET subject_id = ?1, revision = ?2, updated_by = ?3, updated_at = ?4
                 WHERE space_id = ?5 AND collection = ?6 AND record_id = ?7 AND deleted_at IS NULL",
            )?
            .execute(params![
                new_subject,
                next_rev,
                actor_id,
                now,
                space_id,
                op.collection,
                op.record_id
            ])?;

            // Atomically emit TWO app_changes rows:
            // seq: (old_subject, op='revoke_subject')
            // seq+1: (new_subject, op='upsert')
            space.head_seq += 1;
            let revoke_seq = space.head_seq;
            tx.prepare_cached(
                "INSERT INTO app_changes(
                    space_id, seq, collection, record_id, subject_id,
                    op, revision, actor_id, body_json, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'revoke_subject', ?6, ?7, NULL, ?8)",
            )?
            .execute(params![
                space_id,
                revoke_seq,
                op.collection,
                op.record_id,
                rec.subject_id,
                next_rev,
                actor_id,
                now
            ])?;

            space.head_seq += 1;
            let upsert_seq = space.head_seq;
            tx.prepare_cached(
                "INSERT INTO app_changes(
                    space_id, seq, collection, record_id, subject_id,
                    op, revision, actor_id, body_json, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'upsert', ?6, ?7, ?8, ?9)",
            )?
            .execute(params![
                space_id,
                upsert_seq,
                op.collection,
                op.record_id,
                new_subject,
                next_rev,
                actor_id,
                rec.body_json,
                now
            ])?;

            tracker.record_subject(rec.subject_id.as_deref());
            tracker.record_subject(new_subject.as_deref());

            let parsed_body: Value =
                serde_json::from_str(&rec.body_json).map_err(|_| DataSpaceError::internal())?;
            OpResult {
                op_id: op.op_id.clone(),
                op: op.op.clone(),
                collection: op.collection.clone(),
                record_id: op.record_id.clone(),
                subject_id: new_subject,
                unique_key: rec.unique_key,
                revision: next_rev,
                seq: revoke_seq,
                secondary_seq: Some(upsert_seq),
                body: Some(parsed_body),
                replayed: false,
            }
        }
        _ => {
            return Err(DataSpaceError::bad_request(
                "invalid_op",
                "不支持的操作类型",
            ));
        }
    };

    if use_receipt_table {
        let receipt_val = serde_json::to_value(&result).map_err(|_| DataSpaceError::internal())?;
        save_receipt(
            tx,
            ReceiptKey {
                space_id,
                actor_id,
                grant_id: &member.grant_id,
                op_id: &op.op_id,
            },
            &payload_hash,
            &receipt_val,
            now,
        )?;
    }

    Ok(result)
}

fn finish_mutations(
    tx: &Transaction<'_>,
    space_id: &str,
    actor_id: &str,
    grant_id: &str,
    space: &SpaceMeta,
    now: i64,
    tracker: &NotificationTracker,
) -> Result<Vec<SpaceHint>, DataSpaceError> {
    if !tracker.mutated {
        return Ok(Vec::new());
    }

    tx.prepare_cached("UPDATE data_spaces SET head_seq = ?1, updated_at = ?2 WHERE space_id = ?3")?
        .execute(params![space.head_seq, now, space_id])?;

    prune_receipts(tx, space_id, actor_id, grant_id, now)?;

    let mut hints = Vec::new();
    if !tracker.has_space_wide {
        // Scoped notification: ONLY space-wide owners/editors + target subject users (zero O(N) fan-out!).
        let mut recipients = BTreeSet::new();
        {
            let mut stmt = tx.prepare_cached(
                "SELECT user_id FROM data_space_members
                 WHERE space_id = ?1 AND revoked_at IS NULL
                   AND subject_id IS NULL AND role IN ('owner', 'editor')",
            )?;
            let mut rows = stmt.query([space_id])?;
            while let Some(row) = rows.next()? {
                recipients.insert(row.get::<_, String>(0)?);
            }
        }
        {
            let mut stmt = tx.prepare_cached(
                "SELECT user_id FROM data_space_members
                 WHERE space_id = ?1 AND revoked_at IS NULL AND subject_id = ?2",
            )?;
            for subj in &tracker.subjects {
                let mut rows = stmt.query(params![space_id, subj])?;
                while let Some(row) = rows.next()? {
                    recipients.insert(row.get::<_, String>(0)?);
                }
                hints.push(SpaceHint {
                    space_id: space_id.to_owned(),
                    head_seq: space.head_seq,
                    subject_id: Some(subj.clone()),
                    kind: "dataSpace".into(),
                });
            }
        }
        for user_id in recipients {
            notify_auth_change(tx, &user_id, "dataSpace", space_id)?;
        }
    } else {
        // Space-wide change: check active member count.
        let active_count: i64 = tx
            .prepare_cached(
                "SELECT count(*) FROM data_space_members
                 WHERE space_id = ?1 AND revoked_at IS NULL",
            )?
            .query_row([space_id], |row| row.get(0))?;

        if (active_count as usize) <= LARGE_SPACE_FANOUT_THRESHOLD {
            let mut stmt = tx.prepare_cached(
                "SELECT user_id FROM data_space_members
                 WHERE space_id = ?1 AND revoked_at IS NULL",
            )?;
            let mut rows = stmt.query([space_id])?;
            while let Some(row) = rows.next()? {
                let user_id: String = row.get(0)?;
                notify_auth_change(tx, &user_id, "dataSpace", space_id)?;
            }
        }
        // Always emit in-memory broadcast hint (primary delivery path when active_count > 32).
        hints.push(SpaceHint {
            space_id: space_id.to_owned(),
            head_seq: space.head_seq,
            subject_id: None,
            kind: "dataSpace".into(),
        });
    }

    Ok(hints)
}

/// Execute a single validated DataSpace mutation inside an atomic `BEGIN IMMEDIATE`
/// transaction for an in-process caller (e.g., Pi domain tools or Business Command Gateway).
///
/// Enforces the exact same invariants as `POST /api/spaces/{spaceId}/ops`: live non-revoked
/// `grant_id`, `owner`/`editor` ACL, subject scope, `app_op_receipts` idempotency, CAS
/// `baseRevision`, `unique_key` conflict mapping, 3-way `mergeable_fields`, `app_changes`,
/// and `SpaceHint` emission.
pub(crate) fn apply_tool_op(
    db: &mut Connection,
    space_id: &str,
    actor_id: &str,
    op: &SpaceOpInput,
) -> Result<(Value, Vec<SpaceHint>), DataSpaceError> {
    if !is_safe_id(space_id) {
        return Err(DataSpaceError::not_found(
            "space_not_found",
            "数据空间不存在或无权访问",
        ));
    }
    validate_op_input(op)?;

    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let grant_id: Option<String> = tx
        .prepare_cached(
            "SELECT m.grant_id
             FROM data_space_members m
             JOIN data_spaces s ON s.space_id = m.space_id
             WHERE m.space_id = ?1 AND m.user_id = ?2
               AND m.revoked_at IS NULL AND s.deleted_at IS NULL",
        )?
        .query_row(params![space_id, actor_id], |r| r.get(0))
        .optional()?;
    let Some(grant_id) = grant_id else {
        return Err(DataSpaceError::not_found(
            "space_not_found",
            "数据空间不存在或无权访问",
        ));
    };

    let now = now_ms()?;
    let (mut space, member) = load_space_and_member(&tx, space_id, actor_id, &grant_id)?;
    let mut tracker = NotificationTracker::new();
    let result = apply_single_op(
        &tx,
        space_id,
        actor_id,
        &member,
        &mut space,
        op,
        now,
        &mut tracker,
        true,
    )?;
    let hints = finish_mutations(&tx, space_id, actor_id, &grant_id, &space, now, &tracker)?;
    let response = json!({
        "ok": true,
        "spaceId": space_id,
        "grantId": grant_id,
        "headSeq": space.head_seq,
        "result": result,
    });
    tx.commit()?;
    Ok((response, hints))
}

async fn submit_ops(
    caller: Caller,
    Path(space_id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>, DataSpaceError> {
    if !is_safe_id(&space_id) {
        return Err(DataSpaceError::not_found(
            "space_not_found",
            "数据空间不存在或无权访问",
        ));
    }
    let raw: Value = serde_json::from_slice(&body)
        .map_err(|_| DataSpaceError::bad_request("invalid_json", "操作请求格式有误"))?;
    if !raw.is_object() {
        return Err(DataSpaceError::bad_request(
            "invalid_json",
            "操作请求必须是 JSON 对象",
        ));
    }
    let req: SubmitOpsRequest = serde_json::from_value(raw)
        .map_err(|_| DataSpaceError::bad_request("invalid_ops", "操作参数无效"))?;

    if !is_safe_name(&req.grant_id, 128) || req.ops.is_empty() || req.ops.len() > MAX_BATCH_OPS {
        return Err(DataSpaceError::bad_request(
            "invalid_ops",
            "grantId 无效或 ops 数量超出 1..=200 限制",
        ));
    }
    for op in &req.ops {
        validate_op_input(op)?;
    }

    let grant_id = req.grant_id;
    let ops = req.ops;

    let response = caller
        .write(move |tx, actor| {
            let now = now_ms()?;
            let (mut space, member) =
                load_space_and_member(tx, &space_id, &actor.user_id, &grant_id)?;
            let mut tracker = NotificationTracker::new();
            let mut results = Vec::with_capacity(ops.len());

            for op in &ops {
                let res = apply_single_op(
                    tx,
                    &space_id,
                    &actor.user_id,
                    &member,
                    &mut space,
                    op,
                    now,
                    &mut tracker,
                    true,
                )?;
                results.push(res);
            }

            let hints = finish_mutations(
                tx,
                &space_id,
                &actor.user_id,
                &grant_id,
                &space,
                now,
                &tracker,
            )?;

            Ok((
                json!({
                    "spaceId": space_id,
                    "grantId": grant_id,
                    "headSeq": space.head_seq,
                    "results": results
                }),
                hints,
            ))
        })
        .await?;

    Ok(Json(response))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BookSlotInput {
    collection: Option<String>,
    record_id: Option<String>,
    slot_key: String,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    subject_id: Option<Option<String>>,
    details: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CancelSlotInput {
    collection: Option<String>,
    record_id: String,
    base_revision: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MarkCompleteInput {
    collection: Option<String>,
    record_id: String,
    completed: Option<bool>,
    base_revision: Option<i64>,
    base_values: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BatchRecordsInput {
    ops: Vec<SpaceOpInput>,
}

async fn invoke_action(
    caller: Caller,
    Path((space_id, action_name)): Path<(String, String)>,
    body: Bytes,
) -> Result<Json<Value>, DataSpaceError> {
    if !is_safe_id(&space_id) {
        return Err(DataSpaceError::not_found(
            "space_not_found",
            "数据空间不存在或无权访问",
        ));
    }
    if !matches!(
        action_name.as_str(),
        "book_slot" | "cancel_slot" | "mark_complete" | "batch_records"
    ) {
        return Err(DataSpaceError::not_found(
            "unknown_action",
            "未登记的业务操作",
        ));
    }
    let raw: Value = serde_json::from_slice(&body)
        .map_err(|_| DataSpaceError::bad_request("invalid_json", "动作请求格式有误"))?;
    if !raw.is_object() {
        return Err(DataSpaceError::bad_request(
            "invalid_json",
            "动作请求必须是 JSON 对象",
        ));
    }
    let req: ActionRequest = serde_json::from_value(raw)
        .map_err(|_| DataSpaceError::bad_request("invalid_action", "动作请求参数无效"))?;
    if !is_safe_name(&req.grant_id, 128) || !is_safe_name(&req.op_id, 128) {
        return Err(DataSpaceError::bad_request(
            "invalid_action",
            "grantId 或 opId 无效",
        ));
    }
    validate_json_value(&req.input, 0)?;

    let action_hash = sha256_hex(
        canonical_json(&json!({
            "action": action_name,
            "input": req.input,
        }))
        .as_bytes(),
    );

    let grant_id = req.grant_id;
    let op_id = req.op_id;
    let input = req.input;

    let response = caller
        .write(move |tx, actor| {
            let now = now_ms()?;
            let (mut space, member) =
                load_space_and_member(tx, &space_id, &actor.user_id, &grant_id)?;

            // Action-level idempotency via the exact same app_op_receipts table.
            if let Some(mut cached) = check_receipt(
                tx,
                &space_id,
                &actor.user_id,
                &grant_id,
                &op_id,
                &action_hash,
            )? {
                if let Some(obj) = cached.as_object_mut() {
                    obj.insert("replayed".into(), Value::Bool(true));
                }
                return Ok((cached, Vec::new()));
            }

            let mut tracker = NotificationTracker::new();
            let mut action_results: Vec<OpResult> = Vec::new();

            match action_name.as_str() {
                "book_slot" => {
                    let parsed: BookSlotInput = serde_json::from_value(input).map_err(|_| {
                        DataSpaceError::bad_request("invalid_action_input", "book_slot 参数无效")
                    })?;
                    let collection = parsed.collection.unwrap_or_else(|| "bookings".into());
                    let record_id = parsed
                        .record_id
                        .unwrap_or_else(|| Uuid::new_v4().to_string());
                    if !is_safe_name(&parsed.slot_key, 256) {
                        return Err(DataSpaceError::bad_request(
                            "invalid_action_input",
                            "slotKey 无效",
                        ));
                    }
                    let mut body_map = match parsed.details {
                        Some(Value::Object(m)) => m,
                        Some(_) => {
                            return Err(DataSpaceError::bad_request(
                                "invalid_action_input",
                                "details 必须是 JSON 对象",
                            ));
                        }
                        None => Map::new(),
                    };
                    body_map.insert("slotKey".into(), Value::String(parsed.slot_key.clone()));
                    body_map.insert("status".into(), Value::String("booked".into()));
                    body_map.insert("bookedBy".into(), Value::String(actor.user_id.clone()));
                    body_map.insert("bookedAt".into(), json!(now));

                    let op = SpaceOpInput {
                        op_id: op_id.clone(),
                        op: "insert".into(),
                        collection,
                        record_id,
                        subject_id: parsed.subject_id,
                        unique_key: Some(Some(parsed.slot_key)),
                        base_revision: None,
                        body: Some(Value::Object(body_map)),
                        patch: None,
                        base_values: None,
                    };
                    validate_op_input(&op)?;
                    let res = apply_single_op(
                        tx,
                        &space_id,
                        &actor.user_id,
                        &member,
                        &mut space,
                        &op,
                        now,
                        &mut tracker,
                        false,
                    )?;
                    action_results.push(res);
                }
                "cancel_slot" => {
                    let parsed: CancelSlotInput = serde_json::from_value(input).map_err(|_| {
                        DataSpaceError::bad_request("invalid_action_input", "cancel_slot 参数无效")
                    })?;
                    let collection = parsed.collection.unwrap_or_else(|| "bookings".into());
                    let op = SpaceOpInput {
                        op_id: op_id.clone(),
                        op: "delete".into(),
                        collection,
                        record_id: parsed.record_id,
                        subject_id: None,
                        unique_key: None,
                        base_revision: parsed.base_revision,
                        body: None,
                        patch: None,
                        base_values: None,
                    };
                    validate_op_input(&op)?;
                    let res = apply_single_op(
                        tx,
                        &space_id,
                        &actor.user_id,
                        &member,
                        &mut space,
                        &op,
                        now,
                        &mut tracker,
                        false,
                    )?;
                    action_results.push(res);
                }
                "mark_complete" => {
                    let parsed: MarkCompleteInput =
                        serde_json::from_value(input).map_err(|_| {
                            DataSpaceError::bad_request(
                                "invalid_action_input",
                                "mark_complete 参数无效",
                            )
                        })?;
                    let collection = parsed.collection.unwrap_or_else(|| "tasks".into());
                    let completed = parsed.completed.unwrap_or(true);
                    let mut patch_map = Map::new();
                    patch_map.insert("completed".into(), Value::Bool(completed));
                    patch_map.insert(
                        "completedAt".into(),
                        if completed { json!(now) } else { Value::Null },
                    );
                    patch_map.insert(
                        "completedBy".into(),
                        if completed {
                            Value::String(actor.user_id.clone())
                        } else {
                            Value::Null
                        },
                    );

                    let op = if let (Some(base_rev), Some(base_vals)) =
                        (parsed.base_revision, parsed.base_values)
                    {
                        SpaceOpInput {
                            op_id: op_id.clone(),
                            op: "patch".into(),
                            collection,
                            record_id: parsed.record_id,
                            subject_id: None,
                            unique_key: None,
                            base_revision: Some(base_rev),
                            body: None,
                            patch: Some(Value::Object(patch_map)),
                            base_values: Some(base_vals),
                        }
                    } else {
                        // Load existing record body, merge completion fields, and run CAS update.
                        let existing = load_record(tx, &space_id, &collection, &parsed.record_id)?
                            .ok_or_else(|| {
                                DataSpaceError::not_found(
                                    "record_not_found",
                                    "记录不存在或无权访问",
                                )
                            })?;
                        if let Some(ref member_subj) = member.subject_id
                            && existing.subject_id.as_deref() != Some(member_subj.as_str())
                        {
                            return Err(DataSpaceError::not_found(
                                "record_not_found",
                                "记录不存在或无权访问",
                            ));
                        }
                        if existing.deleted_at.is_some() {
                            return Err(DataSpaceError::not_found(
                                "record_not_found",
                                "记录不存在或已删除",
                            ));
                        }
                        let val: Value = serde_json::from_str(&existing.body_json)
                            .map_err(|_| DataSpaceError::internal())?;
                        let Value::Object(mut obj) = val else {
                            return Err(DataSpaceError::bad_request(
                                "non_object_body_cannot_patch",
                                "非对象记录体不支持 mark_complete",
                            ));
                        };
                        for (k, v) in patch_map {
                            obj.insert(k, v);
                        }
                        SpaceOpInput {
                            op_id: op_id.clone(),
                            op: "update".into(),
                            collection,
                            record_id: parsed.record_id,
                            subject_id: None,
                            unique_key: None,
                            base_revision: parsed.base_revision.or(Some(existing.revision)),
                            body: Some(Value::Object(obj)),
                            patch: None,
                            base_values: None,
                        }
                    };
                    validate_op_input(&op)?;
                    let res = apply_single_op(
                        tx,
                        &space_id,
                        &actor.user_id,
                        &member,
                        &mut space,
                        &op,
                        now,
                        &mut tracker,
                        false,
                    )?;
                    action_results.push(res);
                }
                "batch_records" => {
                    let parsed: BatchRecordsInput =
                        serde_json::from_value(input).map_err(|_| {
                            DataSpaceError::bad_request(
                                "invalid_action_input",
                                "batch_records 参数无效",
                            )
                        })?;
                    if parsed.ops.is_empty() || parsed.ops.len() > MAX_BATCH_OPS {
                        return Err(DataSpaceError::bad_request(
                            "invalid_action_input",
                            "ops 数量必须在 1..=200 之间",
                        ));
                    }
                    for sub_op in &parsed.ops {
                        validate_op_input(sub_op)?;
                        let res = apply_single_op(
                            tx,
                            &space_id,
                            &actor.user_id,
                            &member,
                            &mut space,
                            sub_op,
                            now,
                            &mut tracker,
                            false,
                        )?;
                        action_results.push(res);
                    }
                }
                _ => unreachable!("checked allowlist above"),
            }

            let response_value = json!({
                "spaceId": space_id,
                "grantId": grant_id,
                "action": action_name,
                "opId": op_id,
                "headSeq": space.head_seq,
                "replayed": false,
                "results": action_results
            });

            save_receipt(
                tx,
                ReceiptKey {
                    space_id: &space_id,
                    actor_id: &actor.user_id,
                    grant_id: &grant_id,
                    op_id: &op_id,
                },
                &action_hash,
                &response_value,
                now,
            )?;

            let hints = finish_mutations(
                tx,
                &space_id,
                &actor.user_id,
                &grant_id,
                &space,
                now,
                &tracker,
            )?;

            Ok((response_value, hints))
        })
        .await?;

    Ok(Json(response))
}
