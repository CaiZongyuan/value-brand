//! Unified streaming attachment HTTP gateway for Local FS and S3 (ADR 0029).
mod download;
mod formats;
mod maintenance;
mod storage;
pub(crate) mod storage_port;
mod transfer;
mod uploads;

use std::{error::Error as StdError, fmt, io, path::Path, sync::Arc, time::Duration};

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{Path as AxumPath, Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use futures_util::StreamExt;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{sync::Semaphore, task::spawn_blocking, time::timeout};
use uuid::Uuid;

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User, s3::S3Client};
use storage_port::{LocalFsStorage, S3Storage, StoragePort};
use transfer::Transfers;

pub(crate) use maintenance::start_with_storage;

const MIB: usize = 1024 * 1024;
const MAX_BYTES: usize = 8 * MIB;
const MAX_INLINE_EXTRACT_BYTES: usize = 2 * MIB;
const MAX_SUPPLIED_EXTRACT_BYTES: usize = 8 * MIB;
const DEFAULT_EXTRACT_EXCERPT_CHARS: usize = 8_000;
const HARD_EXTRACT_EXCERPT_CHARS: usize = 65_536;
const MISSING: ApiError = ApiError(
    StatusCode::NOT_FOUND,
    "附件不存在、已过期或无权读取，请重新选择附件。",
);
const CORRUPT: ApiError = ApiError(
    StatusCode::SERVICE_UNAVAILABLE,
    "附件存储暂时不可用或校验失败，请稍后重试。",
);
const FULL: ApiError = ApiError(
    StatusCode::INSUFFICIENT_STORAGE,
    "附件存储磁盘空间不足，请联系管理员。",
);
const TIMEOUT: ApiError = ApiError(
    StatusCode::REQUEST_TIMEOUT,
    "附件传输超时或已取消，请重试。",
);

pub(crate) type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
pub(crate) enum Error {
    Api(ApiError),
    Throttled(u64),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Api(ApiError(_, message)) => f.write_str(message),
            Self::Throttled(seconds) => write!(f, "附件传输已达上限，请在 {seconds} 秒后重试。"),
        }
    }
}

impl std::error::Error for Error {}

impl From<ApiError> for Error {
    fn from(error: ApiError) -> Self {
        Self::Api(error)
    }
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => FULL.into(),
            _ => ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "附件存储暂时不可用，请稍后重试。",
            )
            .into(),
        }
    }
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull) {
            return FULL.into();
        }
        CORRUPT.into()
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        match self {
            Self::Api(error) => error.into_response(),
            Self::Throttled(seconds) => (
                StatusCode::TOO_MANY_REQUESTS,
                [
                    (header::RETRY_AFTER, seconds.to_string()),
                    (header::CACHE_CONTROL, "private, no-store".into()),
                ],
                Json(json!({"error": self.to_string()})),
            )
                .into_response(),
        }
    }
}

struct Files {
    storage: Arc<dyn StoragePort>,
    upload: Arc<Transfers>,
    download: Arc<Transfers>,
    chunk_writes: Arc<Semaphore>,
}

/// Resolve the active `StoragePort` from `FILE_STORAGE` (`local` default, or `s3`).
pub(crate) fn storage_from_env(
    dir: &Path,
) -> std::result::Result<Arc<dyn StoragePort>, Box<dyn StdError>> {
    let files_root = dir.join("files");
    match S3Client::from_env()? {
        Some(client) => Ok(Arc::new(S3Storage::new(client, files_root))),
        None => Ok(Arc::new(LocalFsStorage::new(files_root))),
    }
}

/// Build the unified `/api/files` and `/api/files/{id}` router backed by any `StoragePort`.
pub(crate) fn routes_with_storage(storage: Arc<dyn StoragePort>) -> Router<Snapshot> {
    routes_with_limits(
        storage,
        Transfers::new(3, 32, 64 * MIB),
        Transfers::new(6, 240, 256 * MIB),
    )
}

fn routes_with_limits(
    storage: Arc<dyn StoragePort>,
    upload_limits: Arc<Transfers>,
    download_limits: Arc<Transfers>,
) -> Router<Snapshot> {
    Router::new()
        .route("/api/files", post(upload))
        .route("/api/files/uploads/init", post(uploads::init_upload))
        .route(
            "/api/files/uploads/{sessionId}",
            get(uploads::get_upload_session).delete(uploads::abort_upload),
        )
        .route(
            "/api/files/uploads/{sessionId}/chunks/{index}",
            put(uploads::upload_chunk),
        )
        .route(
            "/api/files/uploads/{sessionId}/complete",
            post(uploads::complete_upload),
        )
        .route("/api/files/{id}", get(get_file))
        .route("/api/files/{id}/extract", post(extract_file))
        .layer(Extension(Arc::new(Files {
            storage,
            upload: upload_limits,
            download: download_limits,
            chunk_writes: Arc::new(Semaphore::new(uploads::MAX_CONCURRENT_CHUNK_WRITES)),
        })))
}

/// Build the unified `/api/files` router backed by an explicit `S3Client`.
pub(crate) fn routes_for_s3(client: S3Client) -> Router<Snapshot> {
    let staging_root = std::env::temp_dir().join(format!("value-brand-s3-{}", Uuid::new_v4()));
    routes_with_storage(Arc::new(S3Storage::new(client, staging_root)))
}

#[derive(Clone)]
struct Caller {
    state: Snapshot,
    session: AuthSession,
}

impl Caller {
    fn new(state: Snapshot, session: AuthSession, user: User) -> Result<Self> {
        if state.instance_id != session.instance_id || user.id != session.user_id {
            return Err(UNAUTHORIZED.into());
        }
        Ok(Self { state, session })
    }

    // The request may have spent up to two minutes receiving bytes since authentication.
    fn transaction<T>(
        &self,
        behavior: TransactionBehavior,
        work: impl FnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        let run = |tx: Transaction<'_>| -> Result<T> {
            let session = &self.session;
            let valid = tx
                .prepare_cached(
                    "SELECT 1 FROM auth_session s JOIN auth_user u ON u.id=s.userId
                 WHERE s.id=? AND s.userId=? AND julianday(s.expiresAt)>julianday('now')
                   AND (SELECT id FROM instance)=?",
                )?
                .exists([&session.session_id, &session.user_id, &session.instance_id])?;
            if !valid {
                return Err(UNAUTHORIZED.into());
            }
            let result = work(&tx)?;
            tx.commit()?;
            Ok(result)
        };
        if matches!(behavior, TransactionBehavior::Deferred) {
            let mut db = self.state.read_connection()?;
            let tx = db.transaction_with_behavior(behavior)?;
            run(tx)
        } else {
            let mut db = self.state.write_connection()?;
            let tx = db.transaction_with_behavior(behavior)?;
            run(tx)
        }
    }
}

async fn upload(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(files): Extension<Arc<Files>>,
    request: Request,
) -> Result<Json<storage::Attachment>> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    let caller = Caller::new(state, session, user)?;
    let permit = files.upload.acquire(&caller.session.user_id)?;
    timeout(Duration::from_secs(120), async move {
        let _permit = permit;
        let staged =
            transfer::receive_staged(request, &_permit, files.storage.staging_dir()).await?;
        let attachment = storage::save_staged(&files.storage, &caller, staged).await?;
        Ok(Json(attachment))
    })
    .await
    .map_err(|_| TIMEOUT)?
}

