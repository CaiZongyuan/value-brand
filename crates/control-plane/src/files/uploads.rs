//! Resumable chunked uploads (`upload_sessions` + `upload_session_chunks`) for 100 MiB – 1 GiB files
//! safely bounded for 4C4G servers (Issue #8 M3/M4).
use std::{
    io,
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{
    Extension, Json,
    extract::{Path as AxumPath, Request, State},
    http::{StatusCode, header},
};
use futures_util::StreamExt;
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::{
    fs::{self, File, OpenOptions},
    io::{AsyncReadExt, AsyncWriteExt},
    task::spawn_blocking,
};
use uuid::Uuid;

use super::{
    CORRUPT, Caller, Files, Result, formats,
    storage::{RETRY, now},
    storage_port::{StagedObject, StoragePort, create_staging_file},
};
use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};

pub(super) const MIN_CHUNK_SIZE: u64 = 256 * 1024;
pub(super) const DEFAULT_CHUNK_SIZE: u64 = 4 * 1024 * 1024;
pub(super) const MAX_CHUNK_SIZE: u64 = 8 * 1024 * 1024;
pub(super) const MAX_UPLOAD_TOTAL_BYTES: u64 = 1_073_741_824;
pub(super) const MAX_UPLOAD_CHUNKS: u32 = 2048;
pub(super) const SESSION_TTL_MS: i64 = 24 * 3600 * 1000;
pub(super) const CHUNK_READ_BUFFER_BYTES: usize = 64 * 1024;
pub(super) const MAX_CONCURRENT_CHUNK_WRITES: usize = 8;
const LIFETIME_MS: i64 = 30 * 24 * 3600 * 1000;

const SESSION_NOT_FOUND: ApiError = ApiError(StatusCode::NOT_FOUND, "上传会话不存在。");
const SESSION_FORBIDDEN: ApiError = ApiError(StatusCode::FORBIDDEN, "无权访问该上传会话。");
const SESSION_NOT_OPEN: ApiError = ApiError(StatusCode::CONFLICT, "上传会话已完成或已取消。");
const SESSION_EXPIRED: ApiError = ApiError(StatusCode::GONE, "上传会话已过期，请重新发起上传。");

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InitUploadRequest {
    pub filename: String,
    pub mime: String,
    pub total_bytes: u64,
    #[serde(default)]
    pub chunk_size: Option<u64>,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub room_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InitUploadResponse {
    pub session_id: String,
    pub chunk_size: u64,
    pub total_chunks: u32,
    pub expires_at: i64,
    pub status: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UploadChunkResponse {
    pub session_id: String,
    pub chunk_index: u32,
    pub size_bytes: u64,
    pub sha256: String,
    pub uploaded_count: u32,
    pub total_chunks: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UploadSessionStatusResponse {
    pub session_id: String,
    pub filename: String,
    pub declared_mime: String,
    pub total_bytes: u64,
    pub chunk_size: u64,
    pub total_chunks: u32,
    pub status: String,
    pub uploaded_chunks: Vec<u32>,
    pub file_id: Option<String>,
    pub version_id: Option<String>,
    pub expires_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CompleteUploadResponse {
    pub ok: bool,
    pub session_id: String,
    pub file_id: String,
    pub version_id: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub mime: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AbortUploadResponse {
    pub ok: bool,
    pub session_id: String,
    pub status: &'static str,
}

fn valid_session_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn normalize_sha256(raw: Option<&str>) -> Result<Option<String>> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "expectedSha256 必须是 64 位十六进制 SHA-256 摘要。",
        )
        .into());
    }
    Ok(Some(s.to_ascii_lowercase()))
}

pub(crate) fn upload_sessions_root(state: &Snapshot, storage: &Arc<dyn StoragePort>) -> PathBuf {
    if let Some(parent) = state
        .db
        .path()
        .and_then(|p| p.parent())
        .filter(|p| !p.as_os_str().is_empty())
    {
        return parent.join("upload-sessions");
    }
    storage
        .staging_dir()
        .parent()
        .and_then(|p| p.parent())
        .unwrap_or_else(|| storage.staging_dir())
        .join("upload-sessions")
}

fn session_dir_path(state: &Snapshot, storage: &Arc<dyn StoragePort>, session_id: &str) -> PathBuf {
    upload_sessions_root(state, storage).join(session_id)
}

async fn ensure_dir_0700(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        builder.mode(0o700);
    }
    builder.recursive(true).create(dir).await
}

