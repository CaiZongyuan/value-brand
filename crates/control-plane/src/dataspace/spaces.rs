//! DataSpaces, invites, subject-scoped membership, grant rotation, and revocation.
use std::collections::BTreeMap;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path},
    routing::{get, post},
};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{
    Caller, DataSpaceError, SpaceHint, deserialize_double_option, is_safe_id, is_safe_name,
    notify_auth_change, now_ms,
};
use crate::Snapshot;

const DEFAULT_INVITE_EXPIRES_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const MAX_INVITE_EXPIRES_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MAX_INVITE_USES: i64 = 1000;

pub(super) fn routes() -> Router<Snapshot> {
    Router::new()
        .route(
            "/api/spaces",
            get(list_spaces)
                .post(create_space)
                .layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/api/spaces/{spaceId}/invites",
            post(create_invite).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/api/spaces/invites/{inviteId}/accept",
            post(accept_invite).layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/api/spaces/{spaceId}/members/{userId}/revoke",
            post(revoke_member).layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/api/spaces/{spaceId}/members/{userId}/role",
            post(update_member_role).layer(DefaultBodyLimit::max(4096)),
        )
}

/// Supports both flat field list `["notes", "tags"]` (or `["col.field"]`) and
/// per-collection map `{ "tasks": ["notes", "tags"] }`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum MergeableFields {
    List(Vec<String>),
    ByCollection(BTreeMap<String, Vec<String>>),
}

