//! Snapshot and bounded `UNION ALL` sparse-cursor incremental sync on the Read-Only Pool.
use axum::{
    Json, Router,
    extract::{Path, RawQuery},
    http::StatusCode,
    routing::get,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{Caller, DataSpaceError, is_safe_id, is_safe_name};
use crate::Snapshot;

const DEFAULT_CHANGE_LIMIT: i64 = 100;
const MAX_CHANGE_LIMIT: i64 = 500;
const DEFAULT_SNAPSHOT_LIMIT: i64 = 500;
const MAX_SNAPSHOT_LIMIT: i64 = 1000;
const MAX_SNAPSHOT_FIELDS: usize = 32;

/// Verified bounded CTE `UNION ALL` query for subject-scoped members over
/// `idx_app_changes_subject_seq(space_id, subject_id, seq)`.
pub(crate) const BOUNDED_SUBJECT_CHANGES_SQL: &str = r#"
WITH global_changes AS (
    SELECT seq, collection, record_id, subject_id, op, revision, actor_id, body_json, created_at
    FROM app_changes
    WHERE space_id = ?1 AND subject_id IS NULL AND seq > ?2
    ORDER BY seq ASC
    LIMIT ?3
),
subject_changes AS (
    SELECT seq, collection, record_id, subject_id, op, revision, actor_id, body_json, created_at
    FROM app_changes
    WHERE space_id = ?1 AND subject_id = ?4 AND seq > ?2
    ORDER BY seq ASC
    LIMIT ?3
)
SELECT seq, collection, record_id, subject_id, op, revision, actor_id, body_json, created_at
FROM (
    SELECT * FROM global_changes
    UNION ALL
    SELECT * FROM subject_changes
)
ORDER BY seq ASC
LIMIT ?3
"#;

pub(super) fn routes() -> Router<Snapshot> {
    Router::new()
        .route("/api/spaces/{spaceId}/snapshot", get(snapshot))
        .route("/api/spaces/{spaceId}/changes", get(changes))
}

#[derive(Debug, Serialize, Deserialize)]
struct SnapshotCursor {
    c: String,
    r: String,
}

struct SnapshotQuery {
    collection: Option<String>,
    cursor: Option<SnapshotCursor>,
    limit: i64,
    fields: Option<Vec<String>>,
}

fn encode_snapshot_cursor(collection: &str, record_id: &str) -> Result<String, DataSpaceError> {
    let raw = serde_json::to_vec(&SnapshotCursor {
        c: collection.to_owned(),
        r: record_id.to_owned(),
    })
    .map_err(|_| DataSpaceError::internal())?;
    Ok(URL_SAFE_NO_PAD.encode(raw))
}

fn decode_snapshot_cursor(token: &str) -> Result<SnapshotCursor, DataSpaceError> {
    if token.is_empty() || token.len() > 1024 {
        return Err(DataSpaceError::bad_request(
            "invalid_query",
            "snapshot cursor 无效",
        ));
    }
    let bytes = URL_SAFE_NO_PAD.decode(token).map_err(|_| {
        DataSpaceError::bad_request("invalid_query", "snapshot cursor 编码无效")
    })?;
    let parsed: SnapshotCursor = serde_json::from_slice(&bytes).map_err(|_| {
        DataSpaceError::bad_request("invalid_query", "snapshot cursor 格式无效")
    })?;
    if !is_safe_name(&parsed.c, 128) || !is_safe_name(&parsed.r, 256) {
        return Err(DataSpaceError::bad_request(
            "invalid_query",
            "snapshot cursor 字段无效",
        ));
    }
    Ok(parsed)
}

fn parse_snapshot_query(raw: &str) -> Result<SnapshotQuery, DataSpaceError> {
    let mut collection: Option<String> = None;
    let mut cursor: Option<SnapshotCursor> = None;
    let mut limit: Option<i64> = None;
    let mut fields: Option<Vec<String>> = None;

    for (key, value) in form_urlencoded::parse(raw.as_bytes()) {
        match key.as_ref() {
            "collection" => {
                if collection.is_some() || !is_safe_name(&value, 128) {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "collection 参数无效",
                    ));
                }
                collection = Some(value.into_owned());
            }
            "cursor" => {
                if cursor.is_some() {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "重复的 cursor 参数",
                    ));
                }
                cursor = Some(decode_snapshot_cursor(&value)?);
            }
            "limit" => {
                if limit.is_some() {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "重复的 limit 参数",
                    ));
                }
                let parsed: i64 = value.parse().map_err(|_| {
                    DataSpaceError::bad_request("invalid_query", "limit 必须为正整数")
                })?;
                if !(1..=MAX_SNAPSHOT_LIMIT).contains(&parsed) {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "limit 必须在 1 到 1000 之间",
                    ));
                }
                limit = Some(parsed);
            }
            "fields" => {
                if fields.is_some() {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "重复的 fields 参数",
                    ));
                }
                let parsed: Vec<String> = value
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .collect();
                if parsed.is_empty()
                    || parsed.len() > MAX_SNAPSHOT_FIELDS
                    || parsed.iter().any(|f| !is_safe_name(f, 128))
                {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "fields 参数无效或超出 32 个字段限制",
                    ));
                }
                fields = Some(parsed);
            }
            "grantId" => {
                if !is_safe_name(&value, 128) {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "grantId 参数无效",
                    ));
                }
            }
            _ => {}
        }
    }

    Ok(SnapshotQuery {
        collection,
        cursor,
        limit: limit.unwrap_or(DEFAULT_SNAPSHOT_LIMIT),
        fields,
    })
}

