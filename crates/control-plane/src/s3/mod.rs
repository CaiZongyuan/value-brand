//! Pure Rust path-style S3 SigV4 client (RustFS / Cloudflare R2) and S3-backed `/api/files` adapter.
pub mod sigv4;
#[cfg(test)]
mod tests;

use std::{
    collections::HashMap,
    env, fmt,
    ops::Range,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::{
    Extension, Json, Router,
    body::{Body, Bytes},
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::Utc;
use futures_util::StreamExt;
use multer::Multipart;
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::Client;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Serialize;
use serde_json::json;
use tokio::{task::spawn_blocking, time::timeout};
use unicode_normalization::UnicodeNormalization;
use unicode_properties::{GeneralCategory, UnicodeGeneralCategory};
use uuid::Uuid;

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};
use sigv4::{sha256_hex, sign_request};

const MIB: usize = 1024 * 1024;
const MAX_BYTES: usize = 8 * MIB;
const FORM_LIMIT: usize = MAX_BYTES + 16384;
const QUOTA_BYTES: i64 = (256 * MIB) as i64;
const HOUR_MS: i64 = 3_600_000;
const LIFETIME_MS: i64 = 30 * 24 * HOUR_MS;
const RETRY_MS: i64 = 5 * 60_000;
const WINDOW: Duration = Duration::from_secs(60);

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
const TOO_LARGE: ApiError = ApiError(StatusCode::PAYLOAD_TOO_LARGE, "每个附件最大 8 MiB。");
const INVALID_UPLOAD: ApiError = ApiError(StatusCode::BAD_REQUEST, "请上传一个非空文件。");

/// Inclusive byte range `[start, end]` matching HTTP `Range: bytes=start-end`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ByteRange {
    pub start: usize,
    pub end: usize,
}

impl ByteRange {
    pub fn len(&self) -> usize {
        self.end - self.start + 1
    }

    pub fn is_empty(&self) -> bool {
        self.start > self.end
    }
}

/// Configuration for path-style S3 object storage (RustFS, Cloudflare R2, MinIO, AWS S3).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct S3Config {
    pub endpoint: String,
    pub bucket: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
}

#[derive(Debug)]
pub enum S3Error {
    Config(String),
    Http(String),
    Status(u16, String),
    Integrity(String),
}

impl fmt::Display for S3Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Config(msg) | Self::Http(msg) | Self::Integrity(msg) => f.write_str(msg),
            Self::Status(code, msg) => write!(f, "S3 HTTP {code}: {msg}"),
        }
    }
}

impl std::error::Error for S3Error {}

fn valid_bucket(bucket: &str) -> bool {
    let bytes = bucket.as_bytes();
    (3..=63).contains(&bytes.len())
        && bytes[0]
            .is_ascii_lowercase()
            .then_some(())
            .or_else(|| bytes[0].is_ascii_digit().then_some(()))
            .is_some()
        && (bytes[bytes.len() - 1].is_ascii_lowercase() || bytes[bytes.len() - 1].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'))
}

fn validate_endpoint(raw: &str) -> Result<String, S3Error> {
    let invalid = || {
        S3Error::Config(
            "请核对 S3_ENDPOINT、S3_BUCKET、S3_REGION、S3_ACCESS_KEY_ID 和 S3_SECRET_ACCESS_KEY。"
                .into(),
        )
    };
    let uri: Uri = raw.parse().map_err(|_| invalid())?;
    let scheme = uri.scheme_str().ok_or_else(invalid)?;
    if !matches!(scheme, "http" | "https") {
        return Err(invalid());
    }
    let authority = uri.authority().ok_or_else(invalid)?;
    if authority.as_str().contains('@') || uri.query().is_some() || raw.contains('#') {
        return Err(invalid());
    }
    let path = uri.path();
    if !path.is_empty() && path != "/" {
        return Err(invalid());
    }
    Ok(format!("{scheme}://{authority}"))
}

impl S3Config {
    /// Validate an explicit configuration.
    pub fn validate(&self) -> Result<Self, S3Error> {
        let invalid = || {
            S3Error::Config(
                "请核对 S3_ENDPOINT、S3_BUCKET、S3_REGION、S3_ACCESS_KEY_ID 和 S3_SECRET_ACCESS_KEY。"
                    .into(),
            )
        };
        let endpoint = validate_endpoint(&self.endpoint)?;
        if !valid_bucket(&self.bucket)
            || self.region.trim().is_empty()
            || self.access_key_id.is_empty()
            || self.secret_access_key.is_empty()
        {
            return Err(invalid());
        }
        Ok(Self {
            endpoint,
            bucket: self.bucket.clone(),
            region: self.region.clone(),
            access_key_id: self.access_key_id.clone(),
            secret_access_key: self.secret_access_key.clone(),
        })
    }

    /// Load S3 configuration from environment variables matching `packages/files/storage.ts`.
    /// Returns `Ok(None)` when `FILE_STORAGE` is unset or `"local"`.
    pub fn from_env() -> Result<Option<Self>, S3Error> {
        let mode = env::var("FILE_STORAGE")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "local".into());
        if mode == "local" {
            return Ok(None);
        }
        if mode != "s3" {
            return Err(S3Error::Config("FILE_STORAGE 必须为 local 或 s3。".into()));
        }
        let get_var = |name: &str| env::var(name).unwrap_or_default();
        let cfg = Self {
            endpoint: get_var("S3_ENDPOINT"),
            bucket: get_var("S3_BUCKET"),
            region: get_var("S3_REGION"),
            access_key_id: get_var("S3_ACCESS_KEY_ID"),
            secret_access_key: get_var("S3_SECRET_ACCESS_KEY"),
        }
        .validate()?;
        Ok(Some(cfg))
    }

    /// Storage key stored in `files_attachments.storage`, matching `packages/files/storage.ts`:
    /// `'s3:' + sha256(endpoint + '/' + bucket)`.
    pub fn storage_key(&self) -> String {
        format!(
            "s3:{}",
            sha256_hex(format!("{}/{}", self.endpoint, self.bucket).as_bytes())
        )
    }

    fn host_header(&self) -> Result<String, S3Error> {
        let uri: Uri = self
            .endpoint
            .parse()
            .map_err(|_| S3Error::Config("invalid S3 endpoint".into()))?;
        let authority = uri
            .authority()
            .ok_or_else(|| S3Error::Config("missing S3 host".into()))?;
        let scheme = uri.scheme_str().unwrap_or("https");
        let host = authority.host();
        match authority.port_u16() {
            Some(80) if scheme == "http" => Ok(host.to_owned()),
            Some(443) if scheme == "https" => Ok(host.to_owned()),
            Some(port) => Ok(format!("{host}:{port}")),
            None => Ok(host.to_owned()),
        }
    }
}