async fn create_temp_chunk_file(session_dir: &Path, chunk_index: u32) -> io::Result<(PathBuf, File)> {
    ensure_dir_0700(session_dir).await?;
    let path = session_dir.join(format!("chunk_{chunk_index:06}.{}.tmp", Uuid::new_v4().simple()));
    let mut opts = OpenOptions::new();
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let file = opts.create_new(true).write(true).open(&path).await?;
    Ok((path, file))
}

fn expected_chunk_bytes(total_bytes: u64, chunk_size: u64, total_chunks: u32, index: u32) -> u64 {
    if index + 1 < total_chunks {
        chunk_size
    } else {
        total_bytes.saturating_sub(u64::from(index) * chunk_size)
    }
}

/// `POST /api/files/uploads/init`
pub(super) async fn init_upload(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(files): Extension<Arc<Files>>,
    Json(req): Json<InitUploadRequest>,
) -> Result<Json<InitUploadResponse>> {
    let Extension(auth_session) = session.ok_or(UNAUTHORIZED)?;
    let caller = Caller::new(state.clone(), auth_session, user)?;

    let filename = formats::filename(&req.filename)?;
    let declared_mime = req.mime.trim().to_owned();
    if declared_mime.is_empty()
        || declared_mime.len() > 256
        || declared_mime.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(ApiError(StatusCode::BAD_REQUEST, "请提供有效的 MIME 类型。").into());
    }
    if req.total_bytes == 0 {
        return Err(ApiError(StatusCode::BAD_REQUEST, "文件大小必须大于 0 字节。").into());
    }
    if req.total_bytes > MAX_UPLOAD_TOTAL_BYTES {
        return Err(ApiError(
            StatusCode::PAYLOAD_TOO_LARGE,
            "单文件断点续传上限为 1 GiB。",
        )
        .into());
    }

    let chunk_size = req
        .chunk_size
        .unwrap_or(DEFAULT_CHUNK_SIZE)
        .clamp(MIN_CHUNK_SIZE, MAX_CHUNK_SIZE);
    let total_chunks_u64 = req.total_bytes.div_ceil(chunk_size);
    if total_chunks_u64 == 0 || total_chunks_u64 > u64::from(MAX_UPLOAD_CHUNKS) {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "分片数量超过上限（最多 2048 片），请增大 chunkSize。",
        )
        .into());
    }
    let total_chunks = total_chunks_u64 as u32;
    let expected_sha256 = normalize_sha256(req.expected_sha256.as_deref())?;
    let room_id = req
        .room_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if room_id.as_ref().is_some_and(|r| r.len() > 128) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "roomId 过长。").into());
    }

    let session_id = format!("upl_{}", Uuid::new_v4().simple());
    let session_dir = session_dir_path(&state, &files.storage, &session_id);
    ensure_dir_0700(&session_dir).await?;

    let created_at = now();
    let expires_at = created_at + SESSION_TTL_MS;
    let session_id_c = session_id.clone();
    let total_bytes = req.total_bytes;

    let insert_res = spawn_blocking(move || -> Result<()> {
        caller.transaction(TransactionBehavior::Immediate, |tx| {
            tx.execute(
                "INSERT INTO upload_sessions(
                    session_id, owner_id, room_id, filename, declared_mime,
                    total_bytes, chunk_size, total_chunks, expected_sha256,
                    status, file_id, version_id, expires_at, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'open', NULL, NULL, ?10, ?11, ?11)",
                params![
                    session_id_c,
                    caller.session.user_id,
                    room_id,
                    filename,
                    declared_mime,
                    total_bytes as i64,
                    chunk_size as i64,
                    total_chunks as i64,
                    expected_sha256,
                    expires_at,
                    created_at,
                ],
            )?;
            Ok(())
        })
    })
    .await
    .map_err(|_| INTERNAL_ERROR)?;

    if let Err(err) = insert_res {
        let _ = fs::remove_dir_all(&session_dir).await;
        return Err(err);
    }

    Ok(Json(InitUploadResponse {
        session_id,
        chunk_size,
        total_chunks,
        expires_at,
        status: "open",
    }))
}

