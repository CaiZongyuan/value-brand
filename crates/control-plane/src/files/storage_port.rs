//! Lean internal StoragePort unifying Local FS and streaming S3 backends (ADR 0029).
use std::{
    future::Future,
    io::{self, SeekFrom},
    ops::Range,
    path::{Path, PathBuf},
    pin::Pin,
    task::{Context, Poll},
};

use axum::body::Bytes;
use futures_util::{Stream, StreamExt};
use sha2::{Digest, Sha256};
use tokio::{
    fs::{self, File, OpenOptions},
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};
use tokio_util::io::ReaderStream;
use uuid::Uuid;

use super::{CORRUPT, Result, storage::object_path};
use crate::s3::{ByteRange, S3Client};

pub(crate) const STREAM_CHUNK_SIZE: usize = 64 * 1024;
pub(crate) const MULTIPART_THRESHOLD_BYTES: u64 = 16 * 1024 * 1024;
pub(crate) const DEFAULT_MULTIPART_PART_SIZE_BYTES: u64 = 8 * 1024 * 1024;

pub(crate) type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub(crate) type ByteStream = Pin<Box<dyn Stream<Item = io::Result<Bytes>> + Send + 'static>>;

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct StorageCapabilities {
    pub streaming_upload: bool,
    pub streaming_download: bool,
    pub range_reads: bool,
    pub presigned_urls: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ObjectMeta {
    pub size: u64,
    pub digest: Option<String>,
}

/// Staged object residing in a local `0o600` temporary file with pre-computed SHA-256.
/// Automatically removes the temporary `.part` file on drop unless committed via rename.
pub(crate) struct StagedObject {
    path: PathBuf,
    pub size: u64,
    pub digest: String,
    committed: bool,
}

impl StagedObject {
    pub(crate) fn new(path: PathBuf, size: u64, digest: String) -> Self {
        Self {
            path,
            size,
            digest,
            committed: false,
        }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn mark_committed(&mut self) {
        self.committed = true;
    }
}

impl Drop for StagedObject {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

pub(crate) async fn ensure_staging_dir(staging_dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        builder.mode(0o700);
    }
    builder.recursive(true).create(staging_dir).await
}

pub(crate) async fn create_staging_file(staging_dir: &Path) -> io::Result<(PathBuf, File)> {
    ensure_staging_dir(staging_dir).await?;
    let path = staging_dir.join(format!("{}.part", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        options.mode(0o600);
    }
    let file = options.create_new(true).write(true).open(&path).await?;
    Ok((path, file))
}

async fn stage_stream_to_dir(staging_dir: &Path, mut stream: ByteStream) -> Result<StagedObject> {
    let (path, mut file) = create_staging_file(staging_dir).await?;
    let write_result: Result<(u64, String)> = async {
        let mut hasher = Sha256::new();
        let mut size = 0u64;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            hasher.update(&chunk);
            file.write_all(&chunk).await?;
            size = size
                .checked_add(chunk.len() as u64)
                .ok_or(CORRUPT)?;
        }
        file.sync_all().await?;
        drop(file);
        Ok((size, hex::encode(hasher.finalize())))
    }
    .await;
    match write_result {
        Ok((size, digest)) => Ok(StagedObject::new(path, size, digest)),
        Err(err) => {
            let _ = fs::remove_file(&path).await;
            Err(err)
        }
    }
}

/// Zero-copy stream wrapper enforcing exact byte length and (for full reads) incremental SHA-256.
pub(crate) struct VerifyingStream {
    inner: ByteStream,
    expected_size: u64,
    seen: u64,
    expected_digest: Option<String>,
    hasher: Option<Sha256>,
    done: bool,
}

impl VerifyingStream {
    pub(crate) fn new(
        inner: ByteStream,
        expected_size: u64,
        expected_digest: Option<&str>,
    ) -> Self {
        let digest = expected_digest
            .filter(|d| !d.is_empty())
            .map(str::to_owned);
        let hasher = digest.as_ref().map(|_| Sha256::new());
        Self {
            inner,
            expected_size,
            seen: 0,
            expected_digest: digest,
            hasher,
            done: false,
        }
    }
}

impl Stream for VerifyingStream {
    type Item = io::Result<Bytes>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        if this.done {
            return Poll::Ready(None);
        }
        match this.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(Ok(chunk))) => {
                this.seen = this.seen.saturating_add(chunk.len() as u64);
                if this.seen > this.expected_size {
                    this.done = true;
                    return Poll::Ready(Some(Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "object stream exceeded expected size",
                    ))));
                }
                if let Some(hasher) = this.hasher.as_mut() {
                    hasher.update(&chunk);
                }
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(err))) => {
                this.done = true;
                Poll::Ready(Some(Err(err)))
            }
            Poll::Ready(None) => {
                this.done = true;
                if this.seen != this.expected_size {
                    return Poll::Ready(Some(Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "object stream truncated",
                    ))));
                }
                if let (Some(expected), Some(hasher)) =
                    (this.expected_digest.as_deref(), this.hasher.take())
                    && hex::encode(hasher.finalize()) != expected
                {
                    return Poll::Ready(Some(Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "object stream sha256 mismatch",
                    ))));
                }
                Poll::Ready(None)
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

