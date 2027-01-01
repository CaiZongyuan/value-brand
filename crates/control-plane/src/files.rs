//! Local attachment HTTP handoff. SQLite rows and files/ are shared with packages/files.
mod download;
mod formats;
mod maintenance;
mod storage;
mod transfer;

use std::{env, fmt, io, path::PathBuf, sync::Arc, time::Duration};

use axum::{
    Extension, Json, Router,
    extract::{Path, Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::{Transaction, TransactionBehavior};
use serde_json::json;
use tokio::{sync::oneshot, task::spawn_blocking, time::timeout};

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};
use transfer::Transfers;

pub(crate) use maintenance::start;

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

type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
enum Error {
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
    root: PathBuf,
    upload: Arc<Transfers>,
    download: Arc<Transfers>,
}

pub(crate) fn local() -> bool {
    env::var_os("FILE_STORAGE").is_none_or(|mode| mode.is_empty() || mode == "local")
}

pub(crate) fn routes(dir: PathBuf) -> Router<Snapshot> {
    if !local() {
        return Router::new();
    }
    Router::new()
        .route("/api/files", post(upload))
        .route("/api/files/{id}", get(get_file))
        .layer(Extension(Arc::new(Files {
            root: dir.join("files"),
            upload: Transfers::new(3, 32, 64 * MIB),
            download: Transfers::new(6, 240, 256 * MIB),
        })))
}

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
    Extension(session): Extension<AuthSession>,
    user: User,
    Extension(files): Extension<Arc<Files>>,
    request: Request,
) -> Result<Json<storage::Attachment>> {
    let caller = Caller::new(state, session, user)?;
    let permit = files.upload.acquire(&caller.session.user_id)?;
    timeout(Duration::from_secs(120), async move {
        let (name, data) = transfer::receive(request, &permit).await?;
        // Dropping the receiver on timeout/disconnect cancels publication after disk I/O.
        let (reply, result) = oneshot::channel();
        spawn_blocking(move || {
            let _permit = permit;
            let saved = storage::save(&files.root, &caller, name, &data, || reply.is_closed());
            let _ = reply.send(saved);
        });
        result.await.map_err(|_| INTERNAL_ERROR)?.map(Json)
    })
    .await
    .map_err(|_| TIMEOUT)?
}

async fn get_file(
    State(state): State<Snapshot>,
    Extension(session): Extension<AuthSession>,
    user: User,
    Extension(files): Extension<Arc<Files>>,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response> {
    let caller = Caller::new(state, session, user)?;
    let permit = files.download.acquire(&caller.session.user_id)?;
    timeout(
        Duration::from_secs(60),
        spawn_blocking(move || {
            download::respond(
                &files.root,
                &caller,
                &id,
                method == Method::HEAD,
                &headers,
                permit,
            )
        }),
    )
    .await
    .map_err(|_| TIMEOUT)?
    .map_err(|_| INTERNAL_ERROR)?
}