/// `PUT /api/files/uploads/{sessionId}/chunks/{index}`
/// Streams the HTTP body directly to a `0o600` temp file under a global concurrency semaphore
/// with bounded 64 KiB write slices and NEVER holds a SQLite write lock across network reads.
pub(super) async fn upload_chunk(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(files): Extension<Arc<Files>>,
    AxumPath((session_id, chunk_index)): AxumPath<(String, u32)>,
    request: Request,
) -> Result<Json<UploadChunkResponse>> {
    let Extension(auth_session) = session.ok_or(UNAUTHORIZED)?;
    let caller = Caller::new(state.clone(), auth_session, user)?;
    if !valid_session_id(&session_id) {
        return Err(SESSION_NOT_FOUND.into());
    }

    // Phase 1: Short deferred read to validate ownership, status, expiry, and chunk bounds.
    // SQLite connection is dropped completely before reading any network bytes.
    let (total_bytes, chunk_size, total_chunks) = {
        let caller_c = caller.clone();
        let sid_c = session_id.clone();
        spawn_blocking(move || -> Result<(u64, u64, u32)> {
            caller_c.transaction(TransactionBehavior::Deferred, |tx| {
                let row: Option<(String, i64, i64, i64, String, i64)> = tx
                    .query_row(
                        "SELECT owner_id, total_bytes, chunk_size, total_chunks, status, expires_at
                         FROM upload_sessions WHERE session_id=?1",
                        [&sid_c],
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
                let Some((owner_id, total, csize, tchunks, status, expires_at)) = row else {
                    return Err(SESSION_NOT_FOUND.into());
                };
                if owner_id != caller_c.session.user_id {
                    return Err(SESSION_FORBIDDEN.into());
                }
                if status != "open" {
                    return Err(SESSION_NOT_OPEN.into());
                }
                if expires_at <= now() {
                    return Err(SESSION_EXPIRED.into());
                }
                let total_u = u64::try_from(total).map_err(|_| CORRUPT)?;
                let csize_u = u64::try_from(csize).map_err(|_| CORRUPT)?;
                let tchunks_u = u32::try_from(tchunks).map_err(|_| CORRUPT)?;
                if chunk_index >= tchunks_u {
                    return Err(ApiError(
                        StatusCode::BAD_REQUEST,
                        "chunkIndex 超出该上传会话的分片范围。",
                    )
                    .into());
                }
                Ok((total_u, csize_u, tchunks_u))
            })
        })
        .await
        .map_err(|_| INTERNAL_ERROR)??
    };

    let expected_len = expected_chunk_bytes(total_bytes, chunk_size, total_chunks, chunk_index);
    if let Some(cl) = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        && cl != expected_len
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "分片 Content-Length 与预期字节数不符。",
        )
        .into());
    }

    let expected_chunk_sha = request
        .headers()
        .get("x-chunk-sha256")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let expected_chunk_sha = normalize_sha256(expected_chunk_sha.as_deref())?;

    // Phase 2: Acquire bounded global chunk-write semaphore and stream body directly to disk.
    let permit = files
        .chunk_writes
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| INTERNAL_ERROR)?;

    let session_dir = session_dir_path(&state, &files.storage, &session_id);
    let final_path = session_dir.join(format!("chunk_{chunk_index:06}.part"));
    let (tmp_path, mut file) = create_temp_chunk_file(&session_dir, chunk_index).await?;

    let stream_res: Result<(u64, String)> = async {
        let mut body_stream = request.into_body().into_data_stream();
        let mut hasher = Sha256::new();
        let mut written = 0u64;
        while let Some(frame) = body_stream.next().await {
            let bytes = frame.map_err(|_| {
                ApiError(StatusCode::BAD_REQUEST, "读取分片数据流失败，请重试。")
            })?;
            if bytes.is_empty() {
                continue;
            }
            for slice in bytes.chunks(CHUNK_READ_BUFFER_BYTES) {
                let next_written = written
                    .checked_add(slice.len() as u64)
                    .ok_or(CORRUPT)?;
                if next_written > expected_len {
                    return Err(ApiError(
                        StatusCode::BAD_REQUEST,
                        "分片大小超出预期字节范围。",
                    )
                    .into());
                }
                hasher.update(slice);
                file.write_all(slice).await?;
                written = next_written;
            }
        }
        if written != expected_len {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "分片实际字节数与预期不符。",
            )
            .into());
        }
        let digest = hex::encode(hasher.finalize());
        if let Some(ref want) = expected_chunk_sha
            && &digest != want
        {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "分片 SHA-256 校验不匹配。",
            )
            .into());
        }
        file.sync_all().await?;
        drop(file);
        fs::rename(&tmp_path, &final_path).await?;
        Ok((written, digest))
    }
    .await;

    drop(permit);

    let (written, sha256) = match stream_res {
        Ok(ok) => ok,
        Err(err) => {
            let _ = fs::remove_file(&tmp_path).await;
            return Err(err);
        }
    };

    // Phase 3: Open SQLite Immediate transaction ONLY AFTER chunk file is flushed & renamed.
    let staged_path_str = final_path.to_string_lossy().into_owned();
    let sid_c = session_id.clone();
    let sha_c = sha256.clone();
    let uploaded_count_res = spawn_blocking(move || -> Result<u32> {
        caller.transaction(TransactionBehavior::Immediate, |tx| {
            let row: Option<(String, String, i64)> = tx
                .query_row(
                    "SELECT owner_id, status, expires_at FROM upload_sessions WHERE session_id=?1",
                    [&sid_c],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            let Some((owner_id, status, expires_at)) = row else {
                return Err(SESSION_NOT_FOUND.into());
            };
            if owner_id != caller.session.user_id {
                return Err(SESSION_FORBIDDEN.into());
            }
            if status != "open" {
                return Err(SESSION_NOT_OPEN.into());
            }
            let ts = now();
            if expires_at <= ts {
                return Err(SESSION_EXPIRED.into());
            }
            tx.execute(
                "INSERT INTO upload_session_chunks(
                    session_id, chunk_index, size_bytes, sha256, staged_path, uploaded_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(session_id, chunk_index) DO UPDATE SET
                    size_bytes = excluded.size_bytes,
                    sha256 = excluded.sha256,
                    staged_path = excluded.staged_path,
                    uploaded_at = excluded.uploaded_at",
                params![
                    sid_c,
                    chunk_index as i64,
                    written as i64,
                    sha_c,
                    staged_path_str,
                    ts,
                ],
            )?;
            tx.execute(
                "UPDATE upload_sessions SET updated_at=?1 WHERE session_id=?2",
                params![ts, sid_c],
            )?;
            let count: i64 = tx.query_row(
                "SELECT COUNT(*) FROM upload_session_chunks WHERE session_id=?1",
                [&sid_c],
                |r| r.get(0),
            )?;
            Ok(count as u32)
        })
    })
    .await
    .map_err(|_| INTERNAL_ERROR)?;

    let uploaded_count = match uploaded_count_res {
        Ok(c) => c,
        Err(err) => {
            let _ = fs::remove_file(&final_path).await;
            return Err(err);
        }
    };

    Ok(Json(UploadChunkResponse {
        session_id,
        chunk_index,
        size_bytes: written,
        sha256,
        uploaded_count,
        total_chunks,
    }))
}