/// Unified internal storage abstraction for Local FS and S3-compatible object stores.
pub(crate) trait StoragePort: Send + Sync {
    fn storage_key(&self) -> &str;
    fn staging_dir(&self) -> &Path;
    #[allow(dead_code)]
    fn capabilities(&self) -> StorageCapabilities;

    fn stat<'a>(
        &'a self,
        key: &'a str,
        expected_size: u64,
        expected_digest: &'a str,
    ) -> BoxFuture<'a, Result<ObjectMeta>>;

    fn open_read_range<'a>(
        &'a self,
        key: &'a str,
        expected_size: u64,
        expected_digest: &'a str,
        range: Option<Range<u64>>,
    ) -> BoxFuture<'a, Result<ByteStream>>;

    fn stage_from_stream<'a>(
        &'a self,
        stream: ByteStream,
    ) -> BoxFuture<'a, Result<StagedObject>>;

    fn commit_stage<'a>(
        &'a self,
        key: &'a str,
        staged: &'a mut StagedObject,
    ) -> BoxFuture<'a, Result<()>>;

    fn put_staged<'a>(
        &'a self,
        key: &'a str,
        staged: &'a mut StagedObject,
    ) -> BoxFuture<'a, Result<()>> {
        self.commit_stage(key, staged)
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<()>>;
}

pub(crate) struct LocalFsStorage {
    root: PathBuf,
    staging: PathBuf,
}

impl LocalFsStorage {
    pub(crate) fn new(root: PathBuf) -> Self {
        let staging = root.join(".staging");
        Self { root, staging }
    }
}

impl StoragePort for LocalFsStorage {
    fn storage_key(&self) -> &str {
        "local"
    }

    fn staging_dir(&self) -> &Path {
        &self.staging
    }

    fn capabilities(&self) -> StorageCapabilities {
        StorageCapabilities {
            streaming_upload: true,
            streaming_download: true,
            range_reads: true,
            presigned_urls: false,
        }
    }

    fn stat<'a>(
        &'a self,
        key: &'a str,
        expected_size: u64,
        _expected_digest: &'a str,
    ) -> BoxFuture<'a, Result<ObjectMeta>> {
        Box::pin(async move {
            let path = object_path(&self.root, key)?;
            let meta = fs::symlink_metadata(&path).await?;
            if !meta.is_file() || meta.len() != expected_size {
                return Err(CORRUPT.into());
            }
            Ok(ObjectMeta {
                size: meta.len(),
                digest: None,
            })
        })
    }

    fn open_read_range<'a>(
        &'a self,
        key: &'a str,
        expected_size: u64,
        expected_digest: &'a str,
        range: Option<Range<u64>>,
    ) -> BoxFuture<'a, Result<ByteStream>> {
        Box::pin(async move {
            let path = object_path(&self.root, key)?;
            if !fs::symlink_metadata(&path).await?.is_file() {
                return Err(CORRUPT.into());
            }
            let mut file = File::open(&path).await?;
            if file.metadata().await?.len() != expected_size {
                return Err(CORRUPT.into());
            }
            let full = range.is_none();
            let span = range.unwrap_or(0..expected_size);
            if span.start > span.end || span.end > expected_size {
                return Err(CORRUPT.into());
            }
            let span_len = span.end - span.start;
            if span.start != 0 {
                file.seek(SeekFrom::Start(span.start)).await?;
            }
            let limited = file.take(span_len);
            let reader: ByteStream = Box::pin(ReaderStream::with_capacity(limited, STREAM_CHUNK_SIZE));
            let verify_digest = full.then_some(expected_digest);
            Ok(Box::pin(VerifyingStream::new(reader, span_len, verify_digest)) as ByteStream)
        })
    }

    fn stage_from_stream<'a>(
        &'a self,
        stream: ByteStream,
    ) -> BoxFuture<'a, Result<StagedObject>> {
        Box::pin(async move { stage_stream_to_dir(&self.staging, stream).await })
    }

    fn commit_stage<'a>(
        &'a self,
        key: &'a str,
        staged: &'a mut StagedObject,
    ) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let dest = object_path(&self.root, key)?;
            fs::rename(staged.path(), dest).await?;
            staged.mark_committed();
            Ok(())
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let path = object_path(&self.root, key)?;
            match fs::remove_file(&path).await {
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                result => result.map_err(Into::into),
            }
        })
    }
}