fn project_body(body: Value, fields: Option<&[String]>) -> Value {
    let Some(fields) = fields else {
        return body;
    };
    let Value::Object(mut obj) = body else {
        return body;
    };
    let mut projected = Map::with_capacity(fields.len());
    for key in fields {
        if let Some(val) = obj.remove(key) {
            projected.insert(key.clone(), val);
        }
    }
    Value::Object(projected)
}

async fn snapshot(
    caller: Caller,
    Path(space_id): Path<String>,
    RawQuery(raw_query): RawQuery,
) -> Result<Json<Value>, DataSpaceError> {
    if !is_safe_id(&space_id) {
        return Err(DataSpaceError::not_found(
            "space_not_found",
            "数据空间不存在或无权访问",
        ));
    }
    let query = parse_snapshot_query(raw_query.as_deref().unwrap_or_default())?;

    let response = caller
        .read(move |tx, actor| {
            let member: Option<(String, String, Option<String>, i64)> = tx
                .prepare_cached(
                    "SELECT m.grant_id, m.role, m.subject_id, s.head_seq
                     FROM data_space_members m
                     JOIN data_spaces s ON s.space_id = m.space_id
                     WHERE m.space_id = ?1 AND m.user_id = ?2
                       AND m.revoked_at IS NULL AND s.deleted_at IS NULL",
                )?
                .query_row(params![space_id, actor.user_id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .optional()?;

            let (grant_id, role, subject_id, head_seq) = member.ok_or_else(|| {
                DataSpaceError::not_found("space_not_found", "数据空间不存在或无权访问")
            })?;

            let fetch_limit = query.limit + 1;
            let cursor_col = query.cursor.as_ref().map(|c| c.c.as_str());
            let cursor_rec = query.cursor.as_ref().map(|c| c.r.as_str());
            let col_filter = query.collection.as_deref();
            let fields_ref = query.fields.as_deref();

            let mut records = Vec::new();
            let mut last_key: Option<(String, String)> = None;
            let mut has_more = false;

            let sql = match &subject_id {
                None => {
                    "SELECT collection, record_id, subject_id, unique_key,
                            revision, body_json, updated_by, updated_at
                     FROM app_records
                     WHERE space_id = ?1 AND deleted_at IS NULL
                       AND (?2 IS NULL OR collection = ?2)
                       AND (?3 IS NULL OR (collection, record_id) > (?3, ?4))
                     ORDER BY collection ASC, record_id ASC
                     LIMIT ?5"
                }
                Some(_) => {
                    "SELECT collection, record_id, subject_id, unique_key,
                            revision, body_json, updated_by, updated_at
                     FROM app_records
                     WHERE space_id = ?1 AND deleted_at IS NULL
                       AND (?2 IS NULL OR collection = ?2)
                       AND (?3 IS NULL OR (collection, record_id) > (?3, ?4))
                       AND (subject_id IS NULL OR subject_id = ?6)
                     ORDER BY collection ASC, record_id ASC
                     LIMIT ?5"
                }
            };

            let mut stmt = tx.prepare_cached(sql)?;
            let mut rows = match &subject_id {
                None => stmt.query(params![
                    &space_id,
                    col_filter,
                    cursor_col,
                    cursor_rec,
                    fetch_limit
                ])?,
                Some(subj) => stmt.query(params![
                    &space_id,
                    col_filter,
                    cursor_col,
                    cursor_rec,
                    fetch_limit,
                    subj
                ])?,
            };

            while let Some(row) = rows.next()? {
                if records.len() as i64 >= query.limit {
                    has_more = true;
                    break;
                }
                let collection: String = row.get(0)?;
                let record_id: String = row.get(1)?;
                let body_raw: String = row.get(5)?;
                let body: Value = serde_json::from_str(&body_raw)
                    .map_err(|_| DataSpaceError::internal())?;
                let body = project_body(body, fields_ref);
                last_key = Some((collection.clone(), record_id.clone()));
                records.push(json!({
                    "collection": collection,
                    "recordId": record_id,
                    "subjectId": row.get::<_, Option<String>>(2)?,
                    "uniqueKey": row.get::<_, Option<String>>(3)?,
                    "revision": row.get::<_, i64>(4)?,
                    "body": body,
                    "updatedBy": row.get::<_, String>(6)?,
                    "updatedAt": row.get::<_, i64>(7)?,
                }));
            }

            let next_cursor = if has_more {
                match last_key {
                    Some((c, r)) => Some(encode_snapshot_cursor(&c, &r)?),
                    None => None,
                }
            } else {
                None
            };

            Ok(json!({
                "spaceId": space_id,
                "grantId": grant_id,
                "snapshotSeq": head_seq,
                "role": role,
                "subjectId": subject_id,
                "records": records,
                "hasMore": has_more,
                "nextCursor": next_cursor
            }))
        })
        .await?;

    Ok(Json(response))
}

struct ChangesQuery {
    after: i64,
    grant_id: String,
    limit: i64,
}

fn parse_changes_query(raw: &str) -> Result<ChangesQuery, DataSpaceError> {
    let mut after: Option<i64> = None;
    let mut grant_id: Option<String> = None;
    let mut limit: Option<i64> = None;

    for (key, value) in form_urlencoded::parse(raw.as_bytes()) {
        match key.as_ref() {
            "after" => {
                if after.is_some() {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "重复的 after 参数",
                    ));
                }
                let parsed: i64 = value.parse().map_err(|_| {
                    DataSpaceError::bad_request("invalid_query", "after 必须为非负整数")
                })?;
                if parsed < 0 {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "after 必须为非负整数",
                    ));
                }
                after = Some(parsed);
            }
            "grantId" => {
                if grant_id.is_some() || !is_safe_name(&value, 128) {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "grantId 参数无效",
                    ));
                }
                grant_id = Some(value.into_owned());
            }
            "limit" => {
                if limit.is_some() {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "重复的 limit 参数",
                    ));
                }
                let parsed: i64 = value.parse().map_err(|_| {
                    DataSpaceError::bad_request("invalid_query", "limit 必须为正整数")
                })?;
                if !(1..=MAX_CHANGE_LIMIT).contains(&parsed) {
                    return Err(DataSpaceError::bad_request(
                        "invalid_query",
                        "limit 必须在 1 到 500 之间",
                    ));
                }
                limit = Some(parsed);
            }
            _ => {}
        }
    }

    let grant_id = grant_id.ok_or_else(|| {
        DataSpaceError::bad_request("missing_grant_id", "查询增量变更必须提供 grantId")
    })?;

    Ok(ChangesQuery {
        after: after.unwrap_or(0),
        grant_id,
        limit: limit.unwrap_or(DEFAULT_CHANGE_LIMIT),
    })
}