/// Object payload and metadata returned by `S3Client::get_object`.
#[derive(Clone, Debug)]
pub struct S3Object {
    pub bytes: Bytes,
    pub content_length: Option<usize>,
    pub content_range: Option<String>,
    pub sha256_meta: Option<String>,
    pub etag: Option<String>,
}

/// Metadata returned by `S3Client::head_object`.
#[derive(Clone, Debug)]
pub struct S3Head {
    pub content_length: Option<usize>,
    pub sha256_meta: Option<String>,
    pub etag: Option<String>,
}

/// Pure Rust AWS SigV4 path-style S3 client.
#[derive(Clone)]
pub struct S3Client {
    config: S3Config,
    storage_key: String,
    host: String,
    http: Client,
}

impl S3Client {
    pub fn new(config: S3Config) -> Result<Self, S3Error> {
        let config = config.validate()?;
        let storage_key = config.storage_key();
        let host = config.host_header()?;
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| S3Error::Http(e.to_string()))?;
        Ok(Self {
            config,
            storage_key,
            host,
            http,
        })
    }

    pub fn from_env() -> Result<Option<Self>, S3Error> {
        match S3Config::from_env()? {
            Some(cfg) => Ok(Some(Self::new(cfg)?)),
            None => Ok(None),
        }
    }

    pub fn config(&self) -> &S3Config {
        &self.config
    }

    pub fn storage_key(&self) -> &str {
        &self.storage_key
    }

    fn object_path(&self, key: &str) -> String {
        let clean = key.trim_start_matches('/');
        format!("/{}/{}", self.config.bucket, clean)
    }

    fn attachment_key(id: &str) -> Result<String, S3Error> {
        if !(1..=128).contains(&id.len())
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err(S3Error::Integrity("invalid attachment id".into()));
        }
        Ok(format!("attachments/{id}"))
    }

    async fn send_signed(
        &self,
        method: reqwest::Method,
        key: &str,
        extra_headers: Vec<(String, String)>,
        body: Bytes,
    ) -> Result<reqwest::Response, S3Error> {
        let path = self.object_path(key);
        let url = format!("{}{}", self.config.endpoint, sigv4::canonical_uri(&path));

        let mut last_err = None;
        for attempt in 0..2 {
            let mut sign_headers: Vec<(&str, &str)> = Vec::with_capacity(extra_headers.len() + 1);
            sign_headers.push(("host", &self.host));
            for (k, v) in &extra_headers {
                sign_headers.push((k.as_str(), v.as_str()));
            }
            let signed = sign_request(
                method.as_str(),
                &path,
                &[],
                &sign_headers,
                &body,
                &self.config.access_key_id,
                &self.config.secret_access_key,
                &self.config.region,
                "s3",
                Utc::now(),
            );

            let mut req = self.http.request(method.clone(), &url);
            req = req
                .header(header::HOST, &self.host)
                .header("x-amz-date", &signed.amz_date)
                .header("x-amz-content-sha256", &signed.payload_sha256)
                .header(header::AUTHORIZATION, &signed.authorization);
            for (k, v) in &extra_headers {
                let name = HeaderName::from_bytes(k.as_bytes())
                    .map_err(|e| S3Error::Http(e.to_string()))?;
                let val = HeaderValue::from_str(v).map_err(|e| S3Error::Http(e.to_string()))?;
                req = req.header(name, val);
            }
            if !body.is_empty() || method == reqwest::Method::PUT {
                req = req.body(body.clone());
            }

            match req.send().await {
                Ok(resp) => {
                    let status = resp.status();
                    if status.is_server_error() && attempt == 0 {
                        last_err = Some(S3Error::Status(status.as_u16(), "upstream 5xx".into()));
                        continue;
                    }
                    return Ok(resp);
                }
                Err(err) => {
                    last_err = Some(S3Error::Http(err.to_string()));
                    if attempt == 0 {
                        continue;
                    }
                }
            }
        }
        Err(last_err.unwrap_or_else(|| S3Error::Http("request failed".into())))
    }

    /// Put an arbitrary object key into the configured bucket.
    pub async fn put_object(
        &self,
        key: &str,
        data: impl Into<Bytes>,
        sha256_meta: Option<&str>,
        content_type: &str,
        cache_control: Option<&str>,
    ) -> Result<(), S3Error> {
        let body = data.into();
        let mut headers = vec![
            ("content-type".to_owned(), content_type.to_owned()),
            ("content-length".to_owned(), body.len().to_string()),
        ];
        if let Some(cc) = cache_control {
            headers.push(("cache-control".to_owned(), cc.to_owned()));
        }
        if let Some(digest) = sha256_meta {
            headers.push(("x-amz-meta-sha256".to_owned(), digest.to_owned()));
        }
        let resp = self
            .send_signed(reqwest::Method::PUT, key, headers, body)
            .await?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(S3Error::Status(status.as_u16(), text));
        }
        Ok(())
    }

    /// Get an object (optionally with an inclusive byte range for HTTP 206 Partial Content).
    pub async fn get_object(
        &self,
        key: &str,
        range: Option<ByteRange>,
    ) -> Result<S3Object, S3Error> {
        let mut headers = Vec::new();
        if let Some(r) = range {
            headers.push(("range".to_owned(), format!("bytes={}-{}", r.start, r.end)));
        }
        let resp = self
            .send_signed(reqwest::Method::GET, key, headers, Bytes::new())
            .await?;
        let status = resp.status();
        let expected_ok = if range.is_some() {
            status == StatusCode::PARTIAL_CONTENT
        } else {
            status == StatusCode::OK
        };
        if !expected_ok {
            let text = resp.text().await.unwrap_or_default();
            return Err(S3Error::Status(status.as_u16(), text));
        }
        let content_length = resp
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<usize>().ok());
        let content_range = resp
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let sha256_meta = resp
            .headers()
            .get("x-amz-meta-sha256")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let etag = resp
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| S3Error::Http(e.to_string()))?;
        Ok(S3Object {
            bytes,
            content_length,
            content_range,
            sha256_meta,
            etag,
        })
    }

    /// Head an object and inspect its content length and metadata.
    pub async fn head_object(&self, key: &str) -> Result<S3Head, S3Error> {
        let resp = self
            .send_signed(reqwest::Method::HEAD, key, Vec::new(), Bytes::new())
            .await?;
        let status = resp.status();
        if !status.is_success() {
            return Err(S3Error::Status(status.as_u16(), "HEAD failed".into()));
        }
        let content_length = resp
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<usize>().ok());
        let sha256_meta = resp
            .headers()
            .get("x-amz-meta-sha256")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let etag = resp
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        Ok(S3Head {
            content_length,
            sha256_meta,
            etag,
        })
    }

    /// Delete an object key from the bucket.
    pub async fn delete_object(&self, key: &str) -> Result<(), S3Error> {
        let resp = self
            .send_signed(reqwest::Method::DELETE, key, Vec::new(), Bytes::new())
            .await?;
        let status = resp.status();
        if status.is_success() || status == StatusCode::NOT_FOUND {
            return Ok(());
        }
        let text = resp.text().await.unwrap_or_default();
        Err(S3Error::Status(status.as_u16(), text))
    }

    /// Put an attachment matching `packages/files/s3.ts` + read-back verification from `storage.ts`.
    pub async fn put_attachment(
        &self,
        id: &str,
        digest: &str,
        data: impl Into<Bytes>,
    ) -> Result<(), S3Error> {
        let key = Self::attachment_key(id)?;
        let bytes = data.into();
        let size = bytes.len();
        self.put_object(
            &key,
            bytes,
            Some(digest),
            "application/octet-stream",
            Some("private, no-store"),
        )
        .await?;
        // Read-back verification matches `packages/files/storage.ts`.
        let _ = self.get_attachment(id, size, digest, None).await?;
        Ok(())
    }

    /// Get an attachment and validate content-length, `x-amz-meta-sha256`, `Content-Range`, and SHA-256.
    pub async fn get_attachment(
        &self,
        id: &str,
        size: usize,
        digest: &str,
        range: Option<ByteRange>,
    ) -> Result<Bytes, S3Error> {
        let key = Self::attachment_key(id)?;
        let obj = self.get_object(&key, range).await?;
        let expected_len = range.map_or(size, |r| r.len());
        if obj.content_length != Some(expected_len) || obj.bytes.len() != expected_len {
            return Err(S3Error::Integrity("content length mismatch".into()));
        }
        if !digest.is_empty() && obj.sha256_meta.as_deref() != Some(digest) {
            return Err(S3Error::Integrity("metadata sha256 mismatch".into()));
        }
        if let Some(r) = range {
            let expected_range = format!("bytes {}-{}/{}", r.start, r.end, size);
            if obj.content_range.as_deref() != Some(expected_range.as_str()) {
                return Err(S3Error::Integrity("content-range mismatch".into()));
            }
        } else if !digest.is_empty() && sha256_hex(&obj.bytes) != digest {
            return Err(S3Error::Integrity("payload sha256 mismatch".into()));
        }
        Ok(obj.bytes)
    }

    /// Head an attachment and validate content-length and `x-amz-meta-sha256`.
    pub async fn head_attachment(
        &self,
        id: &str,
        size: usize,
        digest: &str,
    ) -> Result<(), S3Error> {
        let key = Self::attachment_key(id)?;
        let head = self.head_object(&key).await?;
        if head.content_length != Some(size) {
            return Err(S3Error::Integrity("head content length mismatch".into()));
        }
        if !digest.is_empty() && head.sha256_meta.as_deref() != Some(digest) {
            return Err(S3Error::Integrity("head metadata sha256 mismatch".into()));
        }
        Ok(())
    }

    /// Delete an attachment object by ID.
    pub async fn delete_attachment(&self, id: &str) -> Result<(), S3Error> {
        let key = Self::attachment_key(id)?;
        self.delete_object(&key).await
    }
}