pub(crate) struct S3Storage {
    client: S3Client,
    staging: PathBuf,
    multipart_threshold_bytes: u64,
    multipart_part_size_bytes: u64,
}

impl S3Storage {
    pub(crate) fn new(client: S3Client, root: PathBuf) -> Self {
        let staging = root.join(".staging");
        Self {
            client,
            staging,
            multipart_threshold_bytes: MULTIPART_THRESHOLD_BYTES,
            multipart_part_size_bytes: DEFAULT_MULTIPART_PART_SIZE_BYTES,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_multipart_config(
        mut self,
        threshold_bytes: u64,
        part_size_bytes: u64,
    ) -> Self {
        self.multipart_threshold_bytes = threshold_bytes;
        self.multipart_part_size_bytes = part_size_bytes.max(1);
        self
    }
}

impl StoragePort for S3Storage {
    fn storage_key(&self) -> &str {
        self.client.storage_key()
    }

    fn staging_dir(&self) -> &Path {
        &self.staging
    }

    fn capabilities(&self) -> StorageCapabilities {
        StorageCapabilities {
            streaming_upload: true,
            streaming_download: true,
            range_reads: true,
            presigned_urls: true,
        }
    }

    fn stat<'a>(
        &'a self,
        key: &'a str,
        expected_size: u64,
        expected_digest: &'a str,
    ) -> BoxFuture<'a, Result<ObjectMeta>> {
        Box::pin(async move {
            let size = usize::try_from(expected_size).map_err(|_| CORRUPT)?;
            self.client
                .head_attachment(key, size, expected_digest)
                .await
                .map_err(|_| CORRUPT)?;
            Ok(ObjectMeta {
                size: expected_size,
                digest: (!expected_digest.is_empty()).then(|| expected_digest.to_owned()),
            })
        })
    }

    fn open_read_range<'a>(
        &'a self,
        key: &'a str,
        expected_size: u64,
        expected_digest: &'a str,
        range: Option<Range<u64>>,
    ) -> BoxFuture<'a, Result<ByteStream>> {
        Box::pin(async move {
            let full = range.is_none();
            let byte_range = match range {
                Some(span) => {
                    if span.is_empty() || span.end > expected_size {
                        return Err(CORRUPT.into());
                    }
                    let start = usize::try_from(span.start).map_err(|_| CORRUPT)?;
                    let end = usize::try_from(span.end - 1).map_err(|_| CORRUPT)?;
                    Some(ByteRange { start, end })
                }
                None => None,
            };
            let expected_len = byte_range.map_or(expected_size, |r| r.len() as u64);
            let obj = self
                .client
                .get_attachment_stream(key, expected_size, expected_digest, byte_range)
                .await
                .map_err(|_| CORRUPT)?;
            let verify_digest = full.then_some(expected_digest);
            Ok(Box::pin(VerifyingStream::new(obj.stream, expected_len, verify_digest))
                as ByteStream)
        })
    }

    fn stage_from_stream<'a>(
        &'a self,
        stream: ByteStream,
    ) -> BoxFuture<'a, Result<StagedObject>> {
        Box::pin(async move { stage_stream_to_dir(&self.staging, stream).await })
    }

    fn commit_stage<'a>(
        &'a self,
        key: &'a str,
        staged: &'a mut StagedObject,
    ) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            if staged.size > self.multipart_threshold_bytes {
                self.client
                    .put_attachment_multipart_from_file(
                        key,
                        staged.path(),
                        staged.size,
                        &staged.digest,
                        self.multipart_part_size_bytes,
                    )
                    .await
                    .map_err(|_| CORRUPT)?;
            } else {
                self.client
                    .put_attachment_from_file(key, staged.path(), staged.size, &staged.digest)
                    .await
                    .map_err(|_| CORRUPT)?;
            }
            // Leave staged.committed = false so the temporary local .part file is removed on Drop.
            Ok(())
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            self.client
                .delete_attachment(key)
                .await
                .map_err(|_| CORRUPT)?;
            Ok(())
        })
    }
}