async fn get_file(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(files): Extension<Arc<Files>>,
    AxumPath(id): AxumPath<String>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    let caller = Caller::new(state, session, user)?;
    let permit = files.download.acquire(&caller.session.user_id)?;
    timeout(
        Duration::from_secs(60),
        download::respond(
            &files.storage,
            &caller,
            &id,
            method == Method::HEAD,
            &headers,
            permit,
        ),
    )
    .await
    .map_err(|_| TIMEOUT)?
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtractPageInput {
    #[serde(alias = "pageNum")]
    page: u32,
    text: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtractFileRequest {
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    pages: Option<Vec<ExtractPageInput>>,
    #[serde(default)]
    processor: Option<String>,
    #[serde(default)]
    options_hash: Option<String>,
    #[serde(default)]
    max_chars: Option<usize>,
}

#[derive(Clone)]
struct ExtractFileMeta {
    id: String,
    owner_id: String,
    mime: String,
    size: u64,
    digest: String,
    storage: String,
    backup: bool,
}

struct CachedDerivative {
    derivative_id: String,
    version_id: String,
    processor_id: String,
    output_text: String,
}

fn is_text_family_mime(mime: &str) -> bool {
    mime.starts_with("text/")
        || matches!(
            mime,
            "application/json" | "application/xml" | "application/x-ndjson"
        )
}

fn is_client_extractable_mime(mime: &str) -> bool {
    mime == "application/pdf"
        || mime.starts_with("audio/")
        || mime.starts_with("image/")
        || mime.starts_with("application/vnd.openxmlformats-officedocument.")
        || mime.starts_with("application/vnd.ms-")
        || mime == "application/msword"
}

fn bounded_excerpt(text: &str, max_chars: usize) -> String {
    let mut end = 0usize;
    for (idx, ch) in text.chars().enumerate() {
        if idx >= max_chars {
            break;
        }
        end += ch.len_utf8();
    }
    text[..end].to_owned()
}

fn shared_extract_access(db: &Connection, caller: &Caller, id: &str, owner: &str) -> Result<bool> {
    if !db.table_exists(None, "attachment_access")? {
        return Ok(false);
    }
    let mut query = db.prepare_cached(
        "SELECT 1 FROM attachment_access a
         JOIN chat_rooms r ON r.id=a.room_id AND r.closed=0
         JOIN chat_members c ON c.roomId=r.id AND c.participantId=a.user_id
             AND c.kind='human' AND c.endSeq IS NULL
         JOIN chat_messages m ON m.conversationId=r.id AND m.seq BETWEEN c.startSeq AND r.lastSeq
             AND m.senderId=?3 AND m.status='sent'
         WHERE a.attachment_id=?1 AND a.user_id=?2
           AND (r.kind<>'ops' OR (?4 AND r.ownerId=?2 AND EXISTS
               (SELECT 1 FROM auth_user WHERE id=?2 AND role='admin')))
           AND EXISTS (SELECT 1 FROM json_each(m.attachments) ref
               WHERE ref.type='object' AND ref.value->>'id'=?1)",
    )?;
    Ok(query.exists(params![
        id,
        caller.session.user_id,
        owner,
        caller.state.community
    ])?)
}

fn authorize_for_extract(caller: &Caller, id: &str, storage_key: &str) -> Result<ExtractFileMeta> {
    caller.transaction(TransactionBehavior::Deferred, |tx| {
        let row: Option<(String, String, i64, String, String, bool)> = tx
            .query_row(
                "SELECT owner_id, mime, size, digest, storage, length(data)=size
                 FROM files_attachments
                 WHERE id=?1 AND state='ready'
                   AND (storage=?2 OR storage='sqlite')",
                params![id, storage_key],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .optional()?;
        let Some((owner_id, mime, raw_size, digest, storage, backup)) = row else {
            return Err(MISSING.into());
        };
        if owner_id != caller.session.user_id && !shared_extract_access(tx, caller, id, &owner_id)?
        {
            return Err(MISSING.into());
        }
        let size = u64::try_from(raw_size).map_err(|_| CORRUPT)?;
        if !(1..=uploads::MAX_UPLOAD_TOTAL_BYTES).contains(&size) {
            return Err(CORRUPT.into());
        }
        Ok(ExtractFileMeta {
            id: id.to_owned(),
            owner_id,
            mime,
            size,
            digest,
            storage,
            backup,
        })
    })
}

fn ensure_file_version_tx(tx: &Transaction<'_>, file: &ExtractFileMeta) -> Result<String> {
    if let Some(version_id) = tx
        .prepare_cached(
            "SELECT version_id FROM file_versions
             WHERE file_id=?1 ORDER BY created_at DESC LIMIT 1",
        )?
        .query_row([&file.id], |r| r.get::<_, String>(0))
        .optional()?
    {
        return Ok(version_id);
    }
    let version_id = format!("ver_{}", Uuid::new_v4().simple());
    let blob_key = format!("attachments/{}", file.id);
    tx.execute(
        "INSERT INTO file_versions(
            version_id, file_id, parent_version_id, blob_key,
            size_bytes, mime, digest, created_by, created_at
         ) VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            version_id,
            file.id,
            blob_key,
            file.size as i64,
            file.mime,
            file.digest,
            file.owner_id,
            storage::now(),
        ],
    )?;
    Ok(version_id)
}

fn upsert_derivative_cache(
    caller: &Caller,
    file: &ExtractFileMeta,
    kind: &str,
    processor: &str,
    options_hash: &str,
    extracted_text: String,
) -> Result<(CachedDerivative, bool)> {
    caller.transaction(TransactionBehavior::Immediate, |tx| {
        let version_id = ensure_file_version_tx(tx, file)?;
        if let Some((derivative_id, output_text)) = tx
            .prepare_cached(
                "SELECT derivative_id, COALESCE(output_text, '')
                 FROM file_derivatives
                 WHERE version_id=?1 AND processor_id=?2 AND processor_version='1'
                   AND options_hash=?3 AND output_kind=?4 AND status='ready'",
            )?
            .query_row(
                params![version_id, processor, options_hash, kind],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        {
            return Ok((
                CachedDerivative {
                    derivative_id,
                    version_id,
                    processor_id: processor.to_owned(),
                    output_text,
                },
                true,
            ));
        }

        let derivative_id = format!("drv_{}", Uuid::new_v4().simple());
        let text_digest = hex::encode(Sha256::digest(extracted_text.as_bytes()));
        let source_digest = if file.digest.is_empty() {
            text_digest
        } else {
            file.digest.clone()
        };
        tx.execute(
            "INSERT INTO file_derivatives(
                derivative_id, version_id, source_digest, processor_id, processor_version,
                options_hash, output_kind, output_text, output_file_id, status, error_code, created_at
             ) VALUES (?1, ?2, ?3, ?4, '1', ?5, ?6, ?7, NULL, 'ready', NULL, ?8)",
            params![
                derivative_id,
                version_id,
                source_digest,
                processor,
                options_hash,
                kind,
                extracted_text,
                storage::now(),
            ],
        )?;
        Ok((
            CachedDerivative {
                derivative_id,
                version_id,
                processor_id: processor.to_owned(),
                output_text: extracted_text,
            },
            false,
        ))
    })
}

fn find_cached_derivative(
    caller: &Caller,
    file_id: &str,
    kind: &str,
    processor: Option<&str>,
    options_hash: Option<&str>,
) -> Result<(Option<String>, Option<CachedDerivative>)> {
    caller.transaction(TransactionBehavior::Deferred, |tx| {
        let latest_version: Option<String> = tx
            .prepare_cached(
                "SELECT version_id FROM file_versions
                 WHERE file_id=?1 ORDER BY created_at DESC LIMIT 1",
            )?
            .query_row([file_id], |r| r.get(0))
            .optional()?;
        let found: Option<CachedDerivative> = match (processor, options_hash) {
            (Some(proc_id), Some(opt_hash)) => tx
                .prepare_cached(
                    "SELECT d.derivative_id, d.version_id, d.processor_id, d.output_text
                     FROM file_derivatives d
                     JOIN file_versions v ON v.version_id = d.version_id
                     WHERE v.file_id=?1 AND d.output_kind=?2 AND d.status='ready'
                       AND d.output_text IS NOT NULL
                       AND d.processor_id=?3 AND d.options_hash=?4
                     ORDER BY d.created_at DESC LIMIT 1",
                )?
                .query_row(params![file_id, kind, proc_id, opt_hash], |r| {
                    Ok(CachedDerivative {
                        derivative_id: r.get(0)?,
                        version_id: r.get(1)?,
                        processor_id: r.get(2)?,
                        output_text: r.get(3)?,
                    })
                })
                .optional()?,
            (Some(proc_id), None) => tx
                .prepare_cached(
                    "SELECT d.derivative_id, d.version_id, d.processor_id, d.output_text
                     FROM file_derivatives d
                     JOIN file_versions v ON v.version_id = d.version_id
                     WHERE v.file_id=?1 AND d.output_kind=?2 AND d.status='ready'
                       AND d.output_text IS NOT NULL
                       AND d.processor_id=?3
                     ORDER BY d.created_at DESC LIMIT 1",
                )?
                .query_row(params![file_id, kind, proc_id], |r| {
                    Ok(CachedDerivative {
                        derivative_id: r.get(0)?,
                        version_id: r.get(1)?,
                        processor_id: r.get(2)?,
                        output_text: r.get(3)?,
                    })
                })
                .optional()?,
            _ => tx
                .prepare_cached(
                    "SELECT d.derivative_id, d.version_id, d.processor_id, d.output_text
                     FROM file_derivatives d
                     JOIN file_versions v ON v.version_id = d.version_id
                     WHERE v.file_id=?1 AND d.output_kind=?2 AND d.status='ready'
                       AND d.output_text IS NOT NULL
                     ORDER BY d.created_at DESC LIMIT 1",
                )?
                .query_row(params![file_id, kind], |r| {
                    Ok(CachedDerivative {
                        derivative_id: r.get(0)?,
                        version_id: r.get(1)?,
                        processor_id: r.get(2)?,
                        output_text: r.get(3)?,
                    })
                })
                .optional()?,
        };
        Ok((latest_version, found))
    })
}

fn format_extract_ready_response(
    file_id: &str,
    kind: &str,
    cached: bool,
    drv: &CachedDerivative,
    max_chars: usize,
) -> Value {
    let char_count = drv.output_text.chars().count();
    let byte_size = drv.output_text.len();
    let sha256 = hex::encode(Sha256::digest(drv.output_text.as_bytes()));
    let excerpt = bounded_excerpt(&drv.output_text, max_chars);
    json!({
        "fileId": file_id,
        "versionId": drv.version_id,
        "derivativeId": drv.derivative_id,
        "kind": kind,
        "status": "ready",
        "cached": cached,
        "excerpt": excerpt,
        "charCount": char_count,
        "byteSize": byte_size,
        "sha256": sha256,
        "processor": drv.processor_id,
    })
}

async fn read_bounded_text_bytes(
    storage: &Arc<dyn StoragePort>,
    caller: &Caller,
    file: &ExtractFileMeta,
) -> Result<Vec<u8>> {
    let read_len = file.size.min(MAX_INLINE_EXTRACT_BYTES as u64);
    if file.storage != "sqlite" {
        let range = if read_len < file.size {
            Some(0..read_len)
        } else {
            None
        };
        match storage
            .open_read_range(&file.id, file.size, &file.digest, range)
            .await
        {
            Ok(mut stream) => {
                let mut out = Vec::with_capacity(read_len as usize);
                while let Some(chunk) = stream.next().await {
                    let chunk = chunk?;
                    out.extend_from_slice(&chunk);
                    if out.len() >= MAX_INLINE_EXTRACT_BYTES {
                        out.truncate(MAX_INLINE_EXTRACT_BYTES);
                        break;
                    }
                }
                return Ok(out);
            }
            Err(_) if file.backup => {}
            Err(err) => return Err(err),
        }
    }
    if !file.backup {
        return Err(CORRUPT.into());
    }
    let state = caller.state.clone();
    let id = file.id.clone();
    let storage_key = storage.storage_key().to_owned();
    spawn_blocking(move || -> Result<Vec<u8>> {
        let db = state.read_connection()?;
        let mut data = storage::original(&db, &id, &storage_key)?;
        if data.len() > MAX_INLINE_EXTRACT_BYTES {
            data.truncate(MAX_INLINE_EXTRACT_BYTES);
        }
        Ok(data)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)?
}

fn decode_bounded_utf8(bytes: &[u8]) -> Result<String> {
    match std::str::from_utf8(bytes) {
        Ok(s) => Ok(s.to_owned()),
        Err(err) if err.error_len().is_none() && err.valid_up_to() > 0 => {
            Ok(std::str::from_utf8(&bytes[..err.valid_up_to()])
                .map_err(|_| CORRUPT)?
                .to_owned())
        }
        Err(_) => Err(ApiError(StatusCode::BAD_REQUEST, "文本文件不是有效的 UTF-8 编码。").into()),
    }
}

/// `POST /api/files/{id}/extract`
async fn extract_file(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(files): Extension<Arc<Files>>,
    AxumPath(id): AxumPath<String>,
    body: Bytes,
) -> Result<Json<Value>> {
    let Extension(auth_session) = session.ok_or(UNAUTHORIZED)?;
    let caller = Caller::new(state, auth_session, user)?;

    let req: ExtractFileRequest = if body.iter().all(|b| b.is_ascii_whitespace()) {
        ExtractFileRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "提取请求 JSON 格式无效。"))?
    };

    let kind = req.kind.as_deref().unwrap_or("text").trim().to_owned();
    if !matches!(kind.as_str(), "text" | "transcript" | "ocr" | "summary") {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "kind 仅支持 text、transcript、ocr 或 summary。",
        )
        .into());
    }
    let max_chars = req
        .max_chars
        .unwrap_or(DEFAULT_EXTRACT_EXCERPT_CHARS)
        .clamp(1, HARD_EXTRACT_EXCERPT_CHARS);
    let requested_processor = req
        .processor
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if requested_processor.as_ref().is_some_and(|p| p.len() > 64) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "processor 长度不能超过 64。").into());
    }
    let requested_options_hash = req
        .options_hash
        .as_deref()
        .map(str::trim)
        .map(str::to_owned);
    if requested_options_hash
        .as_ref()
        .is_some_and(|h| h.len() > 128)
    {
        return Err(ApiError(StatusCode::BAD_REQUEST, "optionsHash 长度不能超过 128。").into());
    }

    let storage_key = files.storage.storage_key().to_owned();
    let file = {
        let caller_c = caller.clone();
        let id_c = id.clone();
        spawn_blocking(move || authorize_for_extract(&caller_c, &id_c, &storage_key))
            .await
            .map_err(|_| INTERNAL_ERROR)??
    };

    let supplied_text: Option<String> = match (&req.text, &req.pages) {
        (Some(t), _) if !t.is_empty() => Some(t.clone()),
        (_, Some(pages)) if !pages.is_empty() => {
            let joined = pages
                .iter()
                .map(|p| format!("--- Page {} ---\n{}", p.page, p.text))
                .collect::<Vec<_>>()
                .join("\n\n");
            Some(joined)
        }
        (Some(t), _) => Some(t.clone()),
        _ => None,
    };

    // Case 1: Caller supplied client-extracted text/pages (PDF.js / Office worker / TinyASR).
    if let Some(extracted) = supplied_text {
        if extracted.len() > MAX_SUPPLIED_EXTRACT_BYTES {
            return Err(ApiError(
                StatusCode::PAYLOAD_TOO_LARGE,
                "提交的提取文本超过 8 MiB 上限。",
            )
            .into());
        }
        let processor = requested_processor.unwrap_or_else(|| "client-extract".to_owned());
        let options_hash = requested_options_hash.unwrap_or_default();
        let (drv, cached) = {
            let caller_c = caller.clone();
            let file_c = file.clone();
            let kind_c = kind.clone();
            spawn_blocking(move || {
                upsert_derivative_cache(
                    &caller_c,
                    &file_c,
                    &kind_c,
                    &processor,
                    &options_hash,
                    extracted,
                )
            })
            .await
            .map_err(|_| INTERNAL_ERROR)??
        };
        return Ok(Json(format_extract_ready_response(
            &file.id, &kind, cached, &drv, max_chars,
        )));
    }

    // Case 2: No text supplied -> check cached file_derivatives first.
    let (latest_version, cached_hit) = {
        let caller_c = caller.clone();
        let id_c = file.id.clone();
        let kind_c = kind.clone();
        let proc_c = requested_processor.clone();
        let opt_c = requested_options_hash.clone();
        spawn_blocking(move || {
            find_cached_derivative(
                &caller_c,
                &id_c,
                &kind_c,
                proc_c.as_deref(),
                opt_c.as_deref(),
            )
        })
        .await
        .map_err(|_| INTERNAL_ERROR)??
    };
    if let Some(drv) = cached_hit {
        return Ok(Json(format_extract_ready_response(
            &file.id, &kind, true, &drv, max_chars,
        )));
    }

    // Case 3: Text-family MIME -> extract bounded UTF-8 text on the fly and cache it.
    if is_text_family_mime(&file.mime) {
        let raw_bytes = read_bounded_text_bytes(&files.storage, &caller, &file).await?;
        let text = decode_bounded_utf8(&raw_bytes)?;
        let processor = requested_processor.unwrap_or_else(|| "builtin-text".to_owned());
        let options_hash = requested_options_hash.unwrap_or_default();
        let (drv, cached) = {
            let caller_c = caller.clone();
            let file_c = file.clone();
            let kind_c = kind.clone();
            spawn_blocking(move || {
                upsert_derivative_cache(
                    &caller_c,
                    &file_c,
                    &kind_c,
                    &processor,
                    &options_hash,
                    text,
                )
            })
            .await
            .map_err(|_| INTERNAL_ERROR)??
        };
        return Ok(Json(format_extract_ready_response(
            &file.id, &kind, cached, &drv, max_chars,
        )));
    }

    // Case 4: Non-text MIME with no cached derivative -> return explicit honest status (never hallucinate).
    if is_client_extractable_mime(&file.mime) {
        return Ok(Json(json!({
            "fileId": file.id,
            "versionId": latest_version,
            "kind": kind,
            "status": "NEEDS_CLIENT_EXTRACTION",
            "mime": file.mime,
            "cached": false,
            "message": "该格式尚未缓存提取文本，请通过客户端工作线程（PDF.js / Office / TinyASR）提取后回传缓存。",
        })));
    }

    Ok(Json(json!({
        "fileId": file.id,
        "versionId": latest_version,
        "kind": kind,
        "status": "UNSUPPORTED_FORMAT",
        "mime": file.mime,
        "cached": false,
        "message": "暂不支持直接提取该文件格式的内容。",
    })))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use axum::{
        body::{Body, Bytes, to_bytes},
        http::{Request, StatusCode, header},
    };
    use futures_util::stream;
    use rusqlite::Connection;
    use serde_json::Value;
    use tower::ServiceExt;

    use super::{
        routes_with_limits, routes_with_storage,
        storage::digest,
        storage_port::{LocalFsStorage, StoragePort},
        transfer::Transfers,
    };
    use crate::{AuthSession, Snapshot, User, VerifiedIdentity, migrations};

    fn setup_db() -> (tempfile::TempDir, Snapshot, String) {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("app.sqlite");
        let instance_id = migrations::initialize_with_options(
            &db_path,
            migrations::InitOptions {
                production: false,
                seed_demo: false,
                bootstrap_file: None,
            },
        )
        .unwrap();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "INSERT INTO auth_user VALUES
                  ('u1','Alice','alice@example.test',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user');
                 INSERT INTO auth_session VALUES
                  ('s1','2099-01-01T00:00:00Z','t1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'u1');",
            )
            .unwrap();
        }
        let snapshot = Snapshot::writable(&db_path, false).unwrap();
        (dir, snapshot, instance_id)
    }

    fn auth_u1(instance_id: &str) -> (VerifiedIdentity, AuthSession, User) {
        (
            VerifiedIdentity {
                instance_id: instance_id.into(),
                user_id: "u1".into(),
            },
            AuthSession {
                instance_id: instance_id.into(),
                user_id: "u1".into(),
                session_id: "s1".into(),
                expires_at: "2099-01-01T00:00:00Z".into(),
                role: "user".into(),
            },
            User {
                id: "u1".into(),
                name: "Alice".into(),
                email: "alice@example.test".into(),
                role: "user".into(),
            },
        )
    }

    fn multipart_request(
        boundary: &str,
        filename: &str,
        payload: &[u8],
        auth: &(VerifiedIdentity, AuthSession, User),
        chunk_size: usize,
    ) -> Request<Body> {
        let mut wire = Vec::new();
        wire.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
            )
            .as_bytes(),
        );
        wire.extend_from_slice(payload);
        wire.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

        let chunks: Vec<Result<Bytes, std::io::Error>> = wire
            .chunks(chunk_size)
            .map(|c| Ok(Bytes::copy_from_slice(c)))
            .collect();
        Request::post("/api/files")
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .extension(auth.0.clone())
            .extension(auth.1.clone())
            .extension(auth.2.clone())
            .body(Body::from_stream(stream::iter(chunks)))
            .unwrap()
    }

    fn build_mp4_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let len = (8 + body.len()) as u32;
        let mut out = Vec::with_capacity(len as usize);
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }

    fn build_mp4(handler: &[u8; 4], mdat_len: usize, moov_at_end: bool) -> Vec<u8> {
        let ftyp = build_mp4_box(b"ftyp", b"M4A \x00\x00\x00\x00M4A isom");
        let mut hdlr_body = vec![0u8; 12];
        hdlr_body[8..12].copy_from_slice(handler);
        let hdlr = build_mp4_box(b"hdlr", &hdlr_body);
        let mdia = build_mp4_box(b"mdia", &hdlr);
        let trak = build_mp4_box(b"trak", &mdia);
        let moov = build_mp4_box(b"moov", &trak);
        let mdat = build_mp4_box(b"mdat", &vec![0xAB; mdat_len]);
        let mut out = Vec::new();
        out.extend_from_slice(&ftyp);
        if moov_at_end {
            out.extend_from_slice(&mdat);
            out.extend_from_slice(&moov);
        } else {
            out.extend_from_slice(&moov);
            out.extend_from_slice(&mdat);
        }
        out
    }

    #[tokio::test]
    async fn local_streaming_upload_sha256_range_200_206_416_and_strict_mime() {
        let (dir, snapshot, instance_id) = setup_db();
        let storage: Arc<dyn StoragePort> = Arc::new(LocalFsStorage::new(dir.path().join("files")));
        assert!(storage.capabilities().streaming_upload);
        assert!(storage.capabilities().streaming_download);
        assert!(storage.capabilities().range_reads);

        let app = routes_with_storage(storage).with_state(snapshot.clone());
        let auth = auth_u1(&instance_id);

        // 1. Multi-chunk (>128 KiB) UTF-8 upload with Chinese characters split across tiny chunks.
        let text = "柔焦花园与流式网关验证—".repeat(8000);
        let payload = text.as_bytes();
        assert!(payload.len() > 150 * 1024);
        let expected_digest = digest(payload);

        let resp = app
            .clone()
            .oneshot(multipart_request("B1", "notes.txt", payload, &auth, 4093))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let meta: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), 8192).await.unwrap()).unwrap();
        let file_id = meta["id"].as_str().unwrap().to_owned();
        assert_eq!(meta["size"], payload.len() as u64);
        assert_eq!(meta["mime"], "text/plain");

        // Verify exact incremental SHA-256 stored in SQLite and zero leftover .staging files.
        let stored_digest: String = snapshot
            .read_connection()
            .unwrap()
            .query_row(
                "SELECT digest FROM files_attachments WHERE id=?1",
                [&file_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored_digest, expected_digest);
        let staging_leftovers = std::fs::read_dir(dir.path().join("files").join(".staging"))
            .unwrap()
            .count();
        assert_eq!(staging_leftovers, 0);

        // 2. Full 200 streaming GET with ETag & headers.
        let get_resp = app
            .clone()
            .oneshot(
                Request::get(format!("/api/files/{file_id}"))
                    .extension(auth.0.clone())
                    .extension(auth.1.clone())
                    .extension(auth.2.clone())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(get_resp.status(), StatusCode::OK);
        assert_eq!(
            get_resp.headers()[header::ETAG],
            format!("\"{expected_digest}\"")
        );
        assert_eq!(
            get_resp.headers()[header::CONTENT_LENGTH],
            payload.len().to_string()
        );
        let downloaded = to_bytes(get_resp.into_body(), payload.len() + 1024)
            .await
            .unwrap();
        assert_eq!(downloaded.as_ref(), payload);

        // 3. 206 Partial Content across >64 KiB boundary.
        let range_start = 70_000usize;
        let range_end = 140_000usize;
        let range_resp = app
            .clone()
            .oneshot(
                Request::get(format!("/api/files/{file_id}"))
                    .header(header::RANGE, format!("bytes={range_start}-{range_end}"))
                    .extension(auth.0.clone())
                    .extension(auth.1.clone())
                    .extension(auth.2.clone())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            range_resp.headers()[header::CONTENT_RANGE],
            format!("bytes {range_start}-{range_end}/{}", payload.len())
        );
        let slice = to_bytes(range_resp.into_body(), 100_000).await.unwrap();
        assert_eq!(slice.as_ref(), &payload[range_start..=range_end]);

        // 4. 416 Range Not Satisfiable.
        let bad_range = app
            .clone()
            .oneshot(
                Request::get(format!("/api/files/{file_id}"))
                    .header(header::RANGE, "bytes=99999999-999999999")
                    .extension(auth.0.clone())
                    .extension(auth.1.clone())
                    .extension(auth.2.clone())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_range.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(
            bad_range.headers()[header::CONTENT_RANGE],
            format!("bytes */{}", payload.len())
        );

        // 5. Strict MIME validation: reject video MP4, reject NUL past 64 KiB in .txt, accept M4A with tail moov.
        let video_mp4 = build_mp4(b"vide", 1024, false);
        let rej_vid = app
            .clone()
            .oneshot(multipart_request("B2", "clip.mp4", &video_mp4, &auth, 1024))
            .await
            .unwrap();
        assert_eq!(rej_vid.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

        let mut nul_late_txt = vec![b'a'; 70_000];
        nul_late_txt.push(0);
        let rej_nul = app
            .clone()
            .oneshot(multipart_request(
                "B3",
                "late.txt",
                &nul_late_txt,
                &auth,
                16_384,
            ))
            .await
            .unwrap();
        assert_eq!(rej_nul.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

        let tail_moov_m4a = build_mp4(b"soun", 80_000, true);
        let ok_m4a = app
            .clone()
            .oneshot(multipart_request(
                "B4",
                "voice.m4a",
                &tail_moov_m4a,
                &auth,
                16_384,
            ))
            .await
            .unwrap();
        assert_eq!(ok_m4a.status(), StatusCode::OK);
        let m4a_meta: Value =
            serde_json::from_slice(&to_bytes(ok_m4a.into_body(), 8192).await.unwrap()).unwrap();
        assert_eq!(m4a_meta["mime"], "audio/mp4");
    }

    #[tokio::test]
    async fn legacy_sqlite_blob_fallback_works_for_sqlite_and_missing_local_file() {
        let (dir, snapshot, instance_id) = setup_db();
        let storage: Arc<dyn StoragePort> = Arc::new(LocalFsStorage::new(dir.path().join("files")));
        let app = routes_with_storage(storage).with_state(snapshot.clone());
        let auth = auth_u1(&instance_id);

        let blob = b"legacy sqlite payload 0123456789";
        let blob_digest = digest(blob);
        {
            let db = snapshot.write_connection().unwrap();
            db.execute(
                "INSERT INTO files_attachments(id,owner_id,name,mime,size,data,created_at,storage,digest,state,due_at)
                 VALUES('legacy-sql','u1','old.txt','text/plain',?1,?2,1,'sqlite','', 'ready', 0)",
                rusqlite::params![blob.len() as i64, blob.as_slice()],
            )
            .unwrap();
            // Migrated row whose local file was removed on disk, but SQLite recovery BLOB remains.
            db.execute(
                "INSERT INTO files_attachments(id,owner_id,name,mime,size,data,created_at,storage,digest,state,due_at)
                 VALUES('legacy-backup','u1','bak.txt','text/plain',?1,?2,1,'local',?3,'ready',NULL)",
                rusqlite::params![blob.len() as i64, blob.as_slice(), blob_digest],
            )
            .unwrap();
        }

        for id in ["legacy-sql", "legacy-backup"] {
            let resp = app
                .clone()
                .oneshot(
                    Request::get(format!("/api/files/{id}"))
                        .header(header::RANGE, "bytes=7-12")
                        .extension(auth.0.clone())
                        .extension(auth.1.clone())
                        .extension(auth.2.clone())
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
            let bytes = to_bytes(resp.into_body(), 1024).await.unwrap();
            assert_eq!(bytes.as_ref(), b"sqlite");
        }
    }

    #[tokio::test]
    async fn large_bounded_download_is_not_blocked_upfront_while_exhausted_account_gets_429() {
        let (dir, snapshot, instance_id) = setup_db();
        let storage: Arc<dyn StoragePort> = Arc::new(LocalFsStorage::new(dir.path().join("files")));
        // Tight 4096-byte sliding download window: a 10 KiB file must NOT be falsely rejected upfront!
        let app = routes_with_limits(
            storage,
            Transfers::new(3, 32, 8 * 1024 * 1024),
            Transfers::new(2, 10, 4096),
        )
        .with_state(snapshot.clone());
        let auth = auth_u1(&instance_id);

        let payload = vec![b'A'; 10_000];
        let upload = app
            .clone()
            .oneshot(multipart_request("BLIM", "big.txt", &payload, &auth, 4096))
            .await
            .unwrap();
        assert_eq!(upload.status(), StatusCode::OK);
        let meta: Value =
            serde_json::from_slice(&to_bytes(upload.into_body(), 8192).await.unwrap()).unwrap();
        let file_id = meta["id"].as_str().unwrap().to_owned();

        // Starting the download returns 200 OK (NOT upfront 429) and streams the first chunk.
        let resp = app
            .clone()
            .oneshot(
                Request::get(format!("/api/files/{file_id}"))
                    .extension(auth.0.clone())
                    .extension(auth.1.clone())
                    .extension(auth.2.clone())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // Read the first chunk (which bills >4096 bytes into the sliding window), then drop body.
        use futures_util::StreamExt;
        let mut body_stream = resp.into_body().into_data_stream();
        let first_chunk = body_stream.next().await.unwrap().unwrap();
        assert!(!first_chunk.is_empty());
        drop(body_stream);

        // Now that the account's sliding byte budget is exhausted, a subsequent download gets 429 + Retry-After.
        let throttled = app
            .oneshot(
                Request::get(format!("/api/files/{file_id}"))
                    .extension(auth.0)
                    .extension(auth.1)
                    .extension(auth.2)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(throttled.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(throttled.headers().contains_key(header::RETRY_AFTER));
    }

    fn add_user_u2(
        snapshot: &Snapshot,
        instance_id: &str,
    ) -> (VerifiedIdentity, AuthSession, User) {
        {
            let db = snapshot.write_connection().unwrap();
            db.execute_batch(
                "INSERT INTO auth_user VALUES
                  ('u2','Bob','bob@example.test',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user');
                 INSERT INTO auth_session VALUES
                  ('s2','2099-01-01T00:00:00Z','t2','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'u2');",
            )
            .unwrap();
        }
        (
            VerifiedIdentity {
                instance_id: instance_id.into(),
                user_id: "u2".into(),
            },
            AuthSession {
                instance_id: instance_id.into(),
                user_id: "u2".into(),
                session_id: "s2".into(),
                expires_at: "2099-01-01T00:00:00Z".into(),
                role: "user".into(),
            },
            User {
                id: "u2".into(),
                name: "Bob".into(),
                email: "bob@example.test".into(),
                role: "user".into(),
            },
        )
    }

    fn authed_json_req(
        method: &str,
        uri: &str,
        auth: &(VerifiedIdentity, AuthSession, User),
        payload: Option<Value>,
    ) -> Request<Body> {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .extension(auth.0.clone())
            .extension(auth.1.clone())
            .extension(auth.2.clone());
        let body = match payload {
            Some(v) => {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        builder.body(body).unwrap()
    }

    #[tokio::test]
    async fn resumable_chunked_upload_init_chunk_resume_complete_abort_sha_mismatch_and_cleanup() {
        let (dir, snapshot, instance_id) = setup_db();
        let storage: Arc<dyn StoragePort> = Arc::new(LocalFsStorage::new(dir.path().join("files")));
        let app = routes_with_storage(storage.clone()).with_state(snapshot.clone());
        let auth1 = auth_u1(&instance_id);
        let auth2 = add_user_u2(&snapshot, &instance_id);

        // 1. Validate init bounds: >1 GiB -> 413, >2048 chunks -> 400.
        let too_big = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                "/api/files/uploads/init",
                &auth1,
                Some(serde_json::json!({
                    "filename": "huge.txt",
                    "mime": "text/plain",
                    "totalBytes": 1_073_741_825u64
                })),
            ))
            .await
            .unwrap();
        assert_eq!(too_big.status(), StatusCode::PAYLOAD_TOO_LARGE);

        let too_many_chunks = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                "/api/files/uploads/init",
                &auth1,
                Some(serde_json::json!({
                    "filename": "many.txt",
                    "mime": "text/plain",
                    "totalBytes": 1_073_741_824u64,
                    "chunkSize": 262_144u64
                })),
            ))
            .await
            .unwrap();
        assert_eq!(too_many_chunks.status(), StatusCode::BAD_REQUEST);

        // 2. Full 3-chunk resumable upload (600 KiB UTF-8 text with chunkSize clamped to 256 KiB).
        let text = "断点续传流式分片测试—柔焦花园\n".repeat(16_000);
        let payload = text.as_bytes();
        assert!(payload.len() > 600 * 1024);
        let full_sha = digest(payload);

        let init_resp = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                "/api/files/uploads/init",
                &auth1,
                Some(serde_json::json!({
                    "filename": "handbook.txt",
                    "mime": "text/plain",
                    "totalBytes": payload.len(),
                    "chunkSize": 1024, // clamped up to 256 KiB
                    "expectedSha256": full_sha,
                })),
            ))
            .await
            .unwrap();
        assert_eq!(init_resp.status(), StatusCode::OK);
        let init_json: Value =
            serde_json::from_slice(&to_bytes(init_resp.into_body(), 8192).await.unwrap()).unwrap();
        let session_id = init_json["sessionId"].as_str().unwrap().to_owned();
        let chunk_size = init_json["chunkSize"].as_u64().unwrap() as usize;
        let total_chunks = init_json["totalChunks"].as_u64().unwrap() as usize;
        assert_eq!(chunk_size, 256 * 1024);
        assert_eq!(total_chunks, 3);
        assert_eq!(init_json["status"], "open");
        assert!(
            dir.path()
                .join("upload-sessions")
                .join(&session_id)
                .is_dir()
        );

        let chunks: Vec<&[u8]> = payload.chunks(chunk_size).collect();
        assert_eq!(chunks.len(), 3);

        // Upload chunk 0 and chunk 2 out of order; verify idempotent retry of chunk 0.
        for &(idx, data) in &[
            (0usize, chunks[0]),
            (2usize, chunks[2]),
            (0usize, chunks[0]),
        ] {
            let stream_parts: Vec<Result<Bytes, std::io::Error>> = data
                .chunks(16_384)
                .map(|c| Ok(Bytes::copy_from_slice(c)))
                .collect();
            let put_resp = app
                .clone()
                .oneshot(
                    Request::put(format!("/api/files/uploads/{session_id}/chunks/{idx}"))
                        .header(header::CONTENT_LENGTH, data.len())
                        .extension(auth1.0.clone())
                        .extension(auth1.1.clone())
                        .extension(auth1.2.clone())
                        .body(Body::from_stream(stream::iter(stream_parts)))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(put_resp.status(), StatusCode::OK);
            let put_json: Value =
                serde_json::from_slice(&to_bytes(put_resp.into_body(), 8192).await.unwrap())
                    .unwrap();
            assert_eq!(put_json["chunkIndex"], idx);
            assert_eq!(put_json["sizeBytes"], data.len());
            assert_eq!(put_json["sha256"], digest(data));
        }

        // Stranger u2 MUST be denied GET/PUT/complete/DELETE on u1's session.
        let denied_get = app
            .clone()
            .oneshot(authed_json_req(
                "GET",
                &format!("/api/files/uploads/{session_id}"),
                &auth2,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(denied_get.status(), StatusCode::FORBIDDEN);

        // Owner queries resume status -> sees uploadedChunks: [0, 2].
        let status_resp = app
            .clone()
            .oneshot(authed_json_req(
                "GET",
                &format!("/api/files/uploads/{session_id}"),
                &auth1,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(status_resp.status(), StatusCode::OK);
        let status_json: Value =
            serde_json::from_slice(&to_bytes(status_resp.into_body(), 8192).await.unwrap())
                .unwrap();
        assert_eq!(status_json["uploadedChunks"], serde_json::json!([0, 2]));
        assert_eq!(status_json["status"], "open");

        // Completing before chunk 1 is uploaded MUST return 400.
        let premature = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                &format!("/api/files/uploads/{session_id}/complete"),
                &auth1,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(premature.status(), StatusCode::BAD_REQUEST);

        // Wrong byte length for chunk 1 MUST return 400.
        let wrong_len = app
            .clone()
            .oneshot(
                Request::put(format!("/api/files/uploads/{session_id}/chunks/1"))
                    .extension(auth1.0.clone())
                    .extension(auth1.1.clone())
                    .extension(auth1.2.clone())
                    .body(Body::from(b"too-short".as_slice()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(wrong_len.status(), StatusCode::BAD_REQUEST);

        // Resume: upload chunk 1 cleanly, then complete!
        let put1 = app
            .clone()
            .oneshot(
                Request::put(format!("/api/files/uploads/{session_id}/chunks/1"))
                    .extension(auth1.0.clone())
                    .extension(auth1.1.clone())
                    .extension(auth1.2.clone())
                    .body(Body::from(chunks[1].to_vec()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(put1.status(), StatusCode::OK);

        let complete_resp = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                &format!("/api/files/uploads/{session_id}/complete"),
                &auth1,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(complete_resp.status(), StatusCode::OK);
        let comp: Value =
            serde_json::from_slice(&to_bytes(complete_resp.into_body(), 8192).await.unwrap())
                .unwrap();
        assert_eq!(comp["ok"], true);
        assert_eq!(comp["sessionId"], session_id);
        assert_eq!(comp["sha256"], full_sha);
        assert_eq!(comp["sizeBytes"], payload.len());
        assert_eq!(comp["mime"], "text/plain");
        let file_id = comp["fileId"].as_str().unwrap().to_owned();
        let version_id = comp["versionId"].as_str().unwrap().to_owned();

        // Verify temporary chunk staging directory was cleaned up!
        assert!(
            !dir.path()
                .join("upload-sessions")
                .join(&session_id)
                .exists()
        );

        // Verify atomic file_versions + upload_sessions persistence.
        {
            let db = snapshot.read_connection().unwrap();
            let (st, fid, vid): (String, String, String) = db
                .query_row(
                    "SELECT status, file_id, version_id FROM upload_sessions WHERE session_id=?1",
                    [&session_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert_eq!(st, "completed");
            assert_eq!(fid, file_id);
            assert_eq!(vid, version_id);

            let ver_digest: String = db
                .query_row(
                    "SELECT digest FROM file_versions WHERE version_id=?1 AND file_id=?2",
                    rusqlite::params![&version_id, &file_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(ver_digest, full_sha);
        }

        // Verify committed object downloads byte-for-byte via GET /api/files/{fileId}!
        let dl = app
            .clone()
            .oneshot(authed_json_req(
                "GET",
                &format!("/api/files/{file_id}"),
                &auth1,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(dl.status(), StatusCode::OK);
        let dl_bytes = to_bytes(dl.into_body(), payload.len() + 1024)
            .await
            .unwrap();
        assert_eq!(dl_bytes.as_ref(), payload);

        // 3. Expected SHA-256 mismatch on complete -> 400!
        let bad_sha_init = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                "/api/files/uploads/init",
                &auth1,
                Some(serde_json::json!({
                    "filename": "mismatch.txt",
                    "mime": "text/plain",
                    "totalBytes": 10,
                    "expectedSha256": "0".repeat(64),
                })),
            ))
            .await
            .unwrap();
        let bad_sid = serde_json::from_slice::<Value>(
            &to_bytes(bad_sha_init.into_body(), 4096).await.unwrap(),
        )
        .unwrap()["sessionId"]
            .as_str()
            .unwrap()
            .to_owned();
        let put_bad = app
            .clone()
            .oneshot(
                Request::put(format!("/api/files/uploads/{bad_sid}/chunks/0"))
                    .extension(auth1.0.clone())
                    .extension(auth1.1.clone())
                    .extension(auth1.2.clone())
                    .body(Body::from(b"0123456789".as_slice()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(put_bad.status(), StatusCode::OK);
        let comp_bad = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                &format!("/api/files/uploads/{bad_sid}/complete"),
                &auth1,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(comp_bad.status(), StatusCode::BAD_REQUEST);

        // 4. DELETE /api/files/uploads/{sessionId} aborts open session and cleans up staged chunks!
        let abort_resp = app
            .clone()
            .oneshot(authed_json_req(
                "DELETE",
                &format!("/api/files/uploads/{bad_sid}"),
                &auth1,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(abort_resp.status(), StatusCode::OK);
        assert!(!dir.path().join("upload-sessions").join(&bad_sid).exists());
        let after_abort = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                &format!("/api/files/uploads/{bad_sid}/complete"),
                &auth1,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(after_abort.status(), StatusCode::CONFLICT);

        // 5. cleanup_expired_sessions removes expired session dirs & marks 'expired'!
        let exp_init = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                "/api/files/uploads/init",
                &auth1,
                Some(serde_json::json!({
                    "filename": "stale.txt",
                    "mime": "text/plain",
                    "totalBytes": 5,
                })),
            ))
            .await
            .unwrap();
        let exp_sid =
            serde_json::from_slice::<Value>(&to_bytes(exp_init.into_body(), 4096).await.unwrap())
                .unwrap()["sessionId"]
                .as_str()
                .unwrap()
                .to_owned();
        let exp_dir = dir.path().join("upload-sessions").join(&exp_sid);
        assert!(exp_dir.is_dir());
        {
            let db = snapshot.write_connection().unwrap();
            db.execute(
                "UPDATE upload_sessions SET expires_at=1 WHERE session_id=?1",
                [&exp_sid],
            )
            .unwrap();
        }
        let cleaned = super::uploads::cleanup_expired_sessions(&snapshot, &storage, 100)
            .await
            .unwrap();
        assert_eq!(cleaned, 1);
        assert!(!exp_dir.exists());
    }

    #[tokio::test]
    async fn file_extract_api_enforces_acl_caches_derivatives_and_never_hallucinates() {
        let (dir, snapshot, instance_id) = setup_db();
        let storage: Arc<dyn StoragePort> = Arc::new(LocalFsStorage::new(dir.path().join("files")));
        let app = routes_with_storage(storage).with_state(snapshot.clone());
        let auth1 = auth_u1(&instance_id);
        let auth2 = add_user_u2(&snapshot, &instance_id);

        // 1. Upload a CSV text file -> first POST /extract extracts inline & caches; second hits cache!
        let csv = "name,plan\n林知夏,普拉提私教\n陈安然,季卡\n";
        let up_csv = app
            .clone()
            .oneshot(multipart_request(
                "ECSV",
                "members.csv",
                csv.as_bytes(),
                &auth1,
                1024,
            ))
            .await
            .unwrap();
        assert_eq!(up_csv.status(), StatusCode::OK);
        let csv_id =
            serde_json::from_slice::<Value>(&to_bytes(up_csv.into_body(), 4096).await.unwrap())
                .unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned();

        // Stranger u2 denied before attachment_access grant!
        let denied = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                &format!("/api/files/{csv_id}/extract"),
                &auth2,
                Some(serde_json::json!({})),
            ))
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::NOT_FOUND);

        // Owner extracts inline text (first call: cached=false)
        let ext1 = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                &format!("/api/files/{csv_id}/extract"),
                &auth1,
                Some(serde_json::json!({ "kind": "text", "maxChars": 120 })),
            ))
            .await
            .unwrap();
        assert_eq!(ext1.status(), StatusCode::OK);
        let e1: Value =
            serde_json::from_slice(&to_bytes(ext1.into_body(), 8192).await.unwrap()).unwrap();
        assert_eq!(e1["status"], "ready");
        assert_eq!(e1["cached"], false);
        assert!(e1["excerpt"].as_str().unwrap().contains("普拉提私教"));
        let drv1 = e1["derivativeId"].as_str().unwrap().to_owned();

        // Second call returns cached derivative (cached=true, identical derivativeId)
        let ext2 = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                &format!("/api/files/{csv_id}/extract"),
                &auth1,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(ext2.status(), StatusCode::OK);
        let e2: Value =
            serde_json::from_slice(&to_bytes(ext2.into_body(), 8192).await.unwrap()).unwrap();
        assert_eq!(e2["status"], "ready");
        assert_eq!(e2["cached"], true);
        assert_eq!(e2["derivativeId"], drv1);

        // 2. Upload a PDF file -> without client text returns NEEDS_CLIENT_EXTRACTION (never hallucinates!)
        let pdf_bytes = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n";
        let up_pdf = app
            .clone()
            .oneshot(multipart_request(
                "EPDF",
                "manual.pdf",
                pdf_bytes,
                &auth1,
                1024,
            ))
            .await
            .unwrap();
        assert_eq!(up_pdf.status(), StatusCode::OK);
        let pdf_id =
            serde_json::from_slice::<Value>(&to_bytes(up_pdf.into_body(), 4096).await.unwrap())
                .unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned();

        let needs_resp = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                &format!("/api/files/{pdf_id}/extract"),
                &auth1,
                Some(serde_json::json!({ "kind": "text" })),
            ))
            .await
            .unwrap();
        assert_eq!(needs_resp.status(), StatusCode::OK);
        let needs_json: Value =
            serde_json::from_slice(&to_bytes(needs_resp.into_body(), 8192).await.unwrap()).unwrap();
        assert_eq!(needs_json["status"], "NEEDS_CLIENT_EXTRACTION");
        assert_eq!(needs_json["mime"], "application/pdf");

        // Client worker submits extracted PDF pages -> idempotently cached!
        let submit_pdf = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                &format!("/api/files/{pdf_id}/extract"),
                &auth1,
                Some(serde_json::json!({
                    "kind": "text",
                    "processor": "pdfjs",
                    "optionsHash": "opt-v1",
                    "pages": [
                        { "page": 1, "text": "第一章：普拉提热身规范" },
                        { "page": 2, "text": "第二章：核心控制与呼吸" }
                    ]
                })),
            ))
            .await
            .unwrap();
        assert_eq!(submit_pdf.status(), StatusCode::OK);
        let sub_json: Value =
            serde_json::from_slice(&to_bytes(submit_pdf.into_body(), 8192).await.unwrap()).unwrap();
        assert_eq!(sub_json["status"], "ready");
        assert_eq!(sub_json["cached"], false);
        assert!(
            sub_json["excerpt"]
                .as_str()
                .unwrap()
                .contains("普拉提热身规范")
        );
        let pdf_drv = sub_json["derivativeId"].as_str().unwrap().to_owned();

        // Idempotent replay with same (version_id, kind, processor, options_hash) -> cached=true!
        let replay_pdf = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                &format!("/api/files/{pdf_id}/extract"),
                &auth1,
                Some(serde_json::json!({
                    "kind": "text",
                    "processor": "pdfjs",
                    "optionsHash": "opt-v1",
                    "pages": [{ "page": 1, "text": "第一章：普拉提热身规范" }]
                })),
            ))
            .await
            .unwrap();
        assert_eq!(replay_pdf.status(), StatusCode::OK);
        let rep_json: Value =
            serde_json::from_slice(&to_bytes(replay_pdf.into_body(), 8192).await.unwrap()).unwrap();
        assert_eq!(rep_json["cached"], true);
        assert_eq!(rep_json["derivativeId"], pdf_drv);

        // Grant shared attachment_access to u2 in a room -> u2 can now read the cached PDF derivative!
        {
            let db = snapshot.write_connection().unwrap();
            db.execute_batch(&format!(
                "INSERT INTO chat_rooms(id,kind,title,ownerId,updatedAt,lastSeq,closed) VALUES('r-ext','group','G','u1',1,1,0);
                 INSERT INTO chat_members(roomId,participantId,kind,startSeq,endSeq,readSeq) VALUES
                   ('r-ext','u1','human',1,NULL,0), ('r-ext','u2','human',1,NULL,0);
                 INSERT INTO chat_messages(id,conversationId,seq,senderId,sender,createdAt,text,status,mentions,attachments)
                   VALUES('m-ext','r-ext',1,'u1','{{}}',1,'doc','sent','[]','[{{\"id\":\"{pdf_id}\"}}]');
                 INSERT INTO attachment_access(attachment_id,user_id,room_id) VALUES('{pdf_id}','u2','r-ext');"
            ))
            .unwrap();
        }
        let shared_read = app
            .clone()
            .oneshot(authed_json_req(
                "POST",
                &format!("/api/files/{pdf_id}/extract"),
                &auth2,
                Some(serde_json::json!({ "kind": "text" })),
            ))
            .await
            .unwrap();
        assert_eq!(shared_read.status(), StatusCode::OK);
        let sr_json: Value =
            serde_json::from_slice(&to_bytes(shared_read.into_body(), 8192).await.unwrap())
                .unwrap();
        assert_eq!(sr_json["status"], "ready");
        assert_eq!(sr_json["cached"], true);
        assert_eq!(sr_json["derivativeId"], pdf_drv);
    }
}