// ---------- S3-backed /api/files HTTP Adapter ----------

type FileResult<T> = std::result::Result<T, FileError>;

#[derive(Debug)]
enum FileError {
    Api(ApiError),
    Throttled(u64),
}

impl From<ApiError> for FileError {
    fn from(err: ApiError) -> Self {
        Self::Api(err)
    }
}

impl From<rusqlite::Error> for FileError {
    fn from(err: rusqlite::Error) -> Self {
        if err.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull) {
            return FULL.into();
        }
        CORRUPT.into()
    }
}

impl From<S3Error> for FileError {
    fn from(_: S3Error) -> Self {
        CORRUPT.into()
    }
}

impl From<multer::Error> for FileError {
    fn from(err: multer::Error) -> Self {
        if let multer::Error::StreamReadFailed(source) = err
            && let Ok(cause) = source.downcast::<Self>()
        {
            return *cause;
        }
        INVALID_UPLOAD.into()
    }
}

impl fmt::Display for FileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Api(ApiError(_, msg)) => f.write_str(msg),
            Self::Throttled(seconds) => {
                write!(f, "附件传输已达上限，请在 {seconds} 秒后重试。")
            }
        }
    }
}

impl std::error::Error for FileError {}

impl IntoResponse for FileError {
    fn into_response(self) -> Response {
        match self {
            Self::Api(error) => error.into_response(),
            Self::Throttled(seconds) => (
                StatusCode::TOO_MANY_REQUESTS,
                [
                    (header::RETRY_AFTER, seconds.to_string()),
                    (header::CACHE_CONTROL, "private, no-store".into()),
                ],
                Json(json!({ "error": self.to_string() })),
            )
                .into_response(),
        }
    }
}