/// `GET /api/files/uploads/{sessionId}`
pub(super) async fn get_upload_session(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    AxumPath(session_id): AxumPath<String>,
) -> Result<Json<UploadSessionStatusResponse>> {
    let Extension(auth_session) = session.ok_or(UNAUTHORIZED)?;
    let caller = Caller::new(state, auth_session, user)?;
    if !valid_session_id(&session_id) {
        return Err(SESSION_NOT_FOUND.into());
    }

    let resp = spawn_blocking(move || -> Result<UploadSessionStatusResponse> {
        caller.transaction(TransactionBehavior::Deferred, |tx| {
            let row: Option<(
                String,
                String,
                String,
                i64,
                i64,
                i64,
                String,
                Option<String>,
                Option<String>,
                i64,
            )> = tx
                .query_row(
                    "SELECT owner_id, filename, declared_mime, total_bytes, chunk_size,
                            total_chunks, status, file_id, version_id, expires_at
                     FROM upload_sessions WHERE session_id=?1",
                    [&session_id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                            r.get(7)?,
                            r.get(8)?,
                            r.get(9)?,
                        ))
                    },
                )
                .optional()?;
            let Some((
                owner_id,
                filename,
                declared_mime,
                total_bytes,
                chunk_size,
                total_chunks,
                status,
                file_id,
                version_id,
                expires_at,
            )) = row
            else {
                return Err(SESSION_NOT_FOUND.into());
            };
            if owner_id != caller.session.user_id {
                return Err(SESSION_FORBIDDEN.into());
            }
            let mut stmt = tx.prepare_cached(
                "SELECT chunk_index FROM upload_session_chunks
                 WHERE session_id=?1 ORDER BY chunk_index ASC",
            )?;
            let uploaded_chunks: Vec<u32> = stmt
                .query_map([&session_id], |r| Ok(r.get::<_, i64>(0)? as u32))?
                .collect::<rusqlite::Result<_>>()?;
            Ok(UploadSessionStatusResponse {
                session_id,
                filename,
                declared_mime,
                total_bytes: total_bytes as u64,
                chunk_size: chunk_size as u64,
                total_chunks: total_chunks as u32,
                status,
                uploaded_chunks,
                file_id,
                version_id,
                expires_at,
            })
        })
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    Ok(Json(resp))
}

