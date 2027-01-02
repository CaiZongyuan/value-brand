//! Typed Analytics Artifacts Store (`ChartReportSpec`, `datasetRefs`, SQL, params, digest)
//! with live stale detection against underlying business mutations (ADR 0030).
use axum::{
    Json,
    extract::{Path, RawQuery, State},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::task::spawn_blocking;
use uuid::Uuid;

use super::dataset::authorize_analytics_actor;
use crate::{
    Snapshot,
    business::{
        BusinessError, BusinessResult, RequestPrincipal, VerifiedActor, now_ms,
        verify_live_principal,
    },
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyticsArtifactRecord {
    pub artifact_id: String,
    pub revision: i64,
    pub actor_id: String,
    pub scope_kind: String,
    pub scope_id: String,
    pub title: String,
    pub spec: Value,
    pub dataset_refs: Value,
    pub sql: String,
    pub params: Value,
    pub result_digest: String,
    pub as_of_ms: i64,
    pub latest_mutation_ms: i64,
    pub stale: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAnalyticsArtifactRequest {
    #[serde(default)]
    pub artifact_id: Option<String>,
    #[serde(default)]
    pub scope_kind: Option<String>,
    #[serde(default)]
    pub scope_id: Option<String>,
    pub title: String,
    pub spec: Value,
    #[serde(default)]
    pub dataset_refs: Option<Value>,
    #[serde(default)]
    pub sql: Option<String>,
    #[serde(default)]
    pub params: Option<Value>,
    #[serde(default)]
    pub result_digest: Option<String>,
    #[serde(default)]
    pub as_of_ms: Option<i64>,
}

/// Computes the latest mutation timestamp across all authoritative business tables & dynamic records.
pub(crate) fn latest_business_mutation_ms(conn: &Connection) -> BusinessResult<i64> {
    let ts: i64 = conn.query_row(
        "SELECT coalesce(max(ts), 0) FROM (
            SELECT coalesce(max(updated_at), 0) AS ts FROM business_members
            UNION ALL SELECT coalesce(max(updated_at), 0) FROM business_employees
            UNION ALL SELECT coalesce(max(updated_at), 0) FROM business_services
            UNION ALL SELECT coalesce(max(updated_at), 0) FROM business_appointments
            UNION ALL SELECT coalesce(max(updated_at), 0) FROM business_tasks
            UNION ALL SELECT coalesce(max(updated_at), 0) FROM business_teams
            UNION ALL SELECT coalesce(max(updated_at), 0) FROM app_records
            UNION ALL SELECT coalesce(max(created_at), 0) FROM business_audit_log
         )",
        [],
        |r| r.get(0),
    )?;
    Ok(ts)
}

fn can_read_artifact(
    conn: &Connection,
    actor: &VerifiedActor,
    artifact_actor_id: &str,
    scope_kind: &str,
    scope_id: &str,
) -> BusinessResult<bool> {
    if actor.is_admin_or_manager() || artifact_actor_id == actor.user_id {
        return Ok(true);
    }
    match scope_kind {
        "enterprise" => Ok(authorize_analytics_actor(conn, actor).is_ok()),
        "space" => {
            if authorize_analytics_actor(conn, actor).is_ok() {
                return Ok(true);
            }
            if scope_id.is_empty() {
                return Ok(false);
            }
            Ok(conn
                .prepare_cached(
                    "SELECT 1 FROM data_space_members
                     WHERE space_id=?1 AND user_id=?2 AND revoked_at IS NULL LIMIT 1",
                )?
                .exists(params![scope_id, actor.user_id])?)
        }
        _ => Ok(false),
    }
}

fn map_artifact_row(
    r: &rusqlite::Row<'_>,
    latest_mut_ms: i64,
) -> rusqlite::Result<AnalyticsArtifactRecord> {
    let as_of_ms: i64 = r.get(11)?;
    let spec_raw: String = r.get(6)?;
    let refs_raw: String = r.get(7)?;
    let params_raw: String = r.get(9)?;
    Ok(AnalyticsArtifactRecord {
        artifact_id: r.get(0)?,
        revision: r.get(1)?,
        actor_id: r.get(2)?,
        scope_kind: r.get(3)?,
        scope_id: r.get(4)?,
        title: r.get(5)?,
        spec: serde_json::from_str(&spec_raw).unwrap_or_else(|_| json!({})),
        dataset_refs: serde_json::from_str(&refs_raw).unwrap_or_else(|_| json!([])),
        sql: r.get(8)?,
        params: serde_json::from_str(&params_raw).unwrap_or_else(|_| json!({})),
        result_digest: r.get(10)?,
        as_of_ms,
        latest_mutation_ms: latest_mut_ms,
        stale: latest_mut_ms > as_of_ms,
        created_at: r.get(12)?,
        updated_at: r.get(13)?,
    })
}

pub(crate) async fn list_artifacts(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    RawQuery(raw_query): RawQuery,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let _access = authorize_analytics_actor(&conn, &actor)?;

        let q: Vec<(String, String)> = raw_query
            .as_deref()
            .map(|s| {
                form_urlencoded::parse(s.as_bytes())
                    .map(|(k, v)| (k.into_owned(), v.into_owned()))
                    .collect()
            })
            .unwrap_or_default();
        let scope_kind = q
            .iter()
            .find(|(k, _)| k == "scopeKind")
            .map(|(_, v)| v.as_str())
            .filter(|v| !v.is_empty());
        let limit: i64 = q
            .iter()
            .find(|(k, _)| k == "limit")
            .and_then(|(_, v)| v.parse::<i64>().ok())
            .unwrap_or(50)
            .clamp(1, 200);

        let latest_mut = latest_business_mutation_ms(&conn)?;
        let mut stmt = conn.prepare_cached(
            "SELECT artifact_id, revision, actor_id, scope_kind, scope_id, title,
                    spec_json, dataset_refs_json, sql_text, params_json,
                    result_digest, as_of_ms, created_at, updated_at
             FROM analytics_artifacts
             ORDER BY updated_at DESC, artifact_id ASC",
        )?;
        let rows: Vec<AnalyticsArtifactRecord> = stmt
            .query_map([], |r| map_artifact_row(r, latest_mut))?
            .collect::<rusqlite::Result<_>>()?;

        let mut visible = Vec::new();
        for item in rows {
            if let Some(sk) = scope_kind
                && item.scope_kind != sk
            {
                continue;
            }
            if can_read_artifact(
                &conn,
                &actor,
                &item.actor_id,
                &item.scope_kind,
                &item.scope_id,
            )? {
                visible.push(item);
                if visible.len() as i64 >= limit {
                    break;
                }
            }
        }

        Ok(Json(json!({
            "latestMutationMs": latest_mut,
            "artifacts": visible,
        })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn create_artifact(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Json(req): Json<SaveAnalyticsArtifactRequest>,
) -> BusinessResult<Json<AnalyticsArtifactRecord>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let _access = authorize_analytics_actor(&tx, &actor)?;

        let title = req.title.trim();
        if title.is_empty() || title.len() > 200 {
            return Err(BusinessError::bad_request(
                "invalid_artifact_title",
                "报表标题需在 1 到 200 个字符之间",
            ));
        }
        if !req.spec.is_object() {
            return Err(BusinessError::bad_request(
                "invalid_artifact_spec",
                "spec 必须是 ChartReportSpec JSON 对象",
            ));
        }
        let scope_kind = req.scope_kind.as_deref().unwrap_or("private").trim();
        if !matches!(scope_kind, "private" | "space" | "enterprise") {
            return Err(BusinessError::bad_request(
                "invalid_scope_kind",
                "scopeKind 仅支持 private、space 或 enterprise",
            ));
        }
        let scope_id = req.scope_id.unwrap_or_default().trim().to_owned();
        let dataset_refs = req.dataset_refs.unwrap_or_else(|| json!([]));
        if !dataset_refs.is_array() {
            return Err(BusinessError::bad_request(
                "invalid_dataset_refs",
                "datasetRefs 必须是数组",
            ));
        }
        let params_val = req.params.unwrap_or_else(|| json!({}));
        let sql_text = req.sql.unwrap_or_default();
        let result_digest = req.result_digest.unwrap_or_default().trim().to_owned();

        let now = now_ms()?;
        let latest_mut = latest_business_mutation_ms(&tx)?;
        let as_of_ms = req.as_of_ms.unwrap_or(now);

        let spec_json = serde_json::to_string(&req.spec).map_err(|_| BusinessError::internal())?;
        let refs_json =
            serde_json::to_string(&dataset_refs).map_err(|_| BusinessError::internal())?;
        let params_json =
            serde_json::to_string(&params_val).map_err(|_| BusinessError::internal())?;

        // Support creating a new artifact or revising an existing one owned by caller/admin.
        let (artifact_id, revision, created_at) = if let Some(existing_id) = req
            .artifact_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let existing: Option<(i64, String, i64)> = tx
                .prepare_cached(
                    "SELECT revision, actor_id, created_at FROM analytics_artifacts WHERE artifact_id=?1",
                )?
                .query_row([existing_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .optional()?;
            if let Some((prev_rev, owner_id, prev_created)) = existing {
                if owner_id != actor.user_id && !actor.is_admin_or_manager() {
                    return Err(BusinessError::forbidden(
                        "forbidden_artifact_write",
                        "无权更新其他用户的分析报表",
                    ));
                }
                let next_rev = prev_rev + 1;
                tx.execute(
                    "UPDATE analytics_artifacts
                     SET revision=?1, scope_kind=?2, scope_id=?3, title=?4,
                         spec_json=?5, dataset_refs_json=?6, sql_text=?7, params_json=?8,
                         result_digest=?9, as_of_ms=?10, updated_at=?11
                     WHERE artifact_id=?12",
                    params![
                        next_rev,
                        scope_kind,
                        scope_id,
                        title,
                        spec_json,
                        refs_json,
                        sql_text,
                        params_json,
                        result_digest,
                        as_of_ms,
                        now,
                        existing_id,
                    ],
                )?;
                (existing_id.to_owned(), next_rev, prev_created)
            } else {
                tx.execute(
                    "INSERT INTO analytics_artifacts(
                        artifact_id, revision, actor_id, scope_kind, scope_id, title,
                        spec_json, dataset_refs_json, sql_text, params_json,
                        result_digest, as_of_ms, created_at, updated_at
                     ) VALUES (?1, 1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
                    params![
                        existing_id,
                        actor.user_id,
                        scope_kind,
                        scope_id,
                        title,
                        spec_json,
                        refs_json,
                        sql_text,
                        params_json,
                        result_digest,
                        as_of_ms,
                        now,
                    ],
                )?;
                (existing_id.to_owned(), 1, now)
            }
        } else {
            let new_id = format!("art_{}", Uuid::new_v4().simple());
            tx.execute(
                "INSERT INTO analytics_artifacts(
                    artifact_id, revision, actor_id, scope_kind, scope_id, title,
                    spec_json, dataset_refs_json, sql_text, params_json,
                    result_digest, as_of_ms, created_at, updated_at
                 ) VALUES (?1, 1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
                params![
                    new_id,
                    actor.user_id,
                    scope_kind,
                    scope_id,
                    title,
                    spec_json,
                    refs_json,
                    sql_text,
                    params_json,
                    result_digest,
                    as_of_ms,
                    now,
                ],
            )?;
            (new_id, 1, now)
        };

        tx.commit()?;

        Ok(Json(AnalyticsArtifactRecord {
            artifact_id,
            revision,
            actor_id: actor.user_id,
            scope_kind: scope_kind.to_owned(),
            scope_id,
            title: title.to_owned(),
            spec: req.spec,
            dataset_refs,
            sql: sql_text,
            params: params_val,
            result_digest,
            as_of_ms,
            latest_mutation_ms: latest_mut,
            stale: latest_mut > as_of_ms,
            created_at,
            updated_at: now,
        }))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn get_artifact(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(artifact_id): Path<String>,
) -> BusinessResult<Json<AnalyticsArtifactRecord>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let latest_mut = latest_business_mutation_ms(&conn)?;

        let record: Option<AnalyticsArtifactRecord> = conn
            .prepare_cached(
                "SELECT artifact_id, revision, actor_id, scope_kind, scope_id, title,
                        spec_json, dataset_refs_json, sql_text, params_json,
                        result_digest, as_of_ms, created_at, updated_at
                 FROM analytics_artifacts
                 WHERE artifact_id=?1",
            )?
            .query_row([&artifact_id], |r| map_artifact_row(r, latest_mut))
            .optional()?;
        let Some(record) = record else {
            return Err(BusinessError::not_found(
                "artifact_not_found",
                "未找到指定的分析报表",
            ));
        };

        if !can_read_artifact(
            &conn,
            &actor,
            &record.actor_id,
            &record.scope_kind,
            &record.scope_id,
        )? {
            return Err(BusinessError::forbidden(
                "forbidden_artifact_read",
                "当前账号无权读取该分析报表",
            ));
        }

        Ok(Json(record))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn delete_artifact(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(artifact_id): Path<String>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;

        let owner: Option<String> = tx
            .prepare_cached("SELECT actor_id FROM analytics_artifacts WHERE artifact_id=?1")?
            .query_row([&artifact_id], |r| r.get(0))
            .optional()?;
        let Some(owner) = owner else {
            return Err(BusinessError::not_found(
                "artifact_not_found",
                "未找到指定的分析报表",
            ));
        };
        if owner != actor.user_id && !actor.is_admin_or_manager() {
            return Err(BusinessError::forbidden(
                "forbidden_artifact_delete",
                "无权删除其他用户的分析报表",
            ));
        }

        tx.execute(
            "DELETE FROM analytics_artifacts WHERE artifact_id=?1",
            [&artifact_id],
        )?;
        tx.commit()?;
        Ok(Json(json!({ "ok": true, "artifactId": artifact_id })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}