struct Usage {
    active: usize,
    requests: usize,
    bytes: usize,
    until: Instant,
}

#[derive(Default)]
struct Counters {
    active: usize,
    accounts: HashMap<String, Usage>,
    sweep: Option<Instant>,
}

struct Transfers {
    concurrency: usize,
    requests: usize,
    bytes: usize,
    counters: Mutex<Counters>,
}

struct Permit {
    limits: Arc<Transfers>,
    owner: String,
}

impl Transfers {
    fn new(concurrency: usize, requests: usize, bytes: usize) -> Arc<Self> {
        Arc::new(Self {
            concurrency,
            requests,
            bytes,
            counters: Mutex::default(),
        })
    }

    fn acquire(self: &Arc<Self>, owner: &str) -> FileResult<Permit> {
        let mut counters = self.counters.lock().map_err(|_| INTERNAL_ERROR)?;
        let now = Instant::now();
        if counters.sweep.is_none_or(|at| now >= at) {
            counters
                .accounts
                .retain(|_, usage| usage.active > 0 || usage.until > now);
            counters.sweep = Some(now + WINDOW);
        }
        if counters.active >= self.concurrency * 4 {
            return Err(FileError::Throttled(2));
        }
        let usage = counters.accounts.entry(owner.into()).or_insert(Usage {
            active: 0,
            requests: 0,
            bytes: 0,
            until: now,
        });
        if usage.until <= now {
            usage.requests = 0;
            usage.bytes = 0;
            usage.until = now + WINDOW;
        }
        if usage.active >= self.concurrency {
            return Err(FileError::Throttled(2));
        }
        usage.requests += 1;
        self.check(usage, 0)?;
        usage.active += 1;
        counters.active += 1;
        Ok(Permit {
            limits: self.clone(),
            owner: owner.into(),
        })
    }

    fn check(&self, usage: &mut Usage, size: usize) -> FileResult<()> {
        if usage.requests > self.requests || usage.bytes + size > self.bytes {
            let wait = usage.until.saturating_duration_since(Instant::now());
            return Err(FileError::Throttled(
                wait.as_secs_f64().ceil().max(1.0) as u64
            ));
        }
        usage.bytes += size;
        Ok(())
    }
}

