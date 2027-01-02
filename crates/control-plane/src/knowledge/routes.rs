//! HTTP routes for Enterprise Knowledge Base (`/api/knowledge/*`) and
//! Unified File Catalogue (`/api/files/{id}/{versions,links,derivatives}`) (ADR 0029).
use axum::{
    Json, Router,
    extract::{Path, RawQuery, State},
    routing::{delete, get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::task::spawn_blocking;
use uuid::Uuid;

use super::{
    chunker::{DEFAULT_MAX_CHUNK_CHARS, PageInput, chunk_pages, chunk_text},
    cjk::wrap_untrusted_excerpt,
    search::{
        KnowledgeRole, SearchKnowledgeRequest, UNTRUSTED_CONTENT_TRUST, UNTRUSTED_DATA_NOTICE,
        authorized_visibility_scopes, can_manage_visibility, can_view_visibility,
        index_document_version, publish_document_tx, reindex_knowledge_tx, resolve_knowledge_role,
        search_knowledge, validate_visibility_scope, withdraw_document_tx,
    },
};
use crate::{
    Snapshot,
    business::{
        BusinessError, BusinessResult, RequestPrincipal, VerifiedActor, now_ms, sha256_hex,
        verify_live_principal,
    },
};

pub(crate) fn router() -> Router<Snapshot> {
    Router::new()
        // Enterprise Knowledge Spaces & Folders
        .route("/api/knowledge/spaces", get(list_spaces).post(create_space))
        .route(
            "/api/knowledge/spaces/{kbId}/folders",
            get(list_folders).post(create_folder),
        )
        // Enterprise Knowledge Documents & Lifecycle
        .route(
            "/api/knowledge/documents",
            get(list_documents).post(create_document),
        )
        .route("/api/knowledge/documents/{docId}", get(get_document))
        .route(
            "/api/knowledge/documents/{docId}/versions",
            post(create_document_version),
        )
        .route(
            "/api/knowledge/documents/{docId}/publish",
            post(publish_document),
        )
        .route(
            "/api/knowledge/documents/{docId}/withdraw",
            post(withdraw_document),
        )
        .route(
            "/api/knowledge/documents/{docId}/reindex",
            post(reindex_document),
        )
        .route("/api/knowledge/reindex", post(reindex_all))
        // Enterprise Knowledge Search (GET & POST)
        .route("/api/knowledge/search", get(search_get).post(search_post))
        // Unified File Catalogue (uses `{id}` to match existing `/api/files/{id}` in files.rs!)
        .route(
            "/api/files/{id}/versions",
            get(list_file_versions).post(create_file_version),
        )
        .route(
            "/api/files/{id}/links",
            get(list_file_links).post(create_file_link),
        )
        .route("/api/files/{id}/links/{linkId}", delete(revoke_file_link))
        .route(
            "/api/files/{id}/derivatives",
            get(list_file_derivatives).post(create_file_derivative),
        )
}

// ============================================================================
// DTOs — Knowledge Base
// ============================================================================

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeSpaceRecord {
    pub kb_id: String,
    pub space_id: String,
    pub name: String,
    pub description: String,
    pub default_visibility: String,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateSpaceRequest {
    #[serde(default)]
    kb_id: Option<String>,
    #[serde(default)]
    space_id: Option<String>,
    name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    default_visibility: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeFolderRecord {
    pub folder_id: String,
    pub kb_id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub sort_order: i64,
    pub created_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateFolderRequest {
    #[serde(default)]
    parent_id: Option<String>,
    name: String,
    #[serde(default)]
    sort_order: Option<i64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeDocumentRecord {
    pub doc_id: String,
    pub kb_id: String,
    pub folder_id: Option<String>,
    pub file_id: String,
    pub title: String,
    pub rel_path: String,
    pub current_version_id: String,
    pub published_version_id: Option<String>,
    pub visibility_scope: String,
    pub status: String,
    pub tags: Vec<String>,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeChunkView {
    pub chunk_id: i64,
    pub version_id: String,
    pub heading_path: String,
    pub page_num: Option<i64>,
    pub line_start: i64,
    pub line_end: i64,
    pub raw_text: String,
    pub untrusted_excerpt: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateDocumentRequest {
    #[serde(default)]
    doc_id: Option<String>,
    kb_id: String,
    #[serde(default)]
    folder_id: Option<String>,
    #[serde(default)]
    file_id: Option<String>,
    title: String,
    #[serde(default)]
    rel_path: Option<String>,
    #[serde(default)]
    visibility_scope: Option<String>,
    #[serde(default)]
    tags: Option<Vec<String>>,
    #[serde(default)]
    mime: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    pages: Option<Vec<PageInput>>,
    #[serde(default)]
    publish: bool,
    #[serde(default)]
    max_chunk_chars: Option<usize>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateDocumentVersionRequest {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    rel_path: Option<String>,
    #[serde(default)]
    mime: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    pages: Option<Vec<PageInput>>,
    #[serde(default)]
    publish: bool,
    #[serde(default)]
    visibility_scope: Option<String>,
    #[serde(default)]
    max_chunk_chars: Option<usize>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublishDocumentRequest {
    #[serde(default)]
    version_id: Option<String>,
    #[serde(default)]
    visibility_scope: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReindexRequest {
    #[serde(default)]
    kb_id: Option<String>,
    #[serde(default)]
    doc_id: Option<String>,
}

// ============================================================================
// DTOs — Unified File Catalogue
// ============================================================================

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileVersionRecord {
    pub version_id: String,
    pub file_id: String,
    pub parent_version_id: Option<String>,
    pub blob_key: String,
    pub size_bytes: i64,
    pub mime: String,
    pub digest: String,
    pub created_by: String,
    pub created_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateFileVersionRequest {
    #[serde(default)]
    version_id: Option<String>,
    #[serde(default)]
    parent_version_id: Option<String>,
    blob_key: String,
    #[serde(default)]
    size_bytes: i64,
    #[serde(default)]
    mime: Option<String>,
    #[serde(default)]
    digest: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileLinkRecord {
    pub link_id: String,
    pub file_id: String,
    pub version_id: Option<String>,
    pub follow_policy: String,
    pub target_type: String,
    pub target_id: String,
    pub scope_kind: String,
    pub subject_id: Option<String>,
    pub created_by: String,
    pub status: String,
    pub created_at: i64,
    pub revoked_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateFileLinkRequest {
    #[serde(default)]
    version_id: Option<String>,
    #[serde(default)]
    follow_policy: Option<String>,
    target_type: String,
    target_id: String,
    #[serde(default)]
    scope_kind: Option<String>,
    #[serde(default)]
    subject_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDerivativeRecord {
    pub derivative_id: String,
    pub version_id: String,
    pub source_digest: String,
    pub processor_id: String,
    pub processor_version: String,
    pub options_hash: String,
    pub output_kind: String,
    pub output_text: Option<String>,
    pub output_file_id: Option<String>,
    pub status: String,
    pub error_code: Option<String>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateFileDerivativeRequest {
    version_id: String,
    #[serde(default)]
    source_digest: Option<String>,
    processor_id: String,
    processor_version: String,
    #[serde(default)]
    options_hash: Option<String>,
    output_kind: String,
    #[serde(default)]
    output_text: Option<String>,
    #[serde(default)]
    output_file_id: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    error_code: Option<String>,
}

// ============================================================================
// Query Param Parser Helper
// ============================================================================

fn parse_query_params(raw: Option<&str>) -> Vec<(String, String)> {
    raw.map(|q| {
        form_urlencoded::parse(q.as_bytes())
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect()
    })
    .unwrap_or_default()
}

fn find_param<'a>(params: &'a [(String, String)], key: &str) -> Option<&'a str> {
    params
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
        .filter(|v| !v.is_empty())
}

fn parse_tags(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

fn sanitize_id(raw: Option<&str>, prefix: &str) -> BusinessResult<String> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => {
            if id.len() > 120
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
            {
                return Err(BusinessError::bad_request(
                    "invalid_identifier",
                    "标识符仅允许字母、数字、下划线、连字符和点",
                ));
            }
            Ok(id.to_owned())
        }
        None => Ok(format!("{prefix}_{}", Uuid::new_v4().simple())),
    }
}

fn compute_content_digest_and_bytes(
    text: Option<&str>,
    pages: Option<&[PageInput]>,
) -> (String, i64) {
    if let Some(p) = pages {
        let mut combined = String::new();
        for page in p {
            combined.push_str(&format!("---page:{}---\n{}\n", page.page_num, page.text));
        }
        let bytes = combined.as_bytes();
        (sha256_hex(bytes), bytes.len() as i64)
    } else {
        let bytes = text.unwrap_or("").as_bytes();
        (sha256_hex(bytes), bytes.len() as i64)
    }
}

// ============================================================================
// Knowledge Base Handlers
// ============================================================================

async fn list_spaces(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let role = resolve_knowledge_role(&conn, &actor)?;
        let allowed = authorized_visibility_scopes(role);

        let mut stmt = conn.prepare_cached(
            "SELECT kb_id, space_id, name, description, default_visibility, created_by, created_at, updated_at
             FROM knowledge_spaces
             ORDER BY updated_at DESC, kb_id ASC",
        )?;
        let spaces: Vec<KnowledgeSpaceRecord> = stmt
            .query_map([], |r| {
                Ok(KnowledgeSpaceRecord {
                    kb_id: r.get(0)?,
                    space_id: r.get(1)?,
                    name: r.get(2)?,
                    description: r.get(3)?,
                    default_visibility: r.get(4)?,
                    created_by: r.get(5)?,
                    created_at: r.get(6)?,
                    updated_at: r.get(7)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .filter(|s| {
                allowed.contains(&s.default_visibility.as_str()) || role.is_owner_admin()
            })
            .collect();

        Ok(Json(json!({ "spaces": spaces, "actorRole": role.as_str() })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn create_space(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Json(req): Json<CreateSpaceRequest>,
) -> BusinessResult<Json<KnowledgeSpaceRecord>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;

        let default_visibility = validate_visibility_scope(
            req.default_visibility
                .as_deref()
                .unwrap_or("staff_published"),
        )?;
        if !can_manage_visibility(role, default_visibility) {
            return Err(BusinessError::forbidden(
                "forbidden_knowledge_space",
                "当前角色无权创建该可见范围的知识库空间",
            ));
        }

        let name = req.name.trim();
        if name.is_empty() || name.len() > 160 {
            return Err(BusinessError::bad_request(
                "invalid_space_name",
                "知识库名称需在 1 到 160 个字符之间",
            ));
        }
        let kb_id = sanitize_id(req.kb_id.as_deref(), "kb")?;
        let space_id = req
            .space_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("business_workspace")
            .to_owned();
        let description = req.description.unwrap_or_default().trim().to_owned();
        let now = now_ms()?;

        let exists: bool = tx
            .prepare_cached("SELECT 1 FROM knowledge_spaces WHERE kb_id=?1")?
            .exists([&kb_id])?;
        if exists {
            return Err(BusinessError::conflict(
                "knowledge_space_exists",
                "该知识库标识已存在",
            ));
        }

        tx.execute(
            "INSERT INTO knowledge_spaces(
                kb_id, space_id, name, description, default_visibility, created_by, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![kb_id, space_id, name, description, default_visibility, actor.user_id, now],
        )?;
        tx.commit()?;

        Ok(Json(KnowledgeSpaceRecord {
            kb_id,
            space_id,
            name: name.to_owned(),
            description,
            default_visibility: default_visibility.to_owned(),
            created_by: actor.user_id,
            created_at: now,
            updated_at: now,
        }))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn list_folders(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(kb_id): Path<String>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let role = resolve_knowledge_role(&conn, &actor)?;

        let vis: Option<String> = conn
            .prepare_cached("SELECT default_visibility FROM knowledge_spaces WHERE kb_id=?1")?
            .query_row([&kb_id], |r| r.get(0))
            .optional()?;
        let Some(vis) = vis else {
            return Err(BusinessError::not_found(
                "knowledge_space_not_found",
                "未找到指定的知识库空间",
            ));
        };
        if !can_view_visibility(role, &vis) {
            return Err(BusinessError::forbidden(
                "forbidden_knowledge_space",
                "当前角色无权访问该知识库空间",
            ));
        }

        let mut stmt = conn.prepare_cached(
            "SELECT folder_id, kb_id, parent_id, name, sort_order, created_at
             FROM knowledge_folders
             WHERE kb_id=?1
             ORDER BY sort_order ASC, name ASC",
        )?;
        let folders: Vec<KnowledgeFolderRecord> = stmt
            .query_map([&kb_id], |r| {
                Ok(KnowledgeFolderRecord {
                    folder_id: r.get(0)?,
                    kb_id: r.get(1)?,
                    parent_id: r.get(2)?,
                    name: r.get(3)?,
                    sort_order: r.get(4)?,
                    created_at: r.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Json(json!({ "folders": folders })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn create_folder(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(kb_id): Path<String>,
    Json(req): Json<CreateFolderRequest>,
) -> BusinessResult<Json<KnowledgeFolderRecord>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;

        let vis: Option<String> = tx
            .prepare_cached("SELECT default_visibility FROM knowledge_spaces WHERE kb_id=?1")?
            .query_row([&kb_id], |r| r.get(0))
            .optional()?;
        let Some(vis) = vis else {
            return Err(BusinessError::not_found(
                "knowledge_space_not_found",
                "未找到指定的知识库空间",
            ));
        };
        if !can_manage_visibility(role, &vis) {
            return Err(BusinessError::forbidden(
                "forbidden_knowledge_folder",
                "当前角色无权在该知识库空间创建目录",
            ));
        }

        let name = req.name.trim();
        if name.is_empty() || name.len() > 120 {
            return Err(BusinessError::bad_request(
                "invalid_folder_name",
                "目录名称需在 1 到 120 个字符之间",
            ));
        }
        let folder_id = format!("fld_{}", Uuid::new_v4().simple());
        let sort_order = req.sort_order.unwrap_or(0);
        let now = now_ms()?;
        tx.execute(
            "INSERT INTO knowledge_folders(folder_id, kb_id, parent_id, name, sort_order, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![folder_id, kb_id, req.parent_id, name, sort_order, now],
        )?;
        tx.commit()?;

        Ok(Json(KnowledgeFolderRecord {
            folder_id,
            kb_id,
            parent_id: req.parent_id,
            name: name.to_owned(),
            sort_order,
            created_at: now,
        }))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn create_document(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Json(req): Json<CreateDocumentRequest>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;

        let space_vis: Option<String> = tx
            .prepare_cached("SELECT default_visibility FROM knowledge_spaces WHERE kb_id=?1")?
            .query_row([&req.kb_id], |r| r.get(0))
            .optional()?;
        let Some(space_vis) = space_vis else {
            return Err(BusinessError::not_found(
                "knowledge_space_not_found",
                "未找到指定的知识库空间",
            ));
        };

        let visibility_scope = validate_visibility_scope(
            req.visibility_scope
                .as_deref()
                .unwrap_or(&space_vis),
        )?;
        if !can_manage_visibility(role, visibility_scope) {
            return Err(BusinessError::forbidden(
                "forbidden_knowledge_write",
                "当前角色无权创建该可见范围的知识库文档",
            ));
        }

        let title = req.title.trim();
        if title.is_empty() || title.len() > 240 {
            return Err(BusinessError::bad_request(
                "invalid_document_title",
                "文档标题需在 1 到 240 个字符之间",
            ));
        }

        let doc_id = sanitize_id(req.doc_id.as_deref(), "doc")?;
        let file_id = sanitize_id(req.file_id.as_deref(), "file")?;
        let version_id = format!("ver_{}", Uuid::new_v4().simple());
        let rel_path = req
            .rel_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(title)
            .to_owned();
        let mime = req
            .mime
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("text/markdown")
            .to_owned();
        let tags = req.tags.unwrap_or_default();
        let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".into());
        let now = now_ms()?;

        let max_chars = req.max_chunk_chars.unwrap_or(DEFAULT_MAX_CHUNK_CHARS);
        let chunks = if let Some(ref pages) = req.pages {
            chunk_pages(pages, max_chars)
        } else {
            chunk_text(req.text.as_deref().unwrap_or(""), max_chars)
        };
        let (digest, size_bytes) =
            compute_content_digest_and_bytes(req.text.as_deref(), req.pages.as_deref());
        let blob_key = format!("kb/{doc_id}/{version_id}");

        let status = if req.publish { "published" } else { "draft" };
        let published_version_id: Option<String> = if req.publish {
            Some(version_id.clone())
        } else {
            None
        };

        tx.execute(
            "INSERT INTO file_versions(
                version_id, file_id, parent_version_id, blob_key, size_bytes, mime, digest, created_by, created_at
             ) VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                version_id,
                file_id,
                blob_key,
                size_bytes,
                mime,
                digest,
                actor.user_id,
                now,
            ],
        )?;

        tx.execute(
            "INSERT INTO knowledge_documents(
                doc_id, kb_id, folder_id, file_id, title, rel_path,
                current_version_id, published_version_id, visibility_scope,
                status, tags_json, created_by, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)",
            params![
                doc_id,
                req.kb_id,
                req.folder_id,
                file_id,
                title,
                rel_path,
                version_id,
                published_version_id,
                visibility_scope,
                status,
                tags_json,
                actor.user_id,
                now,
            ],
        )?;

        let link_id = format!("lnk_{}", Uuid::new_v4().simple());
        tx.execute(
            "INSERT INTO file_links(
                link_id, file_id, version_id, follow_policy, target_type, target_id,
                scope_kind, subject_id, created_by, status, created_at, revoked_at
             ) VALUES (?1, ?2, ?3, 'published', 'knowledge_document', ?4, ?5, NULL, ?6, 'active', ?7, NULL)",
            params![
                link_id,
                file_id,
                version_id,
                doc_id,
                visibility_scope,
                actor.user_id,
                now,
            ],
        )?;

        let chunk_count = index_document_version(
            &tx,
            &doc_id,
            &version_id,
            &req.kb_id,
            visibility_scope,
            title,
            &rel_path,
            &chunks,
            now,
        )?;
        tx.commit()?;

        Ok(Json(json!({
            "document": KnowledgeDocumentRecord {
                doc_id,
                kb_id: req.kb_id,
                folder_id: req.folder_id,
                file_id,
                title: title.to_owned(),
                rel_path,
                current_version_id: version_id,
                published_version_id,
                visibility_scope: visibility_scope.to_owned(),
                status: status.to_owned(),
                tags,
                created_by: actor.user_id,
                created_at: now,
                updated_at: now,
            },
            "chunkCount": chunk_count,
            "linkId": link_id,
        })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn create_document_version(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(doc_id): Path<String>,
    Json(req): Json<CreateDocumentVersionRequest>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;

        type DocVersionRow = (
            String,
            String,
            String,
            String,
            String,
            Option<String>,
            String,
            String,
        );
        let row: Option<DocVersionRow> = tx
            .prepare_cached(
                "SELECT kb_id, file_id, title, rel_path, current_version_id, published_version_id, visibility_scope, status
                 FROM knowledge_documents WHERE doc_id=?1",
            )?
            .query_row([&doc_id], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            })
            .optional()?;
        let Some((kb_id, file_id, cur_title, cur_rel, prev_ver, mut pub_ver, cur_vis, mut status)) = row
        else {
            return Err(BusinessError::not_found(
                "knowledge_document_not_found",
                "未找到指定的知识库文档",
            ));
        };

        let target_vis = match req.visibility_scope.as_deref() {
            Some(v) => validate_visibility_scope(v)?,
            None => cur_vis.as_str(),
        };
        if !can_manage_visibility(role, &cur_vis) || !can_manage_visibility(role, target_vis) {
            return Err(BusinessError::forbidden(
                "forbidden_knowledge_write",
                "当前角色无权更新该知识库文档版本",
            ));
        }

        let title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cur_title)
            .to_owned();
        let rel_path = req
            .rel_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cur_rel)
            .to_owned();
        let mime = req
            .mime
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("text/markdown")
            .to_owned();
        let version_id = format!("ver_{}", Uuid::new_v4().simple());
        let now = now_ms()?;

        let max_chars = req.max_chunk_chars.unwrap_or(DEFAULT_MAX_CHUNK_CHARS);
        let chunks = if let Some(ref pages) = req.pages {
            chunk_pages(pages, max_chars)
        } else {
            chunk_text(req.text.as_deref().unwrap_or(""), max_chars)
        };
        let (digest, size_bytes) =
            compute_content_digest_and_bytes(req.text.as_deref(), req.pages.as_deref());
        let blob_key = format!("kb/{doc_id}/{version_id}");

        tx.execute(
            "INSERT INTO file_versions(
                version_id, file_id, parent_version_id, blob_key, size_bytes, mime, digest, created_by, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                version_id,
                file_id,
                prev_ver,
                blob_key,
                size_bytes,
                mime,
                digest,
                actor.user_id,
                now,
            ],
        )?;

        let chunk_count = index_document_version(
            &tx,
            &doc_id,
            &version_id,
            &kb_id,
            target_vis,
            &title,
            &rel_path,
            &chunks,
            now,
        )?;

        tx.execute(
            "UPDATE knowledge_documents
             SET title=?1, rel_path=?2, current_version_id=?3, updated_at=?4
             WHERE doc_id=?5",
            params![title, rel_path, version_id, now, doc_id],
        )?;

        if req.publish {
            let (published_v, _) = publish_document_tx(
                &tx,
                role,
                &doc_id,
                Some(&version_id),
                Some(target_vis),
                now,
            )?;
            pub_ver = Some(published_v);
            status = "published".to_owned();
        }
        tx.commit()?;

        Ok(Json(json!({
            "docId": doc_id,
            "fileId": file_id,
            "versionId": version_id,
            "parentVersionId": prev_ver,
            "publishedVersionId": pub_ver,
            "status": status,
            "chunkCount": chunk_count,
        })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn list_documents(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    RawQuery(raw_query): RawQuery,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let role = resolve_knowledge_role(&conn, &actor)?;

        let q = parse_query_params(raw_query.as_deref());
        let kb_id = find_param(&q, "kbId");
        let folder_id = find_param(&q, "folderId");
        let include_drafts = find_param(&q, "includeDrafts")
            .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
        if include_drafts && !role.is_owner_admin() {
            return Err(BusinessError::forbidden(
                "forbidden_draft_list",
                "仅管理员可以查看草稿状态文档",
            ));
        }
        let limit: i64 = find_param(&q, "limit")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(50)
            .clamp(1, 200);

        let allowed = authorized_visibility_scopes(role);
        let mut sql = String::from(
            "SELECT doc_id, kb_id, folder_id, file_id, title, rel_path,
                    current_version_id, published_version_id, visibility_scope,
                    status, tags_json, created_by, created_at, updated_at
             FROM knowledge_documents
             WHERE visibility_scope IN (",
        );
        let mut binds: Vec<rusqlite::types::Value> = Vec::new();
        for (i, scope) in allowed.iter().enumerate() {
            if i > 0 {
                sql.push_str(", ");
            }
            sql.push('?');
            binds.push(rusqlite::types::Value::Text((*scope).to_owned()));
        }
        sql.push(')');

        if include_drafts {
            sql.push_str(" AND status IN ('published', 'draft')");
        } else {
            sql.push_str(" AND status = 'published'");
        }
        if let Some(kb) = kb_id {
            sql.push_str(" AND kb_id = ?");
            binds.push(rusqlite::types::Value::Text(kb.to_owned()));
        }
        if let Some(folder) = folder_id {
            sql.push_str(" AND folder_id = ?");
            binds.push(rusqlite::types::Value::Text(folder.to_owned()));
        }
        sql.push_str(" ORDER BY updated_at DESC, doc_id ASC LIMIT ?");
        binds.push(rusqlite::types::Value::Integer(limit));

        let mut stmt = conn.prepare(&sql)?;
        let docs: Vec<KnowledgeDocumentRecord> = stmt
            .query_map(rusqlite::params_from_iter(binds), |r| {
                Ok(KnowledgeDocumentRecord {
                    doc_id: r.get(0)?,
                    kb_id: r.get(1)?,
                    folder_id: r.get(2)?,
                    file_id: r.get(3)?,
                    title: r.get(4)?,
                    rel_path: r.get(5)?,
                    current_version_id: r.get(6)?,
                    published_version_id: r.get(7)?,
                    visibility_scope: r.get(8)?,
                    status: r.get(9)?,
                    tags: parse_tags(&r.get::<_, String>(10)?),
                    created_by: r.get(11)?,
                    created_at: r.get(12)?,
                    updated_at: r.get(13)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;

        Ok(Json(
            json!({ "documents": docs, "actorRole": role.as_str() }),
        ))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn get_document(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(doc_id): Path<String>,
    RawQuery(raw_query): RawQuery,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let role = resolve_knowledge_role(&conn, &actor)?;

        let doc: Option<KnowledgeDocumentRecord> = conn
            .prepare_cached(
                "SELECT doc_id, kb_id, folder_id, file_id, title, rel_path,
                        current_version_id, published_version_id, visibility_scope,
                        status, tags_json, created_by, created_at, updated_at
                 FROM knowledge_documents WHERE doc_id=?1",
            )?
            .query_row([&doc_id], |r| {
                Ok(KnowledgeDocumentRecord {
                    doc_id: r.get(0)?,
                    kb_id: r.get(1)?,
                    folder_id: r.get(2)?,
                    file_id: r.get(3)?,
                    title: r.get(4)?,
                    rel_path: r.get(5)?,
                    current_version_id: r.get(6)?,
                    published_version_id: r.get(7)?,
                    visibility_scope: r.get(8)?,
                    status: r.get(9)?,
                    tags: parse_tags(&r.get::<_, String>(10)?),
                    created_by: r.get(11)?,
                    created_at: r.get(12)?,
                    updated_at: r.get(13)?,
                })
            })
            .optional()?;
        let Some(doc) = doc else {
            return Err(BusinessError::not_found(
                "knowledge_document_not_found",
                "未找到指定的知识库文档",
            ));
        };

        if !can_view_visibility(role, &doc.visibility_scope) {
            return Err(BusinessError::forbidden(
                "forbidden_knowledge_document",
                "当前角色无权读取该知识库文档",
            ));
        }

        let q = parse_query_params(raw_query.as_deref());
        let requested_version = find_param(&q, "versionId");
        let chunk_id_filter = find_param(&q, "chunkId").and_then(|v| v.parse::<i64>().ok());
        let line_start_filter = find_param(&q, "lineStart").and_then(|v| v.parse::<i64>().ok());
        let line_end_filter = find_param(&q, "lineEnd").and_then(|v| v.parse::<i64>().ok());
        let page_num_filter = find_param(&q, "pageNum").and_then(|v| v.parse::<i64>().ok());

        if doc.status != "published" && !role.is_owner_admin() {
            return Err(BusinessError::forbidden(
                "forbidden_knowledge_document",
                "该文档未发布或已撤回",
            ));
        }

        let effective_version = match requested_version {
            Some(ver) => {
                if doc.published_version_id.as_deref() != Some(ver) && !role.is_owner_admin() {
                    return Err(BusinessError::forbidden(
                        "forbidden_knowledge_version",
                        "普通角色仅可读取已发布版本的文档内容",
                    ));
                }
                ver.to_owned()
            }
            None => doc
                .published_version_id
                .clone()
                .unwrap_or_else(|| doc.current_version_id.clone()),
        };

        let mut sql = String::from(
            "SELECT chunk_id, version_id, heading_path, page_num, line_start, line_end, raw_text
             FROM kb_chunks
             WHERE doc_id = ? AND version_id = ?",
        );
        let mut binds: Vec<rusqlite::types::Value> = vec![
            rusqlite::types::Value::Text(doc_id.clone()),
            rusqlite::types::Value::Text(effective_version.clone()),
        ];
        if let Some(cid) = chunk_id_filter {
            sql.push_str(" AND chunk_id = ?");
            binds.push(rusqlite::types::Value::Integer(cid));
        }
        if let Some(page) = page_num_filter {
            sql.push_str(" AND page_num = ?");
            binds.push(rusqlite::types::Value::Integer(page));
        }
        if let Some(ls) = line_start_filter {
            sql.push_str(" AND line_end >= ?");
            binds.push(rusqlite::types::Value::Integer(ls));
        }
        if let Some(le) = line_end_filter {
            sql.push_str(" AND line_start <= ?");
            binds.push(rusqlite::types::Value::Integer(le));
        }
        sql.push_str(" ORDER BY chunk_id ASC");

        let mut stmt = conn.prepare(&sql)?;
        let chunks: Vec<KnowledgeChunkView> = stmt
            .query_map(rusqlite::params_from_iter(binds), |r| {
                let version_id: String = r.get(1)?;
                let raw_text: String = r.get(6)?;
                let untrusted_excerpt =
                    wrap_untrusted_excerpt(&doc.doc_id, &version_id, &doc.title, &raw_text);
                Ok(KnowledgeChunkView {
                    chunk_id: r.get(0)?,
                    version_id,
                    heading_path: r.get(2)?,
                    page_num: r.get(3)?,
                    line_start: r.get(4)?,
                    line_end: r.get(5)?,
                    raw_text,
                    untrusted_excerpt,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;

        Ok(Json(json!({
            "document": doc,
            "versionId": effective_version,
            "contentTrust": UNTRUSTED_CONTENT_TRUST,
            "untrustedDataNotice": UNTRUSTED_DATA_NOTICE,
            "chunks": chunks,
        })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn publish_document(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(doc_id): Path<String>,
    body: Option<Json<PublishDocumentRequest>>,
) -> BusinessResult<Json<Value>> {
    let req = body.map(|Json(v)| v).unwrap_or_default();
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;
        let now = now_ms()?;
        let (published_version_id, visibility_scope) = publish_document_tx(
            &tx,
            role,
            &doc_id,
            req.version_id.as_deref(),
            req.visibility_scope.as_deref(),
            now,
        )?;
        tx.commit()?;
        Ok(Json(json!({
            "ok": true,
            "docId": doc_id,
            "publishedVersionId": published_version_id,
            "visibilityScope": visibility_scope,
            "status": "published",
            "updatedAt": now,
        })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn withdraw_document(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(doc_id): Path<String>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;
        let now = now_ms()?;
        withdraw_document_tx(&tx, role, &doc_id, now)?;
        tx.commit()?;
        Ok(Json(json!({
            "ok": true,
            "docId": doc_id,
            "status": "withdrawn",
            "updatedAt": now,
        })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn reindex_document(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(doc_id): Path<String>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;
        let summary = reindex_knowledge_tx(&tx, role, None, Some(&doc_id))?;
        tx.commit()?;
        Ok(Json(json!({ "ok": true, "summary": summary })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn reindex_all(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    body: Option<Json<ReindexRequest>>,
) -> BusinessResult<Json<Value>> {
    let req = body.map(|Json(v)| v).unwrap_or_default();
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;
        let summary = reindex_knowledge_tx(&tx, role, req.kb_id.as_deref(), req.doc_id.as_deref())?;
        tx.commit()?;
        Ok(Json(json!({ "ok": true, "summary": summary })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn search_post(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Json(req): Json<SearchKnowledgeRequest>,
) -> BusinessResult<Json<super::search::SearchKnowledgeResponse>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let res = search_knowledge(&conn, &actor, &req)?;
        Ok(Json(res))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn search_get(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    RawQuery(raw_query): RawQuery,
) -> BusinessResult<Json<super::search::SearchKnowledgeResponse>> {
    let q = parse_query_params(raw_query.as_deref());
    let req = SearchKnowledgeRequest {
        query: find_param(&q, "q")
            .or_else(|| find_param(&q, "query"))
            .unwrap_or("")
            .to_owned(),
        kb_id: find_param(&q, "kbId").map(str::to_owned),
        visibility_scope: find_param(&q, "visibilityScope").map(str::to_owned),
        limit: find_param(&q, "limit").and_then(|v| v.parse::<usize>().ok()),
        include_drafts: find_param(&q, "includeDrafts")
            .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true")),
    };
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let res = search_knowledge(&conn, &actor, &req)?;
        Ok(Json(res))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

// ============================================================================
// Unified File Catalogue ACL & Handlers
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FileAccess {
    None,
    ReadOnly,
    ReadWrite,
}

fn check_file_catalogue_access(
    conn: &Connection,
    actor: &VerifiedActor,
    role: KnowledgeRole,
    file_id: &str,
) -> BusinessResult<(bool, FileAccess)> {
    // Determine if the file exists in legacy files_attachments, file_versions, file_links, or knowledge_documents.
    let legacy_owner: Option<String> = conn
        .prepare_cached("SELECT owner_id FROM files_attachments WHERE id=?1")?
        .query_row([file_id], |r| r.get(0))
        .optional()?;
    let version_creator: Option<String> = conn
        .prepare_cached(
            "SELECT created_by FROM file_versions WHERE file_id=?1 ORDER BY created_at ASC LIMIT 1",
        )?
        .query_row([file_id], |r| r.get(0))
        .optional()?;
    let kb_doc_vis: Option<(String, String)> = conn
        .prepare_cached(
            "SELECT visibility_scope, status FROM knowledge_documents WHERE file_id=?1 LIMIT 1",
        )?
        .query_row([file_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;

    let exists = legacy_owner.is_some() || version_creator.is_some() || kb_doc_vis.is_some();

    if role.is_owner_admin() {
        return Ok((exists, FileAccess::ReadWrite));
    }

    if legacy_owner.as_deref() == Some(actor.user_id.as_str())
        || version_creator.as_deref() == Some(actor.user_id.as_str())
    {
        return Ok((exists, FileAccess::ReadWrite));
    }

    if !exists {
        return Ok((false, FileAccess::None));
    }

    if let Some((vis, status)) = kb_doc_vis {
        if can_manage_visibility(role, &vis) {
            return Ok((true, FileAccess::ReadWrite));
        }
        if status == "published" && can_view_visibility(role, &vis) {
            return Ok((true, FileAccess::ReadOnly));
        }
    }

    // Check legacy chat attachment_access shares.
    let has_chat_share: bool = conn
        .prepare_cached(
            "SELECT 1 FROM attachment_access a
             JOIN chat_rooms r ON r.id=a.room_id AND r.closed=0
             JOIN chat_members c ON c.roomId=r.id AND c.participantId=a.user_id
                 AND c.kind='human' AND c.endSeq IS NULL
             WHERE a.attachment_id=?1 AND a.user_id=?2 LIMIT 1",
        )?
        .exists(params![file_id, actor.user_id])?;
    if has_chat_share {
        return Ok((true, FileAccess::ReadOnly));
    }

    // Check active file_links grants.
    let bound_member_id: Option<String> = conn
        .prepare_cached(
            "SELECT member_id FROM business_members WHERE account_id=?1 AND status<>'archived' LIMIT 1",
        )?
        .query_row([&actor.user_id], |r| r.get(0))
        .optional()?;
    let mut stmt = conn.prepare_cached(
        "SELECT scope_kind, subject_id, target_type, target_id
         FROM file_links
         WHERE file_id=?1 AND status='active'",
    )?;
    let links: Vec<(String, Option<String>, String, String)> = stmt
        .query_map([file_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    for (scope_kind, subject_id, target_type, target_id) in links {
        match scope_kind.as_str() {
            "member_published" => return Ok((true, FileAccess::ReadOnly)),
            "staff_published" if role.is_staff_or_above() => {
                return Ok((true, FileAccess::ReadOnly));
            }
            "subject" => {
                if role.is_staff_or_above()
                    || subject_id.as_deref() == Some(actor.user_id.as_str())
                    || (bound_member_id.is_some() && subject_id == bound_member_id)
                {
                    return Ok((true, FileAccess::ReadOnly));
                }
            }
            "space" if target_type == "data_space" => {
                let in_space: bool = conn
                    .prepare_cached(
                        "SELECT 1 FROM data_space_members
                         WHERE space_id=?1 AND user_id=?2 AND revoked_at IS NULL LIMIT 1",
                    )?
                    .exists(params![target_id, actor.user_id])?;
                if in_space {
                    return Ok((true, FileAccess::ReadOnly));
                }
            }
            _ => {}
        }
    }

    Ok((true, FileAccess::None))
}

fn require_file_read(
    conn: &Connection,
    actor: &VerifiedActor,
    role: KnowledgeRole,
    file_id: &str,
) -> BusinessResult<()> {
    let (exists, access) = check_file_catalogue_access(conn, actor, role, file_id)?;
    if !exists {
        return Err(BusinessError::not_found(
            "file_not_found",
            "未找到指定的文件记录",
        ));
    }
    if access == FileAccess::None {
        return Err(BusinessError::forbidden(
            "forbidden_file_access",
            "当前账号无权读取该文件的目录元数据",
        ));
    }
    Ok(())
}

fn require_file_write(
    conn: &Connection,
    actor: &VerifiedActor,
    role: KnowledgeRole,
    file_id: &str,
    allow_new: bool,
) -> BusinessResult<()> {
    let (exists, access) = check_file_catalogue_access(conn, actor, role, file_id)?;
    if !exists {
        if allow_new {
            return Ok(());
        }
        return Err(BusinessError::not_found(
            "file_not_found",
            "未找到指定的文件记录",
        ));
    }
    if access != FileAccess::ReadWrite {
        return Err(BusinessError::forbidden(
            "forbidden_file_write",
            "当前账号无权修改该文件的版本、链接或衍生数据",
        ));
    }
    Ok(())
}

async fn list_file_versions(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(file_id): Path<String>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let role = resolve_knowledge_role(&conn, &actor)?;
        require_file_read(&conn, &actor, role, &file_id)?;

        let mut stmt = conn.prepare_cached(
            "SELECT version_id, file_id, parent_version_id, blob_key, size_bytes, mime, digest, created_by, created_at
             FROM file_versions
             WHERE file_id=?1
             ORDER BY created_at ASC, version_id ASC",
        )?;
        let mut versions: Vec<FileVersionRecord> = stmt
            .query_map([&file_id], |r| {
                Ok(FileVersionRecord {
                    version_id: r.get(0)?,
                    file_id: r.get(1)?,
                    parent_version_id: r.get(2)?,
                    blob_key: r.get(3)?,
                    size_bytes: r.get(4)?,
                    mime: r.get(5)?,
                    digest: r.get(6)?,
                    created_by: r.get(7)?,
                    created_at: r.get(8)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;

        // Seamless backward compatibility: synthesize legacy v0 view if file only exists in `files_attachments`.
        if versions.is_empty()
            && let Some(legacy) = conn
                .prepare_cached(
                    "SELECT id, owner_id, mime, size, digest, created_at, storage
                     FROM files_attachments WHERE id=?1",
                )?
                .query_row([&file_id], |r| {
                    let id: String = r.get(0)?;
                    let storage: String = r.get(6)?;
                    Ok(FileVersionRecord {
                        version_id: format!("legacy_{id}"),
                        file_id: id.clone(),
                        parent_version_id: None,
                        blob_key: format!("{storage}:{id}"),
                        size_bytes: r.get(3)?,
                        mime: r.get(2)?,
                        digest: r.get(4)?,
                        created_by: r.get(1)?,
                        created_at: r.get(5)?,
                    })
                })
                .optional()?
        {
            versions.push(legacy);
        }

        Ok(Json(json!({ "fileId": file_id, "versions": versions })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn create_file_version(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(file_id): Path<String>,
    Json(req): Json<CreateFileVersionRequest>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;
        require_file_write(&tx, &actor, role, &file_id, true)?;

        let blob_key = req.blob_key.trim();
        if blob_key.is_empty() || blob_key.len() > 512 || blob_key.contains("..") {
            return Err(BusinessError::bad_request(
                "invalid_blob_key",
                "blobKey 无效",
            ));
        }
        if req.size_bytes < 0 {
            return Err(BusinessError::bad_request(
                "invalid_size_bytes",
                "sizeBytes 不能为负数",
            ));
        }

        let version_id = sanitize_id(req.version_id.as_deref(), "ver")?;
        let mime = req
            .mime
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("application/octet-stream")
            .to_owned();
        let digest = req.digest.unwrap_or_default().trim().to_owned();
        let now = now_ms()?;

        // Idempotent by explicit version_id if same file_id & digest/blob_key.
        if let Some(existing) = tx
            .prepare_cached(
                "SELECT version_id, file_id, parent_version_id, blob_key, size_bytes, mime, digest, created_by, created_at
                 FROM file_versions WHERE version_id=?1",
            )?
            .query_row([&version_id], |r| {
                Ok(FileVersionRecord {
                    version_id: r.get(0)?,
                    file_id: r.get(1)?,
                    parent_version_id: r.get(2)?,
                    blob_key: r.get(3)?,
                    size_bytes: r.get(4)?,
                    mime: r.get(5)?,
                    digest: r.get(6)?,
                    created_by: r.get(7)?,
                    created_at: r.get(8)?,
                })
            })
            .optional()?
        {
            if existing.file_id != file_id {
                return Err(BusinessError::conflict(
                    "version_id_conflict",
                    "该 versionId 已归属于其他文件",
                ));
            }
            return Ok(Json(json!({ "version": existing, "reused": true })));
        }

        if let Some(ref parent) = req.parent_version_id {
            let parent_ok: bool = tx
                .prepare_cached(
                    "SELECT 1 FROM file_versions WHERE version_id=?1 AND file_id=?2",
                )?
                .exists(params![parent, file_id])?;
            if !parent_ok {
                return Err(BusinessError::bad_request(
                    "invalid_parent_version",
                    "指定的父版本不存在于当前文件",
                ));
            }
        }

        tx.execute(
            "INSERT INTO file_versions(
                version_id, file_id, parent_version_id, blob_key, size_bytes, mime, digest, created_by, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                version_id,
                file_id,
                req.parent_version_id,
                blob_key,
                req.size_bytes,
                mime,
                digest,
                actor.user_id,
                now,
            ],
        )?;
        tx.commit()?;

        Ok(Json(json!({
            "version": FileVersionRecord {
                version_id,
                file_id,
                parent_version_id: req.parent_version_id,
                blob_key: blob_key.to_owned(),
                size_bytes: req.size_bytes,
                mime,
                digest,
                created_by: actor.user_id,
                created_at: now,
            },
            "reused": false,
        })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn list_file_links(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(file_id): Path<String>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let role = resolve_knowledge_role(&conn, &actor)?;
        require_file_read(&conn, &actor, role, &file_id)?;

        let mut stmt = conn.prepare_cached(
            "SELECT link_id, file_id, version_id, follow_policy, target_type, target_id,
                    scope_kind, subject_id, created_by, status, created_at, revoked_at
             FROM file_links
             WHERE file_id=?1
             ORDER BY created_at DESC, link_id ASC",
        )?;
        let links: Vec<FileLinkRecord> = stmt
            .query_map([&file_id], |r| {
                Ok(FileLinkRecord {
                    link_id: r.get(0)?,
                    file_id: r.get(1)?,
                    version_id: r.get(2)?,
                    follow_policy: r.get(3)?,
                    target_type: r.get(4)?,
                    target_id: r.get(5)?,
                    scope_kind: r.get(6)?,
                    subject_id: r.get(7)?,
                    created_by: r.get(8)?,
                    status: r.get(9)?,
                    created_at: r.get(10)?,
                    revoked_at: r.get(11)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;

        Ok(Json(json!({ "fileId": file_id, "links": links })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn create_file_link(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(file_id): Path<String>,
    Json(req): Json<CreateFileLinkRequest>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;
        require_file_write(&tx, &actor, role, &file_id, false)?;

        let follow_policy = req.follow_policy.as_deref().unwrap_or("pinned").trim();
        if !matches!(follow_policy, "pinned" | "latest" | "published") {
            return Err(BusinessError::bad_request(
                "invalid_follow_policy",
                "followPolicy 仅支持 pinned、latest 或 published",
            ));
        }
        let target_type = req.target_type.trim();
        let target_id = req.target_id.trim();
        if target_type.is_empty() || target_id.is_empty() {
            return Err(BusinessError::bad_request(
                "invalid_link_target",
                "targetType 和 targetId 不能为空",
            ));
        }
        let scope_kind = req.scope_kind.as_deref().unwrap_or("private").trim();
        if scope_kind == "owner_private" && !role.is_owner_admin() {
            return Err(BusinessError::forbidden(
                "forbidden_link_scope",
                "仅管理员可创建 owner_private 文件链接",
            ));
        }
        if matches!(scope_kind, "member_published" | "staff_published") && !role.is_staff_or_above()
        {
            return Err(BusinessError::forbidden(
                "forbidden_link_scope",
                "仅员工或管理员可创建发布范围的文件链接",
            ));
        }

        // Idempotent lookup for an identical active link.
        if let Some(existing) = tx
            .prepare_cached(
                "SELECT link_id, file_id, version_id, follow_policy, target_type, target_id,
                        scope_kind, subject_id, created_by, status, created_at, revoked_at
                 FROM file_links
                 WHERE file_id=?1
                   AND coalesce(version_id, '') = coalesce(?2, '')
                   AND follow_policy=?3
                   AND target_type=?4
                   AND target_id=?5
                   AND scope_kind=?6
                   AND coalesce(subject_id, '') = coalesce(?7, '')
                   AND status='active'
                 LIMIT 1",
            )?
            .query_row(
                params![
                    file_id,
                    req.version_id,
                    follow_policy,
                    target_type,
                    target_id,
                    scope_kind,
                    req.subject_id,
                ],
                |r| {
                    Ok(FileLinkRecord {
                        link_id: r.get(0)?,
                        file_id: r.get(1)?,
                        version_id: r.get(2)?,
                        follow_policy: r.get(3)?,
                        target_type: r.get(4)?,
                        target_id: r.get(5)?,
                        scope_kind: r.get(6)?,
                        subject_id: r.get(7)?,
                        created_by: r.get(8)?,
                        status: r.get(9)?,
                        created_at: r.get(10)?,
                        revoked_at: r.get(11)?,
                    })
                },
            )
            .optional()?
        {
            return Ok(Json(json!({ "link": existing, "reused": true })));
        }

        let link_id = format!("lnk_{}", Uuid::new_v4().simple());
        let now = now_ms()?;
        tx.execute(
            "INSERT INTO file_links(
                link_id, file_id, version_id, follow_policy, target_type, target_id,
                scope_kind, subject_id, created_by, status, created_at, revoked_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'active', ?10, NULL)",
            params![
                link_id,
                file_id,
                req.version_id,
                follow_policy,
                target_type,
                target_id,
                scope_kind,
                req.subject_id,
                actor.user_id,
                now,
            ],
        )?;
        tx.commit()?;

        Ok(Json(json!({
            "link": FileLinkRecord {
                link_id,
                file_id,
                version_id: req.version_id,
                follow_policy: follow_policy.to_owned(),
                target_type: target_type.to_owned(),
                target_id: target_id.to_owned(),
                scope_kind: scope_kind.to_owned(),
                subject_id: req.subject_id,
                created_by: actor.user_id,
                status: "active".to_owned(),
                created_at: now,
                revoked_at: None,
            },
            "reused": false,
        })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn revoke_file_link(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path((file_id, link_id)): Path<(String, String)>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;
        require_file_write(&tx, &actor, role, &file_id, false)?;

        let now = now_ms()?;
        let updated = tx.execute(
            "UPDATE file_links SET status='revoked', revoked_at=?1
             WHERE link_id=?2 AND file_id=?3 AND status='active'",
            params![now, link_id, file_id],
        )?;
        if updated == 0 {
            let exists: bool = tx
                .prepare_cached("SELECT 1 FROM file_links WHERE link_id=?1 AND file_id=?2")?
                .exists(params![link_id, file_id])?;
            if !exists {
                return Err(BusinessError::not_found(
                    "file_link_not_found",
                    "未找到指定的文件链接",
                ));
            }
        }
        tx.commit()?;
        Ok(Json(
            json!({ "ok": true, "fileId": file_id, "linkId": link_id, "revokedAt": now }),
        ))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

async fn list_file_derivatives(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(file_id): Path<String>,
    RawQuery(raw_query): RawQuery,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let role = resolve_knowledge_role(&conn, &actor)?;
        require_file_read(&conn, &actor, role, &file_id)?;

        let q = parse_query_params(raw_query.as_deref());
        let version_filter = find_param(&q, "versionId");

        let derivatives: Vec<FileDerivativeRecord> = if let Some(ver) = version_filter {
            let mut stmt = conn.prepare_cached(
                "SELECT d.derivative_id, d.version_id, d.source_digest, d.processor_id,
                        d.processor_version, d.options_hash, d.output_kind, d.output_text,
                        d.output_file_id, d.status, d.error_code, d.created_at
                 FROM file_derivatives d
                 JOIN file_versions v ON v.version_id = d.version_id
                 WHERE v.file_id=?1 AND d.version_id=?2
                 ORDER BY d.created_at DESC",
            )?;
            stmt.query_map(params![file_id, ver], map_derivative_row)?
                .collect::<rusqlite::Result<_>>()?
        } else {
            let mut stmt = conn.prepare_cached(
                "SELECT d.derivative_id, d.version_id, d.source_digest, d.processor_id,
                        d.processor_version, d.options_hash, d.output_kind, d.output_text,
                        d.output_file_id, d.status, d.error_code, d.created_at
                 FROM file_derivatives d
                 JOIN file_versions v ON v.version_id = d.version_id
                 WHERE v.file_id=?1
                 ORDER BY d.created_at DESC",
            )?;
            stmt.query_map([&file_id], map_derivative_row)?
                .collect::<rusqlite::Result<_>>()?
        };

        Ok(Json(
            json!({ "fileId": file_id, "derivatives": derivatives }),
        ))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

fn map_derivative_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<FileDerivativeRecord> {
    Ok(FileDerivativeRecord {
        derivative_id: r.get(0)?,
        version_id: r.get(1)?,
        source_digest: r.get(2)?,
        processor_id: r.get(3)?,
        processor_version: r.get(4)?,
        options_hash: r.get(5)?,
        output_kind: r.get(6)?,
        output_text: r.get(7)?,
        output_file_id: r.get(8)?,
        status: r.get(9)?,
        error_code: r.get(10)?,
        created_at: r.get(11)?,
    })
}

async fn create_file_derivative(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(file_id): Path<String>,
    Json(req): Json<CreateFileDerivativeRequest>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let role = resolve_knowledge_role(&tx, &actor)?;
        require_file_write(&tx, &actor, role, &file_id, false)?;

        let version_digest: Option<String> = tx
            .prepare_cached("SELECT digest FROM file_versions WHERE version_id=?1 AND file_id=?2")?
            .query_row(params![req.version_id, file_id], |r| r.get(0))
            .optional()?;
        let Some(version_digest) = version_digest else {
            return Err(BusinessError::not_found(
                "file_version_not_found",
                "未找到指定的文件版本",
            ));
        };

        let processor_id = req.processor_id.trim();
        let processor_version = req.processor_version.trim();
        let output_kind = req.output_kind.trim();
        if processor_id.is_empty() || processor_version.is_empty() || output_kind.is_empty() {
            return Err(BusinessError::bad_request(
                "invalid_derivative_key",
                "processorId、processorVersion 与 outputKind 不能为空",
            ));
        }
        let options_hash = req.options_hash.unwrap_or_default().trim().to_owned();
        let status = req.status.as_deref().unwrap_or("ready").trim();
        if !matches!(status, "pending" | "ready" | "failed") {
            return Err(BusinessError::bad_request(
                "invalid_derivative_status",
                "status 仅支持 pending、ready 或 failed",
            ));
        }
        let source_digest = req
            .source_digest
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&version_digest)
            .to_owned();

        // Idempotent reuse by UNIQUE(version_id, processor_id, processor_version, options_hash, output_kind)!
        if let Some(existing) = tx
            .prepare_cached(
                "SELECT derivative_id, version_id, source_digest, processor_id,
                        processor_version, options_hash, output_kind, output_text,
                        output_file_id, status, error_code, created_at
                 FROM file_derivatives
                 WHERE version_id=?1 AND processor_id=?2 AND processor_version=?3
                   AND options_hash=?4 AND output_kind=?5",
            )?
            .query_row(
                params![
                    req.version_id,
                    processor_id,
                    processor_version,
                    options_hash,
                    output_kind,
                ],
                map_derivative_row,
            )
            .optional()?
        {
            return Ok(Json(json!({ "derivative": existing, "reused": true })));
        }

        let derivative_id = format!("drv_{}", Uuid::new_v4().simple());
        let now = now_ms()?;
        tx.execute(
            "INSERT INTO file_derivatives(
                derivative_id, version_id, source_digest, processor_id, processor_version,
                options_hash, output_kind, output_text, output_file_id, status, error_code, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                derivative_id,
                req.version_id,
                source_digest,
                processor_id,
                processor_version,
                options_hash,
                output_kind,
                req.output_text,
                req.output_file_id,
                status,
                req.error_code,
                now,
            ],
        )?;
        tx.commit()?;

        Ok(Json(json!({
            "derivative": FileDerivativeRecord {
                derivative_id,
                version_id: req.version_id,
                source_digest,
                processor_id: processor_id.to_owned(),
                processor_version: processor_version.to_owned(),
                options_hash,
                output_kind: output_kind.to_owned(),
                output_text: req.output_text,
                output_file_id: req.output_file_id,
                status: status.to_owned(),
                error_code: req.error_code,
                created_at: now,
            },
            "reused": false,
        })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}