struct SessionCompletePlan {
    filename: String,
    total_bytes: u64,
    expected_sha256: Option<String>,
    chunks: Vec<(u32, u64, String, PathBuf)>,
}

/// `POST /api/files/uploads/{sessionId}/complete`
pub(super) async fn complete_upload(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(files): Extension<Arc<Files>>,
    AxumPath(session_id): AxumPath<String>,
) -> Result<Json<CompleteUploadResponse>> {
    let Extension(auth_session) = session.ok_or(UNAUTHORIZED)?;
    let caller = Caller::new(state.clone(), auth_session, user)?;
    if !valid_session_id(&session_id) {
        return Err(SESSION_NOT_FOUND.into());
    }

    // Phase 1: Verify ownership, open state, and all chunks 0..totalChunks present summing to totalBytes.
    let plan = {
        let caller_c = caller.clone();
        let sid_c = session_id.clone();
        spawn_blocking(move || -> Result<SessionCompletePlan> {
            caller_c.transaction(TransactionBehavior::Deferred, |tx| {
                let row: Option<(String, String, i64, i64, Option<String>, String, i64)> = tx
                    .query_row(
                        "SELECT owner_id, filename, total_bytes, total_chunks, expected_sha256, status, expires_at
                         FROM upload_sessions WHERE session_id=?1",
                        [&sid_c],
                        |r| {
                            Ok((
                                r.get(0)?,
                                r.get(1)?,
                                r.get(2)?,
                                r.get(3)?,
                                r.get(4)?,
                                r.get(5)?,
                                r.get(6)?,
                            ))
                        },
                    )
                    .optional()?;
                let Some((
                    owner_id,
                    filename,
                    total_bytes_i,
                    total_chunks_i,
                    expected_sha256,
                    status,
                    expires_at,
                )) = row
                else {
                    return Err(SESSION_NOT_FOUND.into());
                };
                if owner_id != caller_c.session.user_id {
                    return Err(SESSION_FORBIDDEN.into());
                }
                if status != "open" {
                    return Err(SESSION_NOT_OPEN.into());
                }
                if expires_at <= now() {
                    return Err(SESSION_EXPIRED.into());
                }
                let total_bytes = u64::try_from(total_bytes_i).map_err(|_| CORRUPT)?;
                let total_chunks = u32::try_from(total_chunks_i).map_err(|_| CORRUPT)?;

                let mut stmt = tx.prepare_cached(
                    "SELECT chunk_index, size_bytes, sha256, staged_path
                     FROM upload_session_chunks
                     WHERE session_id=?1 ORDER BY chunk_index ASC",
                )?;
                let chunks: Vec<(u32, u64, String, PathBuf)> = stmt
                    .query_map([&sid_c], |r| {
                        Ok((
                            r.get::<_, i64>(0)? as u32,
                            r.get::<_, i64>(1)? as u64,
                            r.get::<_, String>(2)?,
                            PathBuf::from(r.get::<_, String>(3)?),
                        ))
                    })?
                    .collect::<rusqlite::Result<_>>()?;

                if chunks.len() != total_chunks as usize {
                    return Err(ApiError(
                        StatusCode::BAD_REQUEST,
                        "尚有未上传的分片，无法合并提交。",
                    )
                    .into());
                }
                let mut sum = 0u64;
                for (expected_idx, (idx, size, _, _)) in chunks.iter().enumerate() {
                    if *idx != expected_idx as u32 {
                        return Err(ApiError(
                            StatusCode::BAD_REQUEST,
                            "分片序号不连续，请补传缺失分片。",
                        )
                        .into());
                    }
                    sum = sum.checked_add(*size).ok_or(CORRUPT)?;
                }
                if sum != total_bytes {
                    return Err(ApiError(
                        StatusCode::BAD_REQUEST,
                        "分片总字节数与会话声明的 totalBytes 不一致。",
                    )
                    .into());
                }

                Ok(SessionCompletePlan {
                    filename,
                    total_bytes,
                    expected_sha256,
                    chunks,
                })
            })
        })
        .await
        .map_err(|_| INTERNAL_ERROR)??
    };

    // Phase 2: Stream chunks in order into a single StoragePort staged object (0o600),
    // computing incremental overall SHA-256 and running strict files/formats.rs MIME verification.
    let permit = files
        .chunk_writes
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| INTERNAL_ERROR)?;

    let (staged_path, mut staged_file) = create_staging_file(files.storage.staging_dir()).await?;
    let assemble_res: Result<(u64, String, Vec<u8>, formats::TextValidation)> = async {
        let mut overall_hasher = Sha256::new();
        let mut text_validator = formats::TextValidator::new();
        let mut header_buf = Vec::new();
        let mut buf = vec![0u8; CHUNK_READ_BUFFER_BYTES];
        let mut total_written = 0u64;

        for (_idx, expected_size, expected_chunk_sha, chunk_path) in &plan.chunks {
            let mut chunk_file = File::open(chunk_path).await.map_err(|_| CORRUPT)?;
            let mut chunk_hasher = Sha256::new();
            let mut chunk_written = 0u64;
            loop {
                let n = chunk_file.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                let slice = &buf[..n];
                chunk_hasher.update(slice);
                overall_hasher.update(slice);
                text_validator.feed(slice);
                if header_buf.len() < formats::SNIFF_BYTES {
                    let take = (formats::SNIFF_BYTES - header_buf.len()).min(slice.len());
                    header_buf.extend_from_slice(&slice[..take]);
                }
                staged_file.write_all(slice).await?;
                chunk_written = chunk_written.checked_add(n as u64).ok_or(CORRUPT)?;
            }
            if chunk_written != *expected_size
                || hex::encode(chunk_hasher.finalize()) != *expected_chunk_sha
            {
                return Err(CORRUPT.into());
            }
            total_written = total_written.checked_add(chunk_written).ok_or(CORRUPT)?;
        }

        if total_written != plan.total_bytes {
            return Err(CORRUPT.into());
        }
        staged_file.sync_all().await?;
        drop(staged_file);
        Ok((
            total_written,
            hex::encode(overall_hasher.finalize()),
            header_buf,
            text_validator.finish(),
        ))
    }
    .await;

    drop(permit);

    let (total_written, overall_sha256, header_buf, text_status) = match assemble_res {
        Ok(v) => v,
        Err(err) => {
            let _ = fs::remove_file(&staged_path).await;
            return Err(err);
        }
    };

    // Guard temporary staged file with automatic cleanup on drop unless committed.
    let mut staged = StagedObject::new(staged_path, total_written, overall_sha256.clone());

    if let Some(ref want_sha) = plan.expected_sha256
        && !overall_sha256.eq_ignore_ascii_case(want_sha)
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "文件整体 SHA-256 与 expectedSha256 不匹配。",
        )
        .into());
    }

    let detect_name = plan.filename.clone();
    let detect_path = staged.path().to_path_buf();
    let detected_mime: &'static str = spawn_blocking(move || {
        formats::detect_staged(
            &detect_name,
            &header_buf,
            total_written,
            text_status,
            &detect_path,
        )
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    // Phase 3: Reserve writing row -> commit via StoragePort::commit_stage -> atomically mark ready + insert file_versions + mark session completed.
    let file_id = Uuid::new_v4().to_string();
    let version_id = format!("ver_{}", Uuid::new_v4().simple());
    let storage_key = files.storage.storage_key().to_owned();

    {
        let caller_c = caller.clone();
        let file_id_c = file_id.clone();
        let sid_c = session_id.clone();
        let name_c = plan.filename.clone();
        let sha_c = overall_sha256.clone();
        let sk_c = storage_key.clone();
        spawn_blocking(move || -> Result<()> {
            caller_c.transaction(TransactionBehavior::Immediate, |tx| {
                let st: Option<(String, String)> = tx
                    .query_row(
                        "SELECT owner_id, status FROM upload_sessions WHERE session_id=?1",
                        [&sid_c],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                match st {
                    None => return Err(SESSION_NOT_FOUND.into()),
                    Some((o, _)) if o != caller_c.session.user_id => {
                        return Err(SESSION_FORBIDDEN.into());
                    }
                    Some((_, s)) if s != "open" => return Err(SESSION_NOT_OPEN.into()),
                    _ => {}
                }
                let ts = now();
                tx.execute(
                    "INSERT INTO files_attachments
                        (id,owner_id,name,mime,size,data,created_at,storage,digest,state,due_at)
                     VALUES (?1,?2,?3,?4,?5,X'',?6,?7,?8,'writing',?9)",
                    params![
                        file_id_c,
                        caller_c.session.user_id,
                        name_c,
                        detected_mime,
                        total_written as i64,
                        ts,
                        sk_c,
                        sha_c,
                        ts + RETRY,
                    ],
                )?;
                Ok(())
            })
        })
        .await
        .map_err(|_| INTERNAL_ERROR)??;
    }

    if let Err(err) = files.storage.commit_stage(&file_id, &mut staged).await {
        let _ = super::maintenance::discard_write(&files.storage, state.db.writer(), &file_id).await;
        return Err(err);
    }

    let finalize_res = {
        let caller_c = caller.clone();
        let file_id_c = file_id.clone();
        let version_id_c = version_id.clone();
        let sid_c = session_id.clone();
        let sha_c = overall_sha256.clone();
        let sk_c = storage_key.clone();
        spawn_blocking(move || -> Result<()> {
            caller_c.transaction(TransactionBehavior::Immediate, |tx| {
                let ts = now();
                let updated_session = tx.execute(
                    "UPDATE upload_sessions
                     SET status='completed', file_id=?1, version_id=?2, updated_at=?3
                     WHERE session_id=?4 AND owner_id=?5 AND status='open'",
                    params![
                        file_id_c,
                        version_id_c,
                        ts,
                        sid_c,
                        caller_c.session.user_id,
                    ],
                )?;
                if updated_session != 1 {
                    return Err(SESSION_NOT_OPEN.into());
                }
                let updated_file = tx.execute(
                    "UPDATE files_attachments SET state='ready', due_at=?1
                     WHERE id=?2 AND owner_id=?3 AND state='writing' AND storage=?4",
                    params![ts + LIFETIME_MS, file_id_c, caller_c.session.user_id, sk_c],
                )?;
                if updated_file != 1 {
                    return Err(CORRUPT.into());
                }
                let blob_key = format!("attachments/{file_id_c}");
                tx.execute(
                    "INSERT INTO file_versions(
                        version_id, file_id, parent_version_id, blob_key,
                        size_bytes, mime, digest, created_by, created_at
                     ) VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        version_id_c,
                        file_id_c,
                        blob_key,
                        total_written as i64,
                        detected_mime,
                        sha_c,
                        caller_c.session.user_id,
                        ts,
                    ],
                )?;
                Ok(())
            })
        })
        .await
        .map_err(|_| INTERNAL_ERROR)?
    };

    if let Err(err) = finalize_res {
        let _ = super::maintenance::discard_write(&files.storage, state.db.writer(), &file_id).await;
        return Err(err);
    }

    // Remove temporary chunk files cleanly after successful commit.
    let session_dir = session_dir_path(&state, &files.storage, &session_id);
    let _ = fs::remove_dir_all(&session_dir).await;

    Ok(Json(CompleteUploadResponse {
        ok: true,
        session_id,
        file_id,
        version_id,
        sha256: overall_sha256,
        size_bytes: total_written,
        mime: detected_mime.to_owned(),
    }))
}