impl Permit {
    fn charge(&self, size: usize) -> FileResult<()> {
        let mut counters = self.limits.counters.lock().map_err(|_| INTERNAL_ERROR)?;
        let usage = counters
            .accounts
            .get_mut(&self.owner)
            .ok_or(INTERNAL_ERROR)?;
        self.limits.check(usage, size)
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        if let Ok(mut counters) = self.limits.counters.lock() {
            counters.active = counters.active.saturating_sub(1);
            if let Some(usage) = counters.accounts.get_mut(&self.owner) {
                usage.active = usage.active.saturating_sub(1);
            }
        }
    }
}

struct S3FilesState {
    client: S3Client,
    upload: Arc<Transfers>,
    download: Arc<Transfers>,
}

#[derive(Clone, Serialize, PartialEq, Eq)]
struct Attachment {
    id: String,
    name: String,
    mime: String,
    size: usize,
}

#[derive(Clone, PartialEq, Eq)]
struct AuthorizedFile {
    attachment: Attachment,
    storage: String,
    digest: String,
    backup: bool,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn normalize_filename(raw: &str) -> Result<String, ApiError> {
    let name: String = raw
        .trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
        .nfc()
        .collect();
    if name.is_empty()
        || name.starts_with('.')
        || name.len() > 240
        || name.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|'])
        || name.chars().any(|c| {
            matches!(
                c.general_category(),
                GeneralCategory::Control | GeneralCategory::Format
            )
        })
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "请使用简短的文件名，去掉路径和特殊字符。",
        ));
    }
    Ok(name)
}

fn detect_mime(name: &str, data: &[u8]) -> Result<&'static str, ApiError> {
    let extension = name
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let riff = data.starts_with(b"RIFF");
    let mime = match extension.as_str() {
        "txt" | "md" | "csv" | "json" if !data.contains(&0) => {
            std::str::from_utf8(data)
                .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "请将文本保存为 UTF-8 后重试。"))?;
            match extension.as_str() {
                "txt" => "text/plain",
                "md" => "text/markdown",
                "csv" => "text/csv",
                _ => "application/json",
            }
        }
        "pdf" if data.starts_with(b"%PDF-") => "application/pdf",
        "png" if data.starts_with(b"\x89PNG\r\n\x1a\n") => "image/png",
        "jpg" | "jpeg" if data.starts_with(b"\xff\xd8\xff") => "image/jpeg",
        "gif" if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") => "image/gif",
        "webp" if riff && data.get(8..12) == Some(b"WEBP") => "image/webp",
        "wav" if riff && data.get(8..12) == Some(b"WAVE") && valid_wav(&data[12..]) => "audio/wav",
        "mp3" if valid_mp3(data) => "audio/mpeg",
        "m4a" | "mp4" if data.get(4..8) == Some(b"ftyp") => "audio/mp4",
        "ogg" if data.starts_with(b"OggS\0") => "audio/ogg",
        "webm" if data.starts_with(b"\x1a\x45\xdf\xa3") => "audio/webm",
        _ => {
            return Err(ApiError(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "请核对内容和扩展名。支持 TXT、MD、CSV、JSON、PDF、PNG、JPEG、GIF、WebP 和 WebM、OGG、M4A、MP4、MP3、WAV 音频。",
            ));
        }
    };
    Ok(mime)
}

fn valid_wav(mut chunks: &[u8]) -> bool {
    let mut format = false;
    while chunks.len() >= 8 {
        let length = u32::from_le_bytes(chunks[4..8].try_into().unwrap());
        let body = &chunks[8..];
        if &chunks[..4] == b"data" {
            return format
                && length > 0
                && !body.is_empty()
                && (length == u32::MAX || length as usize <= body.len());
        }
        let size = length as usize;
        if size > body.len() {
            return false;
        }
        if &chunks[..4] == b"fmt " && size >= 16 {
            format = body[2..4] != [0; 2] && body[4..8] != [0; 4];
        }
        chunks = body.get(size + size % 2..).unwrap_or_default();
    }
    false
}

fn valid_mp3(data: &[u8]) -> bool {
    let mut offset = 0;
    if data.starts_with(b"ID3") {
        if data.len() < 10 || data[6..10].iter().any(|&b| b > 127) {
            return false;
        }
        offset = 10
            + data[6..10]
                .iter()
                .fold(0usize, |acc, &b| acc * 128 + b as usize);
    }
    data.get(offset..offset + 3)
        .is_some_and(|h| h[0] == 0xff && (h[1] & 0xe6) == 0xe2)
}

fn parse_range_number(value: &str) -> Option<usize> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(value.parse().unwrap_or(usize::MAX))
}

fn parse_http_range(value: &str, size: usize) -> Option<Range<usize>> {
    let (unit, spec) = value.trim().split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (first, last) = spec.split_once('-')?;
    let span = if first.is_empty() {
        size.saturating_sub(parse_range_number(last)?)..size
    } else {
        let end = if last.is_empty() {
            size
        } else {
            parse_range_number(last)?.saturating_add(1).min(size)
        };
        parse_range_number(first)?..end
    };
    (!span.is_empty()).then_some(span)
}