impl MergeableFields {
    fn validate(&self) -> Result<(), DataSpaceError> {
        match self {
            Self::List(fields) => {
                if fields.len() > 256 || fields.iter().any(|f| !is_safe_name(f, 128)) {
                    return Err(DataSpaceError::bad_request(
                        "invalid_mergeable_fields",
                        "mergeableFields 包含无效字段名",
                    ));
                }
            }
            Self::ByCollection(map) => {
                if map.len() > 64 {
                    return Err(DataSpaceError::bad_request(
                        "invalid_mergeable_fields",
                        "mergeableFields 集合数量超限",
                    ));
                }
                for (collection, fields) in map {
                    if !is_safe_name(collection, 128)
                        || fields.len() > 128
                        || fields.iter().any(|f| !is_safe_name(f, 128))
                    {
                        return Err(DataSpaceError::bad_request(
                            "invalid_mergeable_fields",
                            "mergeableFields 包含无效集合或字段名",
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    pub(crate) fn allows(&self, collection: &str, field: &str) -> bool {
        match self {
            Self::List(fields) => {
                let qualified = format!("{collection}.{field}");
                fields.iter().any(|f| f == field || f == &qualified)
            }
            Self::ByCollection(map) => {
                map.get(collection)
                    .is_some_and(|list| list.iter().any(|f| f == field))
                    || map
                        .get("*")
                        .is_some_and(|list| list.iter().any(|f| f == field))
            }
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateSpaceRequest {
    space_id: Option<String>,
    app_id: String,
    mode: String,
    title: String,
    schema_version: Option<i64>,
    mergeable_fields: Option<MergeableFields>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateInviteRequest {
    role: String,
    subject_id: Option<String>,
    max_uses: Option<i64>,
    expires_in_ms: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateRoleRequest {
    role: String,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    subject_id: Option<Option<String>>,
}

async fn create_space(caller: Caller, body: Bytes) -> Result<Json<Value>, DataSpaceError> {
    let raw: Value = serde_json::from_slice(&body)
        .map_err(|_| DataSpaceError::bad_request("invalid_json", "创建空间请求格式有误"))?;
    if !raw.is_object() {
        return Err(DataSpaceError::bad_request(
            "invalid_json",
            "创建空间请求必须是 JSON 对象",
        ));
    }
    let req: CreateSpaceRequest = serde_json::from_value(raw)
        .map_err(|_| DataSpaceError::bad_request("invalid_space", "空间参数无效"))?;

    if !is_safe_id(&req.app_id) {
        return Err(DataSpaceError::bad_request(
            "invalid_space",
            "appId 格式无效",
        ));
    }
    if !matches!(req.mode.as_str(), "personal" | "shared") {
        return Err(DataSpaceError::bad_request(
            "invalid_space",
            "mode 必须为 personal 或 shared",
        ));
    }
    let title = req.title.trim().to_owned();
    if title.is_empty() || title.encode_utf16().count() > 160 || title.contains('\0') {
        return Err(DataSpaceError::bad_request("invalid_space", "空间标题无效"));
    }
    let space_id = match req.space_id {
        Some(id) => {
            if !is_safe_id(&id) {
                return Err(DataSpaceError::bad_request(
                    "invalid_space",
                    "spaceId 格式无效",
                ));
            }
            id
        }
        None => Uuid::new_v4().to_string(),
    };
    let schema_version = req.schema_version.unwrap_or(1);
    if schema_version < 1 {
        return Err(DataSpaceError::bad_request(
            "invalid_space",
            "schemaVersion 必须为正整数",
        ));
    }
    let mergeable = req
        .mergeable_fields
        .unwrap_or_else(|| MergeableFields::List(Vec::new()));
    mergeable.validate()?;
    let mergeable_json =
        serde_json::to_string(&mergeable).map_err(|_| DataSpaceError::internal())?;
    let mergeable_val = serde_json::to_value(&mergeable).map_err(|_| DataSpaceError::internal())?;

    let app_id = req.app_id;
    let mode = req.mode;

    let response = caller
        .write(move |tx, actor| {
            let now = now_ms()?;
            let exists: bool = tx
                .prepare_cached("SELECT 1 FROM data_spaces WHERE space_id = ?1")?
                .exists([&space_id])?;
            if exists {
                return Err(DataSpaceError::conflict(
                    "space_already_exists",
                    "数据空间编号已存在",
                ));
            }

            tx.prepare_cached(
                "INSERT INTO data_spaces(
                    space_id, app_id, owner_id, mode, title,
                    head_seq, min_retained_seq, schema_version, mergeable_fields_json,
                    created_at, updated_at, deleted_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 0, 0, ?6, ?7, ?8, ?8, NULL)",
            )?
            .execute(params![
                space_id,
                app_id,
                actor.user_id,
                mode,
                title,
                schema_version,
                mergeable_json,
                now
            ])?;

            tx.prepare_cached(
                "INSERT INTO data_space_members(
                    space_id, user_id, role, grant_id, subject_id,
                    joined_seq, invited_by, created_at, revoked_at
                 ) VALUES (?1, ?2, 'owner', ?1, NULL, 0, NULL, ?3, NULL)",
            )?
            .execute(params![space_id, actor.user_id, now])?;

            notify_auth_change(tx, &actor.user_id, "dataSpace", &space_id)?;

            Ok((
                json!({
                    "spaceId": space_id,
                    "appId": app_id,
                    "ownerId": actor.user_id,
                    "mode": mode,
                    "title": title,
                    "headSeq": 0,
                    "minRetainedSeq": 0,
                    "schemaVersion": schema_version,
                    "mergeableFields": mergeable_val,
                    "role": "owner",
                    "grantId": space_id,
                    "subjectId": Value::Null,
                    "joinedSeq": 0,
                    "createdAt": now,
                    "updatedAt": now
                }),
                Vec::new(),
            ))
        })
        .await?;

    Ok(Json(response))
}

async fn list_spaces(caller: Caller) -> Result<Json<Value>, DataSpaceError> {
    let response = caller
        .read(move |tx, actor| {
            let mut stmt = tx.prepare_cached(
                "SELECT s.space_id, s.app_id, s.owner_id, s.mode, s.title,
                        s.head_seq, s.min_retained_seq, s.schema_version,
                        s.mergeable_fields_json, s.created_at, s.updated_at,
                        m.role, m.grant_id, m.subject_id, m.joined_seq
                 FROM data_space_members m
                 JOIN data_spaces s ON s.space_id = m.space_id
                 WHERE m.user_id = ?1 AND m.revoked_at IS NULL AND s.deleted_at IS NULL
                 ORDER BY s.updated_at DESC, s.space_id ASC",
            )?;
            let mut spaces = Vec::new();
            let mut rows = stmt.query([&actor.user_id])?;
            while let Some(row) = rows.next()? {
                let mergeable_raw: String = row.get(8)?;
                let mergeable: Value =
                    serde_json::from_str(&mergeable_raw).unwrap_or_else(|_| json!([]));
                spaces.push(json!({
                    "spaceId": row.get::<_, String>(0)?,
                    "appId": row.get::<_, String>(1)?,
                    "ownerId": row.get::<_, String>(2)?,
                    "mode": row.get::<_, String>(3)?,
                    "title": row.get::<_, String>(4)?,
                    "headSeq": row.get::<_, i64>(5)?,
                    "minRetainedSeq": row.get::<_, i64>(6)?,
                    "schemaVersion": row.get::<_, i64>(7)?,
                    "mergeableFields": mergeable,
                    "createdAt": row.get::<_, i64>(9)?,
                    "updatedAt": row.get::<_, i64>(10)?,
                    "role": row.get::<_, String>(11)?,
                    "grantId": row.get::<_, String>(12)?,
                    "subjectId": row.get::<_, Option<String>>(13)?,
                    "joinedSeq": row.get::<_, i64>(14)?,
                }));
            }
            Ok(json!({ "spaces": spaces }))
        })
        .await?;

    Ok(Json(response))
}

async fn create_invite(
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
        .map_err(|_| DataSpaceError::bad_request("invalid_json", "邀请参数格式有误"))?;
    if !raw.is_object() {
        return Err(DataSpaceError::bad_request(
            "invalid_json",
            "邀请参数必须是 JSON 对象",
        ));
    }
    let req: CreateInviteRequest = serde_json::from_value(raw)
        .map_err(|_| DataSpaceError::bad_request("invalid_invite", "邀请参数无效"))?;

    if !matches!(req.role.as_str(), "editor" | "viewer") {
        return Err(DataSpaceError::bad_request(
            "invalid_invite",
            "邀请角色只能为 editor 或 viewer",
        ));
    }
    if let Some(ref sid) = req.subject_id
        && !is_safe_name(sid, 128)
    {
        return Err(DataSpaceError::bad_request(
            "invalid_invite",
            "subjectId 无效",
        ));
    }
    let max_uses = req.max_uses.unwrap_or(1);
    if !(1..=MAX_INVITE_USES).contains(&max_uses) {
        return Err(DataSpaceError::bad_request(
            "invalid_invite",
            "maxUses 必须在 1 到 1000 之间",
        ));
    }
    let expires_in_ms = req.expires_in_ms.unwrap_or(DEFAULT_INVITE_EXPIRES_MS);
    if !(1_000..=MAX_INVITE_EXPIRES_MS).contains(&expires_in_ms) {
        return Err(DataSpaceError::bad_request(
            "invalid_invite",
            "expiresInMs 超出允许范围",
        ));
    }

    let role = req.role;
    let subject_id = req.subject_id;

    let response = caller
        .write(move |tx, actor| {
            let now = now_ms()?;
            let found: Option<(String, String)> = tx
                .prepare_cached(
                    "SELECT s.mode, m.role
                     FROM data_spaces s
                     JOIN data_space_members m ON m.space_id = s.space_id
                     WHERE s.space_id = ?1 AND s.deleted_at IS NULL
                       AND m.user_id = ?2 AND m.revoked_at IS NULL",
                )?
                .query_row(params![space_id, actor.user_id], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .optional()?;

            let (mode, actor_role) = found.ok_or_else(|| {
                DataSpaceError::not_found("space_not_found", "数据空间不存在或无权访问")
            })?;
            if actor_role != "owner" {
                return Err(DataSpaceError::forbidden(
                    "forbidden_owner_only",
                    "只有空间所有者可以创建邀请",
                ));
            }
            if mode == "personal" {
                return Err(DataSpaceError::forbidden(
                    "personal_space_no_invites",
                    "个人同步空间不支持邀请他人",
                ));
            }

            let invite_id = Uuid::new_v4().to_string();
            let expires_at = now.saturating_add(expires_in_ms);
            tx.prepare_cached(
                "INSERT INTO data_space_invites(
                    invite_id, space_id, role, subject_id, created_by,
                    max_uses, uses, expires_at, revoked_at, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, NULL, ?8)",
            )?
            .execute(params![
                invite_id,
                space_id,
                role,
                subject_id,
                actor.user_id,
                max_uses,
                expires_at,
                now
            ])?;

            Ok((
                json!({
                    "inviteId": invite_id,
                    "spaceId": space_id,
                    "role": role,
                    "subjectId": subject_id,
                    "createdBy": actor.user_id,
                    "maxUses": max_uses,
                    "uses": 0,
                    "expiresAt": expires_at,
                    "createdAt": now
                }),
                Vec::new(),
            ))
        })
        .await?;

    Ok(Json(response))
}

async fn accept_invite(
    caller: Caller,
    Path(invite_id): Path<String>,
) -> Result<Json<Value>, DataSpaceError> {
    if !is_safe_id(&invite_id) {
        return Err(DataSpaceError::not_found("invite_not_found", "邀请不存在"));
    }

    let response = caller
        .write(move |tx, actor| {
            let now = now_ms()?;
            struct InviteRow {
                space_id: String,
                role: String,
                subject_id: Option<String>,
                created_by: String,
                max_uses: i64,
                uses: i64,
                expires_at: i64,
                revoked_at: Option<i64>,
                mode: String,
                head_seq: i64,
            }

            let found: Option<InviteRow> = tx
                .prepare_cached(
                    "SELECT i.space_id, i.role, i.subject_id, i.created_by,
                            i.max_uses, i.uses, i.expires_at, i.revoked_at,
                            s.mode, s.head_seq
                     FROM data_space_invites i
                     JOIN data_spaces s ON s.space_id = i.space_id
                     WHERE i.invite_id = ?1 AND s.deleted_at IS NULL",
                )?
                .query_row([&invite_id], |row| {
                    Ok(InviteRow {
                        space_id: row.get(0)?,
                        role: row.get(1)?,
                        subject_id: row.get(2)?,
                        created_by: row.get(3)?,
                        max_uses: row.get(4)?,
                        uses: row.get(5)?,
                        expires_at: row.get(6)?,
                        revoked_at: row.get(7)?,
                        mode: row.get(8)?,
                        head_seq: row.get(9)?,
                    })
                })
                .optional()?;

            let InviteRow {
                space_id,
                role,
                subject_id,
                created_by,
                max_uses,
                uses,
                expires_at,
                revoked_at,
                mode,
                head_seq,
            } = found.ok_or_else(|| DataSpaceError::not_found("invite_not_found", "邀请不存在"))?;

            if mode == "personal" {
                return Err(DataSpaceError::forbidden(
                    "personal_space_no_invites",
                    "个人空间不可加入",
                ));
            }
            if revoked_at.is_some() {
                return Err(DataSpaceError::conflict("invite_revoked", "邀请已撤销"));
            }
            if expires_at <= now {
                return Err(DataSpaceError::conflict("invite_expired", "邀请已过期"));
            }
            if uses >= max_uses {
                return Err(DataSpaceError::conflict(
                    "invite_exhausted",
                    "邀请使用次数已用尽",
                ));
            }

            // Do not allow an active owner to overwrite their own owner membership via invite.
            let existing_role: Option<(String, Option<i64>)> = tx
                .prepare_cached(
                    "SELECT role, revoked_at FROM data_space_members
                     WHERE space_id = ?1 AND user_id = ?2",
                )?
                .query_row(params![space_id, actor.user_id], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .optional()?;
            if let Some((ref cur_role, None)) = existing_role
                && cur_role == "owner"
            {
                return Err(DataSpaceError::conflict(
                    "already_owner",
                    "空间所有者无需接受邀请",
                ));
            }

            let grant_id = Uuid::new_v4().to_string();
            let joined_seq = head_seq;

            tx.prepare_cached(
                "INSERT INTO data_space_members(
                    space_id, user_id, role, grant_id, subject_id,
                    joined_seq, invited_by, created_at, revoked_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL)
                 ON CONFLICT(space_id, user_id) DO UPDATE SET
                    role = excluded.role,
                    grant_id = excluded.grant_id,
                    subject_id = excluded.subject_id,
                    joined_seq = excluded.joined_seq,
                    invited_by = excluded.invited_by,
                    created_at = excluded.created_at,
                    revoked_at = NULL",
            )?
            .execute(params![
                space_id,
                actor.user_id,
                role,
                grant_id,
                subject_id,
                joined_seq,
                created_by,
                now
            ])?;

            let updated = tx
                .prepare_cached(
                    "UPDATE data_space_invites SET uses = uses + 1
                     WHERE invite_id = ?1 AND uses < max_uses AND revoked_at IS NULL",
                )?
                .execute([&invite_id])?;
            if updated != 1 {
                return Err(DataSpaceError::conflict(
                    "invite_exhausted",
                    "邀请使用次数已用尽",
                ));
            }

            notify_auth_change(tx, &actor.user_id, "dataSpace", &space_id)?;

            Ok((
                json!({
                    "spaceId": space_id,
                    "userId": actor.user_id,
                    "role": role,
                    "grantId": grant_id,
                    "subjectId": subject_id,
                    "joinedSeq": joined_seq
                }),
                Vec::new(),
            ))
        })
        .await?;

    Ok(Json(response))
}

async fn revoke_member(
    caller: Caller,
    Path((space_id, target_user_id)): Path<(String, String)>,
) -> Result<Json<Value>, DataSpaceError> {
    if !is_safe_id(&space_id) || !is_safe_name(&target_user_id, 128) {
        return Err(DataSpaceError::not_found(
            "space_not_found",
            "数据空间或成员不存在",
        ));
    }

    let response = caller
        .write(move |tx, actor| {
            let now = now_ms()?;
            let actor_role: Option<String> = tx
                .prepare_cached(
                    "SELECT m.role
                     FROM data_spaces s
                     JOIN data_space_members m ON m.space_id = s.space_id
                     WHERE s.space_id = ?1 AND s.deleted_at IS NULL
                       AND m.user_id = ?2 AND m.revoked_at IS NULL",
                )?
                .query_row(params![space_id, actor.user_id], |row| row.get(0))
                .optional()?;

            let actor_role = actor_role.ok_or_else(|| {
                DataSpaceError::not_found("space_not_found", "数据空间不存在或无权访问")
            })?;
            if actor_role != "owner" {
                return Err(DataSpaceError::forbidden(
                    "forbidden_owner_only",
                    "只有空间所有者可以撤销成员",
                ));
            }
            if target_user_id == actor.user_id {
                return Err(DataSpaceError::bad_request(
                    "cannot_revoke_owner",
                    "不能撤销空间所有者",
                ));
            }

            let target: Option<(String, Option<String>)> = tx
                .prepare_cached(
                    "SELECT role, subject_id FROM data_space_members
                     WHERE space_id = ?1 AND user_id = ?2 AND revoked_at IS NULL",
                )?
                .query_row(params![space_id, target_user_id], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .optional()?;
            let (target_role, target_subject) = target.ok_or_else(|| {
                DataSpaceError::not_found("member_not_found", "成员不存在或已撤销")
            })?;
            if target_role == "owner" {
                return Err(DataSpaceError::bad_request(
                    "cannot_revoke_owner",
                    "不能撤销空间所有者",
                ));
            }

            tx.prepare_cached(
                "UPDATE data_space_members SET revoked_at = ?1
                 WHERE space_id = ?2 AND user_id = ?3 AND revoked_at IS NULL",
            )?
            .execute(params![now, space_id, target_user_id])?;

            let head_seq: i64 = tx
                .prepare_cached(
                    "UPDATE data_spaces SET head_seq = head_seq + 1, updated_at = ?1
                     WHERE space_id = ?2 RETURNING head_seq",
                )?
                .query_row(params![now, space_id], |row| row.get(0))?;

            // Lifecycle auth_changes event for the revoked user.
            notify_auth_change(tx, &target_user_id, "dataSpaceRevoked", &space_id)?;

            let hint = SpaceHint {
                space_id: space_id.clone(),
                head_seq,
                subject_id: target_subject,
                kind: "memberRevoked".into(),
            };

            Ok((
                json!({
                    "ok": true,
                    "spaceId": space_id,
                    "userId": target_user_id,
                    "headSeq": head_seq,
                    "revokedAt": now
                }),
                vec![hint],
            ))
        })
        .await?;

    Ok(Json(response))
}

async fn update_member_role(
    caller: Caller,
    Path((space_id, target_user_id)): Path<(String, String)>,
    body: Bytes,
) -> Result<Json<Value>, DataSpaceError> {
    if !is_safe_id(&space_id) || !is_safe_name(&target_user_id, 128) {
        return Err(DataSpaceError::not_found(
            "space_not_found",
            "数据空间或成员不存在",
        ));
    }
    let raw: Value = serde_json::from_slice(&body)
        .map_err(|_| DataSpaceError::bad_request("invalid_json", "角色变更参数格式有误"))?;
    if !raw.is_object() {
        return Err(DataSpaceError::bad_request(
            "invalid_json",
            "角色变更参数必须是 JSON 对象",
        ));
    }
    let req: UpdateRoleRequest = serde_json::from_value(raw)
        .map_err(|_| DataSpaceError::bad_request("invalid_role", "角色参数无效"))?;

    if !matches!(req.role.as_str(), "editor" | "viewer") {
        return Err(DataSpaceError::bad_request(
            "invalid_role",
            "角色只能设置为 editor 或 viewer",
        ));
    }
    if let Some(Some(ref sid)) = req.subject_id
        && !is_safe_name(sid, 128)
    {
        return Err(DataSpaceError::bad_request(
            "invalid_role",
            "subjectId 无效",
        ));
    }

    let new_role = req.role;
    let requested_subject = req.subject_id;

    let response = caller
        .write(move |tx, actor| {
            let now = now_ms()?;
            let actor_role: Option<String> = tx
                .prepare_cached(
                    "SELECT m.role
                     FROM data_spaces s
                     JOIN data_space_members m ON m.space_id = s.space_id
                     WHERE s.space_id = ?1 AND s.deleted_at IS NULL
                       AND m.user_id = ?2 AND m.revoked_at IS NULL",
                )?
                .query_row(params![space_id, actor.user_id], |row| row.get(0))
                .optional()?;

            let actor_role = actor_role.ok_or_else(|| {
                DataSpaceError::not_found("space_not_found", "数据空间不存在或无权访问")
            })?;
            if actor_role != "owner" {
                return Err(DataSpaceError::forbidden(
                    "forbidden_owner_only",
                    "只有空间所有者可以调整成员角色或主体范围",
                ));
            }
            if target_user_id == actor.user_id {
                return Err(DataSpaceError::bad_request(
                    "cannot_change_owner_role",
                    "不能修改空间所有者角色",
                ));
            }

            let target: Option<(String, Option<String>)> = tx
                .prepare_cached(
                    "SELECT role, subject_id FROM data_space_members
                     WHERE space_id = ?1 AND user_id = ?2 AND revoked_at IS NULL",
                )?
                .query_row(params![space_id, target_user_id], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .optional()?;
            let (current_role, current_subject) = target.ok_or_else(|| {
                DataSpaceError::not_found("member_not_found", "成员不存在或已撤销")
            })?;
            if current_role == "owner" {
                return Err(DataSpaceError::bad_request(
                    "cannot_change_owner_role",
                    "不能修改空间所有者角色",
                ));
            }

            let next_subject = match requested_subject {
                Some(explicit) => explicit,
                None => current_subject,
            };

            // Advance head_seq and bind joined_seq = new head_seq so even an up-to-date
            // client must resync via snapshot on scope expansion or role change.
            let head_seq: i64 = tx
                .prepare_cached(
                    "UPDATE data_spaces SET head_seq = head_seq + 1, updated_at = ?1
                     WHERE space_id = ?2 RETURNING head_seq",
                )?
                .query_row(params![now, space_id], |row| row.get(0))?;

            let new_grant_id = Uuid::new_v4().to_string();
            let joined_seq = head_seq;

            tx.prepare_cached(
                "UPDATE data_space_members
                 SET role = ?1, subject_id = ?2, grant_id = ?3, joined_seq = ?4
                 WHERE space_id = ?5 AND user_id = ?6 AND revoked_at IS NULL",
            )?
            .execute(params![
                new_role,
                next_subject,
                new_grant_id,
                joined_seq,
                space_id,
                target_user_id
            ])?;

            notify_auth_change(tx, &target_user_id, "dataSpaceRoleChanged", &space_id)?;

            let hint = SpaceHint {
                space_id: space_id.clone(),
                head_seq,
                subject_id: next_subject.clone(),
                kind: "roleChanged".into(),
            };

            Ok((
                json!({
                    "spaceId": space_id,
                    "userId": target_user_id,
                    "role": new_role,
                    "subjectId": next_subject,
                    "grantId": new_grant_id,
                    "joinedSeq": joined_seq,
                    "headSeq": head_seq
                }),
                vec![hint],
            ))
        })
        .await?;

    Ok(Json(response))
}
