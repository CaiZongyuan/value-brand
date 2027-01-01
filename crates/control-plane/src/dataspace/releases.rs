//! App releases, package metadata, quotas, revocation, and Apple 4.7 abuse reporting.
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
    Caller, DataSpaceError, is_safe_id, is_safe_name, is_valid_sha256_hex, now_ms, sha256_hex,
    validate_json_value,
};
use crate::Snapshot;

const MAX_RELEASE_HTML_BYTES: usize = 1024 * 1024; // 1 MiB
const MAX_RELEASE_SOURCE_BYTES: usize = 1024 * 1024; // 1 MiB
const MAX_APP_TOTAL_BYTES: i64 = 2 * 1024 * 1024; // 2 MiB per app
const MAX_INSTANCE_TOTAL_BYTES: i64 = 128 * 1024 * 1024; // 128 MiB per instance
const MAX_RELEASE_BODY_BYTES: usize = 3 * 1024 * 1024; // Envelope room for <=1 MiB html + optional source + manifest
const MIN_SDK_VERSION: i64 = 1;
const MAX_SDK_VERSION: i64 = 1;

pub(super) fn routes() -> Router<Snapshot> {
    Router::new()
        .route(
            "/api/apps/releases",
            post(create_release).layer(DefaultBodyLimit::max(MAX_RELEASE_BODY_BYTES)),
        )
        .route("/api/apps/releases/{releaseId}", get(get_release))
        .route(
            "/api/apps/releases/{releaseId}/revoke",
            post(revoke_release).layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/api/apps/releases/{releaseId}/report",
            post(report_release).layer(DefaultBodyLimit::max(16 * 1024)),
        )
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum ReleaseVersion {
    Number(i64),
    Text(String),
}

impl ReleaseVersion {
    fn validate_and_format(&self) -> Result<String, DataSpaceError> {
        match self {
            Self::Number(n) => {
                if *n < 1 {
                    return Err(DataSpaceError::bad_request(
                        "invalid_manifest",
                        "manifest.version 必须为正整数",
                    ));
                }
                Ok(n.to_string())
            }
            Self::Text(s) => {
                let trimmed = s.trim();
                if trimmed.is_empty() || trimmed.len() > 64 || trimmed.contains('\0') {
                    return Err(DataSpaceError::bad_request(
                        "invalid_manifest",
                        "manifest.version 无效",
                    ));
                }
                Ok(trimmed.to_owned())
            }
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestFields {
    app_id: String,
    release_id: Option<String>,
    version: ReleaseVersion,
    sdk_version: i64,
    content_digest: String,
    title: Option<String>,
    description: Option<String>,
    react_runtime_version: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateReleaseRequest {
    release_id: Option<String>,
    manifest: Value,
    html_bundle: String,
    source_json: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReleaseResponse {
    release_id: String,
    app_id: String,
    version: String,
    sdk_version: i64,
    react_runtime_version: Option<String>,
    content_digest: String,
    manifest: Value,
    html_bundle: String,
    source_json: Option<Value>,
    size_bytes: i64,
    created_by: String,
    created_at: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReportReleaseRequest {
    reason: String,
}

async fn create_release(caller: Caller, body: Bytes) -> Result<Json<Value>, DataSpaceError> {
    let raw: Value = serde_json::from_slice(&body)
        .map_err(|_| DataSpaceError::bad_request("invalid_json", "发布请求格式有误"))?;
    if !raw.is_object() {
        return Err(DataSpaceError::bad_request(
            "invalid_json",
            "发布请求必须是 JSON 对象",
        ));
    }
    let req: CreateReleaseRequest = serde_json::from_value(raw)
        .map_err(|_| DataSpaceError::bad_request("invalid_request", "发布请求参数无效"))?;

    if !req.manifest.is_object() {
        return Err(DataSpaceError::bad_request(
            "invalid_manifest",
            "manifest 必须是 JSON 对象",
        ));
    }
    validate_json_value(&req.manifest, 0)?;

    let parsed: ManifestFields = serde_json::from_value(req.manifest.clone()).map_err(|_| {
        DataSpaceError::bad_request("invalid_manifest", "manifest 必填字段缺失或类型错误")
    })?;

    if parsed.sdk_version < MIN_SDK_VERSION {
        return Err(DataSpaceError::bad_request(
            "invalid_manifest",
            "manifest.sdkVersion 必须为正整数",
        ));
    }
    if parsed.sdk_version > MAX_SDK_VERSION {
        return Err(DataSpaceError::bad_request(
            "unsupported_sdk_version",
            "当前服务端不支持该 sdkVersion",
        ));
    }

    if !is_safe_id(&parsed.app_id) {
        return Err(DataSpaceError::bad_request(
            "invalid_manifest",
            "manifest.appId 格式无效",
        ));
    }

    let release_id = match (req.release_id, parsed.release_id) {
        (Some(top), Some(inner)) => {
            if top != inner {
                return Err(DataSpaceError::bad_request(
                    "invalid_manifest",
                    "releaseId 与 manifest.releaseId 不一致",
                ));
            }
            top
        }
        (Some(id), None) | (None, Some(id)) => id,
        (None, None) => {
            return Err(DataSpaceError::bad_request(
                "invalid_manifest",
                "缺少 releaseId",
            ));
        }
    };
    if !is_safe_id(&release_id) {
        return Err(DataSpaceError::bad_request(
            "invalid_manifest",
            "releaseId 格式无效",
        ));
    }

    let version_str = parsed.version.validate_and_format()?;

    if !is_valid_sha256_hex(&parsed.content_digest) {
        return Err(DataSpaceError::bad_request(
            "invalid_manifest",
            "manifest.contentDigest 必须是 64 位小写 SHA-256 十六进制字符串",
        ));
    }

    if let Some(ref runtime) = parsed.react_runtime_version
        && (runtime.trim().is_empty() || runtime.len() > 64 || runtime.contains('\0'))
    {
        return Err(DataSpaceError::bad_request(
            "invalid_manifest",
            "manifest.reactRuntimeVersion 格式无效",
        ));
    }

    let title = parsed
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&parsed.app_id)
        .to_owned();
    if !is_safe_name(&title, 160) {
        return Err(DataSpaceError::bad_request(
            "invalid_manifest",
            "manifest.title 无效",
        ));
    }
    let description = parsed
        .description
        .or_else(|| {
            req.manifest
                .get("metadata")
                .and_then(|m| m.get("description"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_default();
    if description.len() > 1024 || description.contains('\0') {
        return Err(DataSpaceError::bad_request(
            "invalid_manifest",
            "manifest description 无效",
        ));
    }

    let html_bytes = req.html_bundle.as_bytes();
    if html_bytes.is_empty() {
        return Err(DataSpaceError::bad_request(
            "empty_bundle",
            "htmlBundle 不能为空",
        ));
    }
    if html_bytes.len() > MAX_RELEASE_HTML_BYTES {
        return Err(DataSpaceError::payload_too_large(
            "release_too_large",
            "单个发布包不能超过 1 MiB",
        ));
    }

    let computed_digest = sha256_hex(html_bytes);
    if computed_digest != parsed.content_digest {
        return Err(DataSpaceError::bad_request(
            "digest_mismatch",
            "htmlBundle 的 SHA-256 摘要与 manifest.contentDigest 不一致",
        ));
    }

    let source_text = if let Some(ref src) = req.source_json {
        validate_json_value(src, 0)?;
        let encoded = serde_json::to_string(src).map_err(|_| DataSpaceError::internal())?;
        if encoded.len() > MAX_RELEASE_SOURCE_BYTES {
            return Err(DataSpaceError::payload_too_large(
                "source_too_large",
                "源码包超过 1 MiB 上限",
            ));
        }
        Some(encoded)
    } else {
        None
    };

    let manifest_text =
        serde_json::to_string(&req.manifest).map_err(|_| DataSpaceError::internal())?;
    let size_bytes = (html_bytes.len() + source_text.as_deref().map_or(0, str::len)) as i64;
    let html_blob = html_bytes.to_vec();
    let app_id = parsed.app_id;
    let sdk_version = parsed.sdk_version;
    let react_runtime_version = parsed.react_runtime_version;
    let content_digest = parsed.content_digest;

    let response = caller
        .write(move |tx, actor| {
            let now = now_ms()?;

            // Check existing package ownership.
            let existing_owner: Option<String> = tx
                .prepare_cached("SELECT owner_id FROM app_packages WHERE app_id = ?1")?
                .query_row([&app_id], |row| row.get(0))
                .optional()?;
            if let Some(ref owner_id) = existing_owner
                && owner_id != &actor.user_id
                && actor.role != "admin"
            {
                return Err(DataSpaceError::forbidden(
                    "forbidden_package_owner",
                    "只有应用所有者或管理员可以发布新版本",
                ));
            }

            struct ExistingRelease {
                app_id: String,
                version: String,
                content_digest: String,
                sdk_version: i64,
                react_runtime_version: Option<String>,
                manifest_json: String,
                size_bytes: i64,
                created_by: String,
                created_at: i64,
                revoked_at: Option<i64>,
            }

            // Idempotency check on existing release_id.
            let existing_release: Option<ExistingRelease> = tx
                .prepare_cached(
                    "SELECT app_id, version, content_digest, sdk_version, react_runtime_version,
                            manifest_json, size_bytes, created_by, created_at, revoked_at
                     FROM app_releases WHERE release_id = ?1",
                )?
                .query_row([&release_id], |row| {
                    Ok(ExistingRelease {
                        app_id: row.get(0)?,
                        version: row.get(1)?,
                        content_digest: row.get(2)?,
                        sdk_version: row.get(3)?,
                        react_runtime_version: row.get(4)?,
                        manifest_json: row.get(5)?,
                        size_bytes: row.get(6)?,
                        created_by: row.get(7)?,
                        created_at: row.get(8)?,
                        revoked_at: row.get(9)?,
                    })
                })
                .optional()?;

            if let Some(ex) = existing_release {
                if ex.content_digest != content_digest || ex.app_id != app_id {
                    return Err(DataSpaceError::conflict(
                        "digest_mismatch",
                        "releaseId 已存在且摘要或应用标识不一致",
                    ));
                }
                if ex.revoked_at.is_some() {
                    return Err(DataSpaceError::conflict(
                        "release_revoked",
                        "该发布版本已被撤销",
                    ));
                }
                if ex.created_by != actor.user_id && actor.role != "admin" {
                    return Err(DataSpaceError::forbidden(
                        "forbidden_release_owner",
                        "无权操作他人的发布版本",
                    ));
                }
                let manifest_val: Value =
                    serde_json::from_str(&ex.manifest_json).unwrap_or(Value::Null);
                return Ok((
                    json!({
                        "releaseId": release_id,
                        "appId": ex.app_id,
                        "version": ex.version,
                        "sdkVersion": ex.sdk_version,
                        "reactRuntimeVersion": ex.react_runtime_version,
                        "contentDigest": ex.content_digest,
                        "manifest": manifest_val,
                        "sizeBytes": ex.size_bytes,
                        "createdBy": ex.created_by,
                        "createdAt": ex.created_at,
                        "idempotent": true
                    }),
                    Vec::new(),
                ));
            }

            // Enforce per-app (<= 2 MiB) and instance-wide (<= 128 MiB) active release quotas.
            let app_used: i64 = tx
                .prepare_cached(
                    "SELECT coalesce(sum(size_bytes), 0) FROM app_releases
                     WHERE app_id = ?1 AND revoked_at IS NULL",
                )?
                .query_row([&app_id], |row| row.get(0))?;
            if app_used.saturating_add(size_bytes) > MAX_APP_TOTAL_BYTES {
                return Err(DataSpaceError::payload_too_large(
                    "app_quota_exceeded",
                    "单个应用累计发布体积已达 2 MiB 上限",
                ));
            }

            let instance_used: i64 = tx
                .prepare_cached(
                    "SELECT coalesce(sum(size_bytes), 0) FROM app_releases
                     WHERE revoked_at IS NULL",
                )?
                .query_row([], |row| row.get(0))?;
            if instance_used.saturating_add(size_bytes) > MAX_INSTANCE_TOTAL_BYTES {
                return Err(DataSpaceError::payload_too_large(
                    "instance_quota_exceeded",
                    "实例累计发布体积已达 128 MiB 上限",
                ));
            }

            // Create or update app_packages metadata.
            if existing_owner.is_none() {
                tx.prepare_cached(
                    "INSERT INTO app_packages(app_id, owner_id, title, description, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
                )?
                .execute(params![app_id, actor.user_id, title, description, now])?;
            } else {
                tx.prepare_cached(
                    "UPDATE app_packages SET title = ?1, description = ?2, updated_at = ?3
                     WHERE app_id = ?4",
                )?
                .execute(params![title, description, now, app_id])?;
            }

            // Insert immutable app_releases row.
            tx.prepare_cached(
                "INSERT INTO app_releases(
                    release_id, app_id, version, sdk_version, react_runtime_version,
                    content_digest, manifest_json, html_bundle, source_json,
                    size_bytes, created_by, created_at, revoked_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL)",
            )?
            .execute(params![
                release_id,
                app_id,
                version_str,
                sdk_version,
                react_runtime_version,
                content_digest,
                manifest_text,
                html_blob,
                source_text,
                size_bytes,
                actor.user_id,
                now,
            ])?;

            Ok((
                json!({
                    "releaseId": release_id,
                    "appId": app_id,
                    "version": version_str,
                    "sdkVersion": sdk_version,
                    "reactRuntimeVersion": react_runtime_version,
                    "contentDigest": content_digest,
                    "manifest": req.manifest,
                    "sizeBytes": size_bytes,
                    "createdBy": actor.user_id,
                    "createdAt": now,
                    "idempotent": false
                }),
                Vec::new(),
            ))
        })
        .await?;

    Ok(Json(response))
}

async fn get_release(
    caller: Caller,
    Path(release_id): Path<String>,
) -> Result<Json<ReleaseResponse>, DataSpaceError> {
    if !is_safe_id(&release_id) {
        return Err(DataSpaceError::not_found(
            "release_not_found",
            "发布版本不存在或已撤销",
        ));
    }

    let response = caller
        .read(move |tx, _actor| {
            let row = tx
                .prepare_cached(
                    "SELECT release_id, app_id, version, sdk_version, react_runtime_version,
                            content_digest, manifest_json, html_bundle, source_json,
                            size_bytes, created_by, created_at
                     FROM app_releases
                     WHERE release_id = ?1 AND revoked_at IS NULL",
                )?
                .query_row([&release_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, Vec<u8>>(7)?,
                        row.get::<_, Option<String>>(8)?,
                        row.get::<_, i64>(9)?,
                        row.get::<_, String>(10)?,
                        row.get::<_, i64>(11)?,
                    ))
                })
                .optional()?
                .ok_or_else(|| {
                    DataSpaceError::not_found("release_not_found", "发布版本不存在或已撤销")
                })?;

            let manifest: Value =
                serde_json::from_str(&row.6).map_err(|_| DataSpaceError::internal())?;
            let html_bundle = String::from_utf8(row.7).map_err(|_| DataSpaceError::internal())?;
            let source_json = match row.8 {
                Some(raw) => Some(
                    serde_json::from_str::<Value>(&raw).map_err(|_| DataSpaceError::internal())?,
                ),
                None => None,
            };

            Ok(ReleaseResponse {
                release_id: row.0,
                app_id: row.1,
                version: row.2,
                sdk_version: row.3,
                react_runtime_version: row.4,
                content_digest: row.5,
                manifest,
                html_bundle,
                source_json,
                size_bytes: row.9,
                created_by: row.10,
                created_at: row.11,
            })
        })
        .await?;

    Ok(Json(response))
}

async fn revoke_release(
    caller: Caller,
    Path(release_id): Path<String>,
) -> Result<Json<Value>, DataSpaceError> {
    if !is_safe_id(&release_id) {
        return Err(DataSpaceError::not_found(
            "release_not_found",
            "发布版本不存在",
        ));
    }

    let response = caller
        .write(move |tx, actor| {
            let now = now_ms()?;
            let found: Option<(String, Option<String>, Option<i64>)> = tx
                .prepare_cached(
                    "SELECT r.created_by, p.owner_id, r.revoked_at
                     FROM app_releases r
                     LEFT JOIN app_packages p ON p.app_id = r.app_id
                     WHERE r.release_id = ?1",
                )?
                .query_row([&release_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .optional()?;

            let (created_by, package_owner, existing_revoked_at) = found.ok_or_else(|| {
                DataSpaceError::not_found("release_not_found", "发布版本不存在")
            })?;

            let is_owner = created_by == actor.user_id
                || package_owner.as_deref() == Some(actor.user_id.as_str())
                || actor.role == "admin";
            if !is_owner {
                return Err(DataSpaceError::forbidden(
                    "forbidden_revoke",
                    "只有所有者或管理员可以撤销发布版本",
                ));
            }

            let revoked_at = existing_revoked_at.unwrap_or(now);
            if existing_revoked_at.is_none() {
                tx.prepare_cached(
                    "UPDATE app_releases SET revoked_at = ?1 WHERE release_id = ?2 AND revoked_at IS NULL",
                )?
                .execute(params![revoked_at, release_id])?;
            }

            Ok((
                json!({
                    "ok": true,
                    "releaseId": release_id,
                    "revokedAt": revoked_at
                }),
                Vec::new(),
            ))
        })
        .await?;

    Ok(Json(response))
}

async fn report_release(
    caller: Caller,
    Path(release_id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>, DataSpaceError> {
    if !is_safe_id(&release_id) {
        return Err(DataSpaceError::not_found(
            "release_not_found",
            "发布版本不存在",
        ));
    }
    let raw: Value = serde_json::from_slice(&body)
        .map_err(|_| DataSpaceError::bad_request("invalid_json", "举报请求格式有误"))?;
    if !raw.is_object() {
        return Err(DataSpaceError::bad_request(
            "invalid_json",
            "举报请求必须是 JSON 对象",
        ));
    }
    let req: ReportReleaseRequest = serde_json::from_value(raw)
        .map_err(|_| DataSpaceError::bad_request("invalid_report", "请填写举报原因"))?;
    let reason = req.reason.trim().to_owned();
    if reason.is_empty() || reason.len() > 2000 || reason.contains('\0') {
        return Err(DataSpaceError::bad_request(
            "invalid_report",
            "举报原因不能为空且不能超过 2000 字符",
        ));
    }

    let response = caller
        .write(move |tx, actor| {
            let exists: bool = tx
                .prepare_cached("SELECT 1 FROM app_releases WHERE release_id = ?1")?
                .exists([&release_id])?;
            if !exists {
                return Err(DataSpaceError::not_found(
                    "release_not_found",
                    "发布版本不存在",
                ));
            }
            let report_id = Uuid::new_v4().to_string();
            let now = now_ms()?;
            tx.prepare_cached(
                "INSERT INTO app_abuse_reports(report_id, release_id, reporter_id, reason, status, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'open', ?5)",
            )?
            .execute(params![report_id, release_id, actor.user_id, reason, now])?;

            Ok((
                json!({
                    "reportId": report_id,
                    "releaseId": release_id,
                    "reporterId": actor.user_id,
                    "reason": reason,
                    "status": "open",
                    "createdAt": now
                }),
                Vec::new(),
            ))
        })
        .await?;

    Ok(Json(response))
}