fn content_disposition(name: &str, mime: &str) -> String {
    let inline = matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    ) || mime.strip_prefix("audio/").is_some_and(|sub| {
        !sub.is_empty() && sub.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    });
    let kind = if inline { "inline" } else { "attachment" };
    const FILENAME: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*');
    format!(
        "{kind}; filename*=UTF-8''{}",
        utf8_percent_encode(name, FILENAME)
    )
}

fn verify_session(tx: &Transaction<'_>, session: &AuthSession) -> FileResult<()> {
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
    Ok(())
}

fn shared_access(
    db: &Connection,
    state: &Snapshot,
    user_id: &str,
    id: &str,
    owner: &str,
) -> FileResult<bool> {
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
    Ok(query.exists(params![id, user_id, owner, state.community])?)
}

fn authorize_file(
    state: &Snapshot,
    session: &AuthSession,
    id: &str,
    storage_key: &str,
) -> FileResult<AuthorizedFile> {
    let (file, refresh_due) = {
        let mut db = state.read_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Deferred)?;
        verify_session(&tx, session)?;
        let (file, owner, due) = tx
            .query_row(
                "SELECT name, mime, size, digest, storage, length(data)=size, owner_id, due_at
                 FROM files_attachments WHERE id=? AND state='ready'
                   AND (storage=? OR storage='sqlite')",
                params![id, storage_key],
                |row| {
                    let file = AuthorizedFile {
                        attachment: Attachment {
                            id: id.to_owned(),
                            name: row.get(0)?,
                            mime: row.get(1)?,
                            size: row.get::<_, u32>(2)? as usize,
                        },
                        digest: row.get(3)?,
                        storage: row.get(4)?,
                        backup: row.get(5)?,
                    };
                    Ok((
                        file,
                        row.get::<_, String>(6)?,
                        row.get::<_, Option<i64>>(7)?,
                    ))
                },
            )
            .optional()?
            .ok_or(MISSING)?;

        let mut refresh_due = None;
        if owner != session.user_id {
            if !shared_access(&tx, state, &session.user_id, id, &owner)? {
                return Err(MISSING.into());
            }
        } else if file.storage != "sqlite"
            && due.is_some_and(|at| at < now_ms() + LIFETIME_MS - HOUR_MS)
        {
            refresh_due = due;
        }
        if !(1..=MAX_BYTES).contains(&file.attachment.size) {
            return Err(CORRUPT.into());
        }
        tx.commit()?;
        (file, refresh_due)
    };

    if let Some(due) = refresh_due {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        verify_session(&tx, session)?;
        tx.execute(
            "UPDATE files_attachments SET due_at=? WHERE id=? AND due_at=? AND state='ready'",
            params![now_ms() + LIFETIME_MS, id, due],
        )?;
        tx.commit()?;
    }
    Ok(file)
}

async fn receive_multipart(request: Request, permit: &Permit) -> FileResult<(String, Bytes)> {
    let headers = request.headers();
    if headers
        .get(header::CONTENT_LENGTH)
        .and_then(|s| s.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .is_some_and(|size| size > FORM_LIMIT as u64)
    {
        return Err(TOO_LARGE.into());
    }
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|s| s.to_str().ok())
        .ok_or(INVALID_UPLOAD)?;
    let boundary = multer::parse_boundary(content_type)?;
    if boundary.is_empty() || boundary.len() > 16384 {
        return Err(INVALID_UPLOAD.into());
    }
    let mut received = 0usize;
    let mut input = request
        .into_body()
        .into_data_stream()
        .map(|chunk| -> FileResult<Bytes> {
            let chunk = chunk.map_err(|_| INVALID_UPLOAD)?;
            received += chunk.len();
            if received > FORM_LIMIT {
                return Err(TOO_LARGE.into());
            }
            permit.charge(chunk.len())?;
            Ok(chunk)
        });
    let mut form = Multipart::new(&mut input, boundary);
    let mut file = None;
    while let Some(field) = form.next_field().await? {
        if field.index() >= 16
            || field
                .headers()
                .iter()
                .map(|(k, v)| k.as_str().len() + v.len())
                .sum::<usize>()
                > 16384
        {
            return Err(INVALID_UPLOAD.into());
        }
        if field.name() != Some("file") && field.file_name().is_none() {
            if field.bytes().await?.len() > 16384 {
                return Err(INVALID_UPLOAD.into());
            }
            continue;
        }
        if field.name() != Some("file") || file.is_some() {
            return Err(INVALID_UPLOAD.into());
        }
        let raw = field
            .file_name()
            .filter(|s| !s.is_empty())
            .ok_or(INVALID_UPLOAD)?;
        let name = normalize_filename(raw)?;
        let data = field.bytes().await?;
        if data.is_empty() {
            return Err(INVALID_UPLOAD.into());
        }
        if data.len() > MAX_BYTES {
            return Err(TOO_LARGE.into());
        }
        file = Some((name, data));
    }
    drop(form);
    while let Some(chunk) = input.next().await {
        chunk?;
    }
    file.ok_or(INVALID_UPLOAD.into())
}

