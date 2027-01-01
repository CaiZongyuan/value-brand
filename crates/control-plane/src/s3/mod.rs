//! Pure Rust path-style S3 SigV4 streaming client (RustFS / Cloudflare R2 / MinIO / S3).
//! HTTP `/api/files` routing, MIME validation, rate limiting, and GC are unified under `crate::files`.
pub mod sigv4;
#[cfg(test)]
mod tests;

use std::{
    env, fmt,
    io::{self, SeekFrom},
    path::Path,
    pin::Pin,
    time::Duration,
};

use axum::{
    Router,
    body::Bytes,
    http::{HeaderName, HeaderValue, StatusCode, Uri, header},
};
use chrono::Utc;
use futures_util::{Stream, StreamExt};
use reqwest::Client;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

use crate::Snapshot;
use sigv4::{
    EMPTY_PAYLOAD_SHA256, SigV4Credentials, presign_url, sha256_hex, sign_request_with_payload_hash,
};

const STREAM_CHUNK_SIZE: usize = 64 * 1024;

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

    /// Load S3 configuration from environment variables.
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

    /// Storage key stored in `files_attachments.storage`: `'s3:' + sha256(endpoint + '/' + bucket)`.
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

/// Buffered object payload and metadata returned by `S3Client::get_object`.
#[derive(Clone, Debug)]
pub struct S3Object {
    pub bytes: Bytes,
    pub content_length: Option<usize>,
    pub content_range: Option<String>,
    pub sha256_meta: Option<String>,
    pub etag: Option<String>,
}

/// Streaming object payload and metadata returned by `S3Client::get_object_stream`.
pub struct S3ObjectStream {
    pub stream: Pin<Box<dyn Stream<Item = io::Result<Bytes>> + Send + 'static>>,
    pub content_length: Option<u64>,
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

/// Pure Rust AWS SigV4 path-style S3 client with streaming PUT and GET support.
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
            .read_timeout(Duration::from_secs(30))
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

