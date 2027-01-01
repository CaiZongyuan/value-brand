//! Unified streaming attachment HTTP gateway for Local FS and S3 (ADR 0029).
mod download;
mod formats;
mod maintenance;
mod storage;
pub(crate) mod storage_port;
mod transfer;

use std::{error::Error as StdError, fmt, io, path::Path, sync::Arc, time::Duration};

use axum::{
    Extension, Json, Router,
    extract::{Path as AxumPath, Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::{Transaction, TransactionBehavior};
use serde_json::json;
use tokio::time::timeout;
use uuid::Uuid;

use crate::{ApiError, AuthSession, Snapshot, UNAUTHORIZED, User, s3::S3Client};
use storage_port::{LocalFsStorage, S3Storage, StoragePort};
use transfer::Transfers;

pub(crate) use maintenance::start_with_storage;

const MIB: usize = 1024 * 1024;
const MAX_BYTES: usize = 8 * MIB;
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
        .route("/api/files/{id}", get(get_file))
        .layer(Extension(Arc::new(Files {
            storage,
            upload: upload_limits,
            download: download_limits,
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
        assert_eq!(get_resp.headers()[header::ETAG], format!("\"{expected_digest}\""));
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
            .oneshot(multipart_request("B3", "late.txt", &nul_late_txt, &auth, 16_384))
            .await
            .unwrap();
        assert_eq!(rej_nul.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

        let tail_moov_m4a = build_mp4(b"soun", 80_000, true);
        let ok_m4a = app
            .clone()
            .oneshot(multipart_request("B4", "voice.m4a", &tail_moov_m4a, &auth, 16_384))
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
}