async fn upload_s3(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(files): Extension<Arc<S3FilesState>>,
    request: Request,
) -> FileResult<Json<Attachment>> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(UNAUTHORIZED.into());
    }
    let permit = files.upload.acquire(&session.user_id)?;
    timeout(Duration::from_secs(120), async move {
        let _permit = permit;
        let (name, data) = receive_multipart(request, &_permit).await?;
        let mime = detect_mime(&name, &data)?;
        let id = Uuid::new_v4().to_string();
        let size = data.len();
        let digest = sha256_hex(&data);
        let storage_key = files.client.storage_key().to_owned();

        // Step 1: Reserve metadata & quota atomically.
        {
            let state_c = state.clone();
            let session_c = session.clone();
            let id_c = id.clone();
            let name_c = name.clone();
            let digest_c = digest.clone();
            let storage_c = storage_key.clone();
            spawn_blocking(move || -> FileResult<()> {
                let mut db = state_c.write_connection()?;
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                verify_session(&tx, &session_c)?;
                let created = now_ms();
                let reserved = tx.execute(
                    "INSERT INTO files_attachments
                        (id, owner_id, name, mime, size, data, created_at, storage, digest, state, due_at)
                     SELECT ?1, ?2, ?3, ?4, ?5, X'', ?6, ?7, ?8, 'writing', ?9
                     WHERE (SELECT coalesce(sum(size), 0) FROM files_attachments WHERE owner_id=?2) + ?5 <= ?10",
                    params![
                        id_c,
                        session_c.user_id,
                        name_c,
                        mime,
                        size as i64,
                        created,
                        storage_c,
                        digest_c,
                        created + RETRY_MS,
                        QUOTA_BYTES
                    ],
                )?;
                if reserved == 0 {
                    return Err(ApiError(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "附件存储空间已满，每个账号最多 256 MiB。",
                    )
                    .into());
                }
                tx.commit()?;
                Ok(())
            })
            .await
            .map_err(|_| INTERNAL_ERROR)??;
        }

        // Step 2: Upload to S3 and verify read-back.
        let put_result = files.client.put_attachment(&id, &digest, data).await;
        if let Err(err) = put_result {
            let _ = discard_s3_upload(&state, &files.client, &id, &storage_key).await;
            return Err(err.into());
        }

        // Step 3: Publish row as ready (re-checking session validity).
        let state_c = state.clone();
        let session_c = session.clone();
        let id_c = id.clone();
        let storage_c = storage_key.clone();
        let publish = spawn_blocking(move || -> FileResult<()> {
            let mut db = state_c.write_connection()?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            verify_session(&tx, &session_c)?;
            let updated = tx.execute(
                "UPDATE files_attachments SET state='ready', due_at=?1
                 WHERE id=?2 AND owner_id=?3 AND state='writing' AND storage=?4",
                params![now_ms() + LIFETIME_MS, id_c, session_c.user_id, storage_c],
            )?;
            if updated != 1 {
                return Err(CORRUPT.into());
            }
            tx.commit()?;
            Ok(())
        })
        .await
        .map_err(|_| INTERNAL_ERROR)?;

        if let Err(err) = publish {
            let _ = discard_s3_upload(&state, &files.client, &id, &storage_key).await;
            return Err(err);
        }

        Ok(Json(Attachment {
            id,
            name,
            mime: mime.to_owned(),
            size,
        }))
    })
    .await
    .map_err(|_| TIMEOUT)?
}