/// `DELETE /api/files/uploads/{sessionId}`
pub(super) async fn abort_upload(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(files): Extension<Arc<Files>>,
    AxumPath(session_id): AxumPath<String>,
) -> Result<Json<AbortUploadResponse>> {
    let Extension(auth_session) = session.ok_or(UNAUTHORIZED)?;
    let caller = Caller::new(state.clone(), auth_session, user)?;
    if !valid_session_id(&session_id) {
        return Err(SESSION_NOT_FOUND.into());
    }

    let sid_c = session_id.clone();
    spawn_blocking(move || -> Result<()> {
        caller.transaction(TransactionBehavior::Immediate, |tx| {
            let row: Option<(String, String)> = tx
                .query_row(
                    "SELECT owner_id, status FROM upload_sessions WHERE session_id=?1",
                    [&sid_c],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((owner_id, status)) = row else {
                return Err(SESSION_NOT_FOUND.into());
            };
            if owner_id != caller.session.user_id {
                return Err(SESSION_FORBIDDEN.into());
            }
            if status == "completed" {
                return Err(SESSION_NOT_OPEN.into());
            }
            let ts = now();
            tx.execute(
                "UPDATE upload_sessions SET status='aborted', updated_at=?1 WHERE session_id=?2",
                params![ts, sid_c],
            )?;
            tx.execute(
                "DELETE FROM upload_session_chunks WHERE session_id=?1",
                [&sid_c],
            )?;
            Ok(())
        })
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    let session_dir = session_dir_path(&state, &files.storage, &session_id);
    let _ = fs::remove_dir_all(&session_dir).await;

    Ok(Json(AbortUploadResponse {
        ok: true,
        session_id,
        status: "aborted",
    }))
}

/// Mark expired open upload sessions as `'expired'`, clear their chunk metadata,
/// and delete staged chunk files cleanly from disk.
#[allow(dead_code)]
pub(crate) async fn cleanup_expired_sessions(
    state: &Snapshot,
    storage: &Arc<dyn StoragePort>,
    now_ms: i64,
) -> Result<usize> {
    let state_c = state.clone();
    let expired_ids = spawn_blocking(move || -> Result<Vec<String>> {
        let mut db = state_c.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT session_id FROM upload_sessions
                 WHERE status='open' AND expires_at<=?1",
            )?;
            let rows = stmt
                .query_map([now_ms], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for sid in &ids {
            tx.execute(
                "UPDATE upload_sessions SET status='expired', updated_at=?1
                 WHERE session_id=?2 AND status='open'",
                params![now_ms, sid],
            )?;
            tx.execute(
                "DELETE FROM upload_session_chunks WHERE session_id=?1",
                [sid],
            )?;
        }
        tx.commit()?;
        Ok(ids)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    for sid in &expired_ids {
        if valid_session_id(sid) {
            let dir = session_dir_path(state, storage, sid);
            let _ = fs::remove_dir_all(&dir).await;
        }
    }
    Ok(expired_ids.len())
}