    pub(crate) fn attachment_key(id: &str) -> Result<String, S3Error> {
        if !(1..=128).contains(&id.len())
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err(S3Error::Integrity("invalid attachment id".into()));
        }
        Ok(format!("attachments/{id}"))
    }

    fn build_signed_request(
        &self,
        method: reqwest::Method,
        key: &str,
        extra_headers: &[(String, String)],
        payload_sha256: &str,
    ) -> Result<reqwest::RequestBuilder, S3Error> {
        self.build_signed_request_with_query(method, key, &[], extra_headers, payload_sha256)
    }

    fn build_signed_request_with_query(
        &self,
        method: reqwest::Method,
        key: &str,
        query: &[(&str, &str)],
        extra_headers: &[(String, String)],
        payload_sha256: &str,
    ) -> Result<reqwest::RequestBuilder, S3Error> {
        let path = self.object_path(key);
        let url = if query.is_empty() {
            format!("{}{}", self.config.endpoint, sigv4::canonical_uri(&path))
        } else {
            format!(
                "{}{}?{}",
                self.config.endpoint,
                sigv4::canonical_uri(&path),
                sigv4::canonical_query_string(query)
            )
        };
        let mut sign_headers: Vec<(&str, &str)> = Vec::with_capacity(extra_headers.len() + 1);
        sign_headers.push(("host", &self.host));
        for (k, v) in extra_headers {
            sign_headers.push((k.as_str(), v.as_str()));
        }
        let signed = sign_request_with_payload_hash(
            method.as_str(),
            &path,
            query,
            &sign_headers,
            payload_sha256,
            &self.config.access_key_id,
            &self.config.secret_access_key,
            &self.config.region,
            "s3",
            Utc::now(),
        );
        let mut req = self
            .http
            .request(method, &url)
            .header(header::HOST, &self.host)
            .header("x-amz-date", &signed.amz_date)
            .header("x-amz-content-sha256", &signed.payload_sha256)
            .header(header::AUTHORIZATION, &signed.authorization);
        for (k, v) in extra_headers {
            let name =
                HeaderName::from_bytes(k.as_bytes()).map_err(|e| S3Error::Http(e.to_string()))?;
            let val = HeaderValue::from_str(v).map_err(|e| S3Error::Http(e.to_string()))?;
            req = req.header(name, val);
        }
        Ok(req)
    }

    async fn send_signed(
        &self,
        method: reqwest::Method,
        key: &str,
        extra_headers: Vec<(String, String)>,
        body: Bytes,
    ) -> Result<reqwest::Response, S3Error> {
        self.send_signed_with_query(method, key, &[], extra_headers, body)
            .await
    }

    async fn send_signed_with_query(
        &self,
        method: reqwest::Method,
        key: &str,
        query: &[(&str, &str)],
        extra_headers: Vec<(String, String)>,
        body: Bytes,
    ) -> Result<reqwest::Response, S3Error> {
        let payload_sha256 = if body.is_empty() {
            EMPTY_PAYLOAD_SHA256.to_owned()
        } else {
            sha256_hex(&body)
        };
        let mut last_err = None;
        for attempt in 0..2 {
            let mut req = self.build_signed_request_with_query(
                method.clone(),
                key,
                query,
                &extra_headers,
                &payload_sha256,
            )?;
            if !body.is_empty()
                || method == reqwest::Method::PUT
                || method == reqwest::Method::POST
            {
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

    /// Put an arbitrary object key into the configured bucket from an in-memory buffer.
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

    /// Stream a staged file directly into S3 in bounded 64 KiB chunks using `reqwest::Body::wrap_stream`
    /// with a pre-computed exact `x-amz-content-sha256` signature (zero full-RAM buffering, retries on 5xx).
    #[allow(clippy::too_many_arguments)]
    pub async fn put_object_from_file(
        &self,
        key: &str,
        path: &Path,
        content_length: u64,
        payload_sha256: &str,
        sha256_meta: Option<&str>,
        content_type: &str,
        cache_control: Option<&str>,
    ) -> Result<(), S3Error> {
        let mut headers = vec![
            ("content-type".to_owned(), content_type.to_owned()),
            ("content-length".to_owned(), content_length.to_string()),
        ];
        if let Some(cc) = cache_control {
            headers.push(("cache-control".to_owned(), cc.to_owned()));
        }
        if let Some(digest) = sha256_meta {
            headers.push(("x-amz-meta-sha256".to_owned(), digest.to_owned()));
        }
        let mut last_err = None;
        for attempt in 0..2 {
            let file = tokio::fs::File::open(path)
                .await
                .map_err(|e| S3Error::Http(e.to_string()))?;
            let stream = ReaderStream::with_capacity(file, STREAM_CHUNK_SIZE);
            let req = self
                .build_signed_request(reqwest::Method::PUT, key, &headers, payload_sha256)?
                .body(reqwest::Body::wrap_stream(stream));
            match req.send().await {
                Ok(resp) => {
                    let status = resp.status();
                    if status.is_server_error() && attempt == 0 {
                        last_err = Some(S3Error::Status(status.as_u16(), "upstream 5xx".into()));
                        continue;
                    }
                    if !status.is_success() {
                        let text = resp.text().await.unwrap_or_default();
                        return Err(S3Error::Status(status.as_u16(), text));
                    }
                    return Ok(());
                }
                Err(err) => {
                    last_err = Some(S3Error::Http(err.to_string()));
                    if attempt == 0 {
                        continue;
                    }
                }
            }
        }
        Err(last_err.unwrap_or_else(|| S3Error::Http("streaming PUT failed".into())))
    }

    /// Stream an object (optionally with an inclusive byte range for HTTP 206 Partial Content).
    pub async fn get_object_stream(
        &self,
        key: &str,
        range: Option<ByteRange>,
    ) -> Result<S3ObjectStream, S3Error> {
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
            .and_then(|s| s.parse::<u64>().ok());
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
        let stream = resp
            .bytes_stream()
            .map(|res| res.map_err(io::Error::other));
        Ok(S3ObjectStream {
            stream: Box::pin(stream),
            content_length,
            content_range,
            sha256_meta,
            etag,
        })
    }

    /// Get an object buffered in memory (convenience helper for small payloads and tests).
    pub async fn get_object(
        &self,
        key: &str,
        range: Option<ByteRange>,
    ) -> Result<S3Object, S3Error> {
        let mut obj = self.get_object_stream(key, range).await?;
        let mut buf = Vec::with_capacity(obj.content_length.unwrap_or(0) as usize);
        while let Some(chunk) = obj.stream.next().await {
            let chunk = chunk.map_err(|e| S3Error::Http(e.to_string()))?;
            buf.extend_from_slice(&chunk);
        }
        Ok(S3Object {
            bytes: Bytes::from(buf),
            content_length: obj.content_length.map(|n| n as usize),
            content_range: obj.content_range,
            sha256_meta: obj.sha256_meta,
            etag: obj.etag,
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

    /// Put an attachment from bytes using exact SigV4 `x-amz-content-sha256` verification
    /// (no full-RAM read-back GET after upload).
    pub async fn put_attachment(
        &self,
        id: &str,
        digest: &str,
        data: impl Into<Bytes>,
    ) -> Result<(), S3Error> {
        let key = Self::attachment_key(id)?;
        let bytes = data.into();
        if !digest.is_empty() && sha256_hex(&bytes) != digest {
            return Err(S3Error::Integrity("payload sha256 mismatch".into()));
        }
        self.put_object(
            &key,
            bytes,
            Some(digest),
            "application/octet-stream",
            Some("private, no-store"),
        )
        .await
    }

    /// Stream an attachment from a staged file directly to S3 (zero full-RAM buffer, no read-back).
    pub async fn put_attachment_from_file(
        &self,
        id: &str,
        path: &Path,
        size: u64,
        digest: &str,
    ) -> Result<(), S3Error> {
        let key = Self::attachment_key(id)?;
        self.put_object_from_file(
            &key,
            path,
            size,
            digest,
            Some(digest),
            "application/octet-stream",
            Some("private, no-store"),
        )
        .await
    }

    /// Stream an attachment and validate headers (`Content-Length`, `x-amz-meta-sha256`, `Content-Range`).
    pub async fn get_attachment_stream(
        &self,
        id: &str,
        size: u64,
        digest: &str,
        range: Option<ByteRange>,
    ) -> Result<S3ObjectStream, S3Error> {
        let key = Self::attachment_key(id)?;
        let obj = self.get_object_stream(&key, range).await?;
        let expected_len = range.map_or(size, |r| r.len() as u64);
        if obj.content_length != Some(expected_len) {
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
        }
        Ok(obj)
    }

    /// Get an attachment into memory and validate content-length, metadata, range, and SHA-256.
    pub async fn get_attachment(
        &self,
        id: &str,
        size: usize,
        digest: &str,
        range: Option<ByteRange>,
    ) -> Result<Bytes, S3Error> {
        let mut obj = self
            .get_attachment_stream(id, size as u64, digest, range)
            .await?;
        let expected_len = range.map_or(size, |r| r.len());
        let mut buf = Vec::with_capacity(expected_len);
        while let Some(chunk) = obj.stream.next().await {
            let chunk = chunk.map_err(|e| S3Error::Http(e.to_string()))?;
            buf.extend_from_slice(&chunk);
        }
        if buf.len() != expected_len {
            return Err(S3Error::Integrity("content length mismatch".into()));
        }
        if range.is_none() && !digest.is_empty() && sha256_hex(&buf) != digest {
            return Err(S3Error::Integrity("payload sha256 mismatch".into()));
        }
        Ok(Bytes::from(buf))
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

    /// Initiate an S3 Multipart Upload (`POST /{bucket}/{key}?uploads=`) and return `<UploadId>`.
    pub async fn create_multipart_upload(
        &self,
        key: &str,
        content_type: &str,
    ) -> Result<String, S3Error> {
        self.create_multipart_upload_with_headers(key, content_type, None, None)
            .await
    }

    async fn create_multipart_upload_with_headers(
        &self,
        key: &str,
        content_type: &str,
        sha256_meta: Option<&str>,
        cache_control: Option<&str>,
    ) -> Result<String, S3Error> {
        let mut headers = vec![("content-type".to_owned(), content_type.to_owned())];
        if let Some(cc) = cache_control {
            headers.push(("cache-control".to_owned(), cc.to_owned()));
        }
        if let Some(digest) = sha256_meta {
            headers.push(("x-amz-meta-sha256".to_owned(), digest.to_owned()));
        }
        let resp = self
            .send_signed_with_query(
                reqwest::Method::POST,
                key,
                &[("uploads", "")],
                headers,
                Bytes::new(),
            )
            .await?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(S3Error::Status(status.as_u16(), text));
        }
        extract_xml_tag(&text, "UploadId")
            .filter(|id| !id.is_empty())
            .ok_or_else(|| S3Error::Integrity("S3 CreateMultipartUpload missing <UploadId>".into()))
    }

    /// Upload a single multipart part stream (`PUT /{bucket}/{key}?partNumber=N&uploadId=ID`)
    /// with exact `Content-Length` and `x-amz-content-sha256`. Returns the part `ETag`.
    pub async fn upload_part_stream(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u32,
        body: reqwest::Body,
        content_length: u64,
        content_sha256: &str,
    ) -> Result<String, S3Error> {
        if !(1..=10_000).contains(&part_number) || upload_id.is_empty() {
            return Err(S3Error::Integrity(
                "invalid multipart part number or upload id".into(),
            ));
        }
        let part_str = part_number.to_string();
        let query = [("partNumber", part_str.as_str()), ("uploadId", upload_id)];
        let headers = vec![("content-length".to_owned(), content_length.to_string())];
        let req = self
            .build_signed_request_with_query(
                reqwest::Method::PUT,
                key,
                &query,
                &headers,
                content_sha256,
            )?
            .body(body);
        let resp = req.send().await.map_err(|e| S3Error::Http(e.to_string()))?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(S3Error::Status(status.as_u16(), text));
        }
        let etag = resp
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| S3Error::Integrity("S3 UploadPart response missing ETag".into()))?;
        Ok(etag)
    }

    /// Complete an S3 Multipart Upload (`POST /{bucket}/{key}?uploadId=ID`) by submitting
    /// `<CompleteMultipartUpload>` XML with all `(part_number, etag)` pairs in ascending order.
    pub async fn complete_multipart_upload(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> Result<(), S3Error> {
        if upload_id.is_empty() || parts.is_empty() {
            return Err(S3Error::Integrity(
                "cannot complete multipart upload with empty upload id or parts".into(),
            ));
        }
        let mut sorted = parts.to_vec();
        sorted.sort_by_key(|(num, _)| *num);
        let mut xml = String::from(
            r#"<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">"#,
        );
        for (part_number, etag) in sorted {
            xml.push_str("<Part><PartNumber>");
            xml.push_str(&part_number.to_string());
            xml.push_str("</PartNumber><ETag>");
            xml.push_str(&escape_xml_text(&etag));
            xml.push_str("</ETag></Part>");
        }
        xml.push_str("</CompleteMultipartUpload>");

        let body = Bytes::from(xml);
        let headers = vec![
            ("content-type".to_owned(), "application/xml".to_owned()),
            ("content-length".to_owned(), body.len().to_string()),
        ];
        let resp = self
            .send_signed_with_query(
                reqwest::Method::POST,
                key,
                &[("uploadId", upload_id)],
                headers,
                body,
            )
            .await?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() || text.contains("<Error>") {
            return Err(S3Error::Status(status.as_u16(), text));
        }
        Ok(())
    }

    /// Abort an in-progress S3 Multipart Upload (`DELETE /{bucket}/{key}?uploadId=ID`).
    pub async fn abort_multipart_upload(&self, key: &str, upload_id: &str) -> Result<(), S3Error> {
        if upload_id.is_empty() {
            return Ok(());
        }
        let resp = self
            .send_signed_with_query(
                reqwest::Method::DELETE,
                key,
                &[("uploadId", upload_id)],
                Vec::new(),
                Bytes::new(),
            )
            .await?;
        let status = resp.status();
        if status.is_success() || status == StatusCode::NOT_FOUND {
            return Ok(());
        }
        let text = resp.text().await.unwrap_or_default();
        Err(S3Error::Status(status.as_u16(), text))
    }

    /// Generate an AWS SigV4 presigned GET URL for an object key.
    pub fn presign_get_url(&self, key: &str, expires_secs: u64) -> Result<String, S3Error> {
        self.presign_url_at("GET", key, expires_secs, Utc::now().timestamp())
    }

    /// Generate an AWS SigV4 presigned PUT URL for an object key.
    pub fn presign_put_url(&self, key: &str, expires_secs: u64) -> Result<String, S3Error> {
        self.presign_url_at("PUT", key, expires_secs, Utc::now().timestamp())
    }

    /// Generate a deterministic SigV4 presigned URL at an explicit UNIX timestamp.
    pub fn presign_url_at(
        &self,
        method: &str,
        key: &str,
        expires_secs: u64,
        now_secs: i64,
    ) -> Result<String, S3Error> {
        let path = self.object_path(key);
        let url = format!("{}{}", self.config.endpoint, sigv4::canonical_uri(&path));
        let creds = SigV4Credentials {
            access_key_id: &self.config.access_key_id,
            secret_access_key: &self.config.secret_access_key,
            region: &self.config.region,
            service: "s3",
        };
        presign_url(&creds, method, &url, expires_secs, now_secs).map_err(S3Error::Config)
    }

    /// Stream a staged file into S3 using S3 Multipart Upload in bounded `part_size` slices
    /// (O(64 KiB) RAM per part), guaranteeing `abort_multipart_upload` if any part or
    /// completion request fails.
    #[allow(clippy::too_many_arguments)]
    pub async fn put_object_multipart_from_file(
        &self,
        key: &str,
        path: &Path,
        total_size: u64,
        sha256_meta: Option<&str>,
        content_type: &str,
        cache_control: Option<&str>,
        part_size: u64,
    ) -> Result<(), S3Error> {
        if total_size == 0 || part_size == 0 {
            return Err(S3Error::Integrity(
                "multipart upload requires non-zero size and part size".into(),
            ));
        }
        let upload_id = self
            .create_multipart_upload_with_headers(key, content_type, sha256_meta, cache_control)
            .await?;

        let result: Result<(), S3Error> = async {
            let mut parts: Vec<(u32, String)> = Vec::new();
            let mut offset = 0u64;
            let mut part_number = 1u32;
            while offset < total_size {
                if part_number > 10_000 {
                    return Err(S3Error::Integrity(
                        "multipart upload exceeds S3 10000-part limit".into(),
                    ));
                }
                let len = (total_size - offset).min(part_size);
                let part_sha256 = hash_file_slice(path, offset, len).await?;
                let mut file = tokio::fs::File::open(path)
                    .await
                    .map_err(|e| S3Error::Http(e.to_string()))?;
                file.seek(SeekFrom::Start(offset))
                    .await
                    .map_err(|e| S3Error::Http(e.to_string()))?;
                let limited = file.take(len);
                let stream = ReaderStream::with_capacity(limited, STREAM_CHUNK_SIZE);
                let etag = self
                    .upload_part_stream(
                        key,
                        &upload_id,
                        part_number,
                        reqwest::Body::wrap_stream(stream),
                        len,
                        &part_sha256,
                    )
                    .await?;
                parts.push((part_number, etag));
                offset += len;
                part_number += 1;
            }
            self.complete_multipart_upload(key, &upload_id, &parts).await
        }
        .await;

        if result.is_err() {
            let _ = self.abort_multipart_upload(key, &upload_id).await;
        }
        result
    }

    /// Stream an attachment from a staged file using S3 Multipart Upload.
    pub async fn put_attachment_multipart_from_file(
        &self,
        id: &str,
        path: &Path,
        size: u64,
        digest: &str,
        part_size: u64,
    ) -> Result<(), S3Error> {
        let key = Self::attachment_key(id)?;
        self.put_object_multipart_from_file(
            &key,
            path,
            size,
            Some(digest),
            "application/octet-stream",
            Some("private, no-store"),
            part_size,
        )
        .await
    }
}

async fn hash_file_slice(path: &Path, offset: u64, len: u64) -> Result<String, S3Error> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|e| S3Error::Http(e.to_string()))?;
    file.seek(SeekFrom::Start(offset))
        .await
        .map_err(|e| S3Error::Http(e.to_string()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_CHUNK_SIZE];
    let mut remaining = len;
    while remaining > 0 {
        let to_read = (remaining as usize).min(buf.len());
        let n = file
            .read(&mut buf[..to_read])
            .await
            .map_err(|e| S3Error::Http(e.to_string()))?;
        if n == 0 {
            return Err(S3Error::Integrity("staged file truncated during hash".into()));
        }
        hasher.update(&buf[..n]);
        remaining -= n as u64;
    }
    Ok(hex::encode(hasher.finalize()))
}

fn escape_xml_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
    let open_prefix = format!("<{tag}");
    let close_tag = format!("</{tag}>");
    let start_idx = xml.find(&open_prefix)?;
    let after_open = &xml[start_idx + open_prefix.len()..];
    let gt_offset = after_open.find('>')?;
    let content_start = start_idx + open_prefix.len() + gt_offset + 1;
    let end_rel = xml[content_start..].find(&close_tag)?;
    let raw = xml[content_start..content_start + end_rel].trim();
    Some(
        raw.replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'"),
    )
}

/// Build the unified `/api/files` router backed by `S3Client`.
#[allow(private_interfaces)]
pub fn router(client: S3Client) -> Router<Snapshot> {
    crate::files::routes_for_s3(client)
}