async fn discard_s3_upload(
    state: &Snapshot,
    client: &S3Client,
    id: &str,
    storage_key: &str,
) -> FileResult<()> {
    let id_c = id.to_owned();
    let storage_c = storage_key.to_owned();
    let state_c = state.clone();
    let marked = spawn_blocking(move || -> FileResult<bool> {
        let mut db = state_c.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE files_attachments SET state='deleting', generation=NULL, due_at=?1
             WHERE id=?2 AND storage=?3 AND state='writing'",
            params![now_ms() + RETRY_MS, id_c, storage_c],
        )?;
        tx.commit()?;
        Ok(changed == 1)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    if marked && client.delete_attachment(id).await.is_ok() {
        let id_c = id.to_owned();
        let storage_c = storage_key.to_owned();
        let state_c = state.clone();
        let _ = spawn_blocking(move || -> FileResult<()> {
            let db = state_c.write_connection()?;
            db.execute(
                "DELETE FROM files_attachments WHERE id=?1 AND state='deleting' AND storage=?2",
                params![id_c, storage_c],
            )?;
            Ok(())
        })
        .await;
    }
    Ok(())
}

async fn get_file_s3(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(files): Extension<Arc<S3FilesState>>,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> FileResult<Response> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(UNAUTHORIZED.into());
    }
    let permit = files.download.acquire(&session.user_id)?;
    let head = method == Method::HEAD;

    timeout(Duration::from_secs(60), async move {
        let _permit = permit;
        let storage_key = files.client.storage_key().to_owned();
        let object = {
            let state_c = state.clone();
            let session_c = session.clone();
            let id_c = id.clone();
            let storage_c = storage_key.clone();
            spawn_blocking(move || authorize_file(&state_c, &session_c, &id_c, &storage_c))
                .await
                .map_err(|_| INTERNAL_ERROR)??
        };

        let file = &object.attachment;
        let tag = if object.digest.is_empty() {
            &file.id
        } else {
            &object.digest
        };
        let etag = format!("\"{tag}\"");
        let mut response = Response::builder()
            .header(header::CACHE_CONTROL, "private, no-store")
            .header(header::ACCEPT_RANGES, "bytes");

        let mut byte_range = None;
        let mut size = file.size;
        if !head
            && let Some(requested) = headers.get(header::RANGE)
            && headers
                .get(header::IF_RANGE)
                .is_none_or(|v| v.is_empty() || v.as_bytes() == etag.as_bytes())
        {
            let parsed = requested
                .to_str()
                .ok()
                .and_then(|s| parse_http_range(s, file.size));
            let Some(span) = parsed.filter(|_| headers.get_all(header::RANGE).iter().count() == 1)
            else {
                return response
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{}", file.size))
                    .body(Body::empty())
                    .map_err(|_| CORRUPT.into());
            };
            size = span.len();
            response = response.status(StatusCode::PARTIAL_CONTENT).header(
                header::CONTENT_RANGE,
                format!("bytes {}-{}/{}", span.start, span.end - 1, file.size),
            );
            byte_range = Some(ByteRange {
                start: span.start,
                end: span.end - 1,
            });
        }

        if !head {
            _permit.charge(size)?;
        }

        let data: Bytes = if object.storage != "sqlite" {
            let remote = if head {
                files
                    .client
                    .head_attachment(&file.id, file.size, &object.digest)
                    .await
                    .map(|()| Bytes::new())
            } else {
                files
                    .client
                    .get_attachment(&file.id, file.size, &object.digest, byte_range)
                    .await
            };
            match remote {
                Ok(bytes) => bytes,
                Err(_) if object.backup => {
                    read_sqlite_backup(
                        &state,
                        &file.id,
                        file.size,
                        &object.digest,
                        byte_range,
                        head,
                    )
                    .await?
                }
                Err(err) => return Err(err.into()),
            }
        } else {
            read_sqlite_backup(
                &state,
                &file.id,
                file.size,
                &object.digest,
                byte_range,
                head,
            )
            .await?
        };

        // Re-authorize after S3 I/O so revocation during download cannot leak data.
        let current = {
            let state_c = state.clone();
            let session_c = session.clone();
            let id_c = id.clone();
            let storage_c = storage_key.clone();
            spawn_blocking(move || authorize_file(&state_c, &session_c, &id_c, &storage_c))
                .await
                .map_err(|_| INTERNAL_ERROR)??
        };
        if current.attachment != *file
            || (!object.digest.is_empty() && current.digest != object.digest)
        {
            return Err(MISSING.into());
        }

        let mime = if file.mime.starts_with("text/") {
            format!("{}; charset=utf-8", file.mime)
        } else {
            file.mime.clone()
        };
        response
            .header(header::CONTENT_TYPE, mime)
            .header(
                header::CONTENT_DISPOSITION,
                content_disposition(&file.name, &file.mime),
            )
            .header(header::CONTENT_LENGTH, size)
            .header(header::ETAG, etag)
            .header(
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; sandbox",
            )
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Body::from(data))
            .map_err(|_| CORRUPT.into())
    })
    .await
    .map_err(|_| TIMEOUT)?
}

async fn read_sqlite_backup(
    state: &Snapshot,
    id: &str,
    size: usize,
    digest: &str,
    range: Option<ByteRange>,
    head: bool,
) -> FileResult<Bytes> {
    if head {
        return Ok(Bytes::new());
    }
    let state_c = state.clone();
    let id_c = id.to_owned();
    let digest_c = digest.to_owned();
    spawn_blocking(move || -> FileResult<Bytes> {
        let db = state_c.read_connection()?;
        let data: Vec<u8> = db.query_row(
            "SELECT data FROM files_attachments
             WHERE id=?1 AND state='ready' AND size BETWEEN 1 AND ?2 AND length(data)=size",
            params![id_c, MAX_BYTES as i64],
            |row| row.get(0),
        )?;
        if data.len() != size || (!digest_c.is_empty() && sha256_hex(&data) != digest_c) {
            return Err(CORRUPT.into());
        }
        Ok(match range {
            Some(r) => Bytes::copy_from_slice(&data[r.start..=r.end]),
            None => Bytes::from(data),
        })
    })
    .await
    .map_err(|_| INTERNAL_ERROR)?
}

/// Build the S3-backed `/api/files` and `/api/files/{id}` router.
#[allow(private_interfaces)]
pub fn router(client: S3Client) -> Router<Snapshot> {
    let files = Arc::new(S3FilesState {
        client,
        upload: Transfers::new(3, 32, 64 * MIB),
        download: Transfers::new(6, 240, 256 * MIB),
    });
    Router::new()
        .route("/api/files", post(upload_s3))
        .route("/api/files/{id}", get(get_file_s3))
        .layer(Extension(files))
}

/// Build the S3 router from environment variables when `FILE_STORAGE=s3`.
#[allow(private_interfaces)]
pub fn router_from_env() -> Result<Option<Router<Snapshot>>, S3Error> {
    Ok(S3Client::from_env()?.map(router))
}