async fn changes(
    caller: Caller,
    Path(space_id): Path<String>,
    RawQuery(raw_query): RawQuery,
) -> Result<Json<Value>, DataSpaceError> {
    if !is_safe_id(&space_id) {
        return Err(DataSpaceError::not_found(
            "space_not_found",
            "数据空间不存在或无权访问",
        ));
    }
    let query = parse_changes_query(raw_query.as_deref().unwrap_or_default())?;

    let response = caller
        .read(move |tx, actor| {
            let member: Option<(String, Option<String>, i64, i64, i64)> = tx
                .prepare_cached(
                    "SELECT m.grant_id, m.subject_id, m.joined_seq,
                            s.head_seq, s.min_retained_seq
                     FROM data_space_members m
                     JOIN data_spaces s ON s.space_id = m.space_id
                     WHERE m.space_id = ?1 AND m.user_id = ?2
                       AND m.revoked_at IS NULL AND s.deleted_at IS NULL",
                )?
                .query_row(params![space_id, actor.user_id], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                })
                .optional()?;

            let (member_grant_id, subject_id, joined_seq, head_seq, min_retained_seq) = member
                .ok_or_else(|| {
                    DataSpaceError::not_found("space_not_found", "数据空间不存在或已失去访问权限")
                })?;

            if query.grant_id != member_grant_id {
                return Err(DataSpaceError::conflict(
                    "grant_mismatch_or_revoked",
                    "成员授权已变更或已撤销，请重新拉取快照",
                ));
            }

            let required_seq = min_retained_seq.max(joined_seq);
            if query.after < required_seq {
                let mut extra = Map::new();
                extra.insert("requiredSeq".into(), json!(required_seq));
                extra.insert("joinedSeq".into(), json!(joined_seq));
                extra.insert("minRetainedSeq".into(), json!(min_retained_seq));
                return Err(DataSpaceError::with_extra(
                    StatusCode::CONFLICT,
                    "snapshot_required",
                    "游标已过期或早于成员加入位置，请重新拉取快照",
                    extra,
                ));
            }

            let fetch_limit = query.limit + 1;
            let mut items: Vec<(i64, Value)> = Vec::new();

            let map_change_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<(i64, Value)> {
                let seq: i64 = row.get(0)?;
                let body_raw: Option<String> = row.get(7)?;
                let body: Value = match body_raw {
                    Some(text) => serde_json::from_str(&text).unwrap_or(Value::Null),
                    None => Value::Null,
                };
                Ok((
                    seq,
                    json!({
                        "seq": seq,
                        "collection": row.get::<_, String>(1)?,
                        "recordId": row.get::<_, String>(2)?,
                        "subjectId": row.get::<_, Option<String>>(3)?,
                        "op": row.get::<_, String>(4)?,
                        "revision": row.get::<_, i64>(5)?,
                        "actorId": row.get::<_, String>(6)?,
                        "body": body,
                        "createdAt": row.get::<_, i64>(8)?,
                    }),
                ))
            };

            match &subject_id {
                None => {
                    let mut stmt = tx.prepare_cached(
                        "SELECT seq, collection, record_id, subject_id, op,
                                revision, actor_id, body_json, created_at
                         FROM app_changes
                         WHERE space_id = ?1 AND seq > ?2
                         ORDER BY seq ASC
                         LIMIT ?3",
                    )?;
                    let mut rows = stmt.query(params![space_id, query.after, fetch_limit])?;
                    while let Some(row) = rows.next()? {
                        items.push(map_change_row(row)?);
                    }
                }
                Some(subj) => {
                    let mut stmt = tx.prepare_cached(BOUNDED_SUBJECT_CHANGES_SQL)?;
                    let mut rows = stmt.query(params![space_id, query.after, fetch_limit, subj])?;
                    while let Some(row) = rows.next()? {
                        items.push(map_change_row(row)?);
                    }
                }
            }

            let more = items.len() > query.limit as usize;
            if more {
                items.truncate(query.limit as usize);
            }

            // When `!more`, advance cursor to max(after, head_seq) to prevent sparse-cursor compaction storms!
            let cursor = if more {
                items.last().map_or(query.after, |(seq, _)| *seq)
            } else {
                query.after.max(head_seq)
            };

            let changes: Vec<Value> = items.into_iter().map(|(_, v)| v).collect();

            Ok(json!({
                "spaceId": space_id,
                "grantId": member_grant_id,
                "cursor": cursor,
                "headSeq": head_seq,
                "more": more,
                "changes": changes
            }))
        })
        .await?;

    Ok(Json(response))
}
