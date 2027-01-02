use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    io,
    path::Path,
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::{Duration, Instant},
};

use axum::{
    body::Bytes,
    extract::Request,
    http::{StatusCode, header},
};
use futures_util::{Stream, StreamExt};
use multer::Multipart;
use sha2::{Digest, Sha256};
use tokio::{fs, io::AsyncWriteExt, task::spawn_blocking};

use super::{
    Error, MAX_BYTES, Result, formats,
    storage_port::{ByteStream, STREAM_CHUNK_SIZE, StagedObject, create_staging_file},
};
use crate::{ApiError, INTERNAL_ERROR};

const WINDOW: Duration = Duration::from_secs(60);
const FORM_LIMIT: usize = MAX_BYTES + 16384;
const TOO_LARGE: ApiError = ApiError(StatusCode::PAYLOAD_TOO_LARGE, "每个附件最大 8 MiB。");
const INVALID: ApiError = ApiError(StatusCode::BAD_REQUEST, "请上传一个非空文件。");

struct Usage {
    active: usize,
    requests: usize,
    bytes: usize,
    until: Instant,
    byte_window: VecDeque<(Instant, usize)>,
}

impl Usage {
    fn prune_bytes(&mut self, now: Instant) {
        while let Some(&(at, n)) = self.byte_window.front() {
            if now.saturating_duration_since(at) >= WINDOW {
                self.byte_window.pop_front();
                self.bytes = self.bytes.saturating_sub(n);
            } else {
                break;
            }
        }
    }

    fn wait_for_bytes(&self, now: Instant, needed: usize, limit: usize) -> Duration {
        let mut freed = 0usize;
        let deficit = (self.bytes + needed).saturating_sub(limit);
        for &(at, n) in &self.byte_window {
            freed += n;
            if freed >= deficit {
                return (at + WINDOW)
                    .saturating_duration_since(now)
                    .max(Duration::from_millis(1));
            }
        }
        self.until
            .saturating_duration_since(now)
            .max(Duration::from_millis(1))
    }
}

#[derive(Default)]
struct Counters {
    active: usize,
    accounts: HashMap<String, Usage>,
    sweep: Option<Instant>,
}

pub(super) struct Transfers {
    concurrency: usize,
    requests: usize,
    bytes: usize,
    counters: Mutex<Counters>,
}

impl Transfers {
    pub fn new(concurrency: usize, requests: usize, bytes: usize) -> Arc<Self> {
        Arc::new(Self {
            concurrency,
            requests,
            bytes,
            counters: Mutex::default(),
        })
    }

    pub fn acquire(self: &Arc<Self>, owner: &str) -> Result<Permit> {
        let mut counters = self.counters.lock().map_err(|_| INTERNAL_ERROR)?;
        let now = Instant::now();
        if counters.sweep.is_none_or(|at| now >= at) {
            counters.accounts.retain(|_, usage| {
                usage.prune_bytes(now);
                usage.active > 0 || usage.until > now || !usage.byte_window.is_empty()
            });
            counters.sweep = Some(now + WINDOW);
        }
        if counters.active >= self.concurrency * 4 {
            return Err(Error::Throttled(2));
        }
        let usage = counters
            .accounts
            .entry(owner.into())
            .or_insert_with(|| Usage {
                active: 0,
                requests: 0,
                bytes: 0,
                until: now,
                byte_window: VecDeque::new(),
            });
        usage.prune_bytes(now);
        if usage.until <= now {
            usage.requests = 0;
            usage.until = now + WINDOW;
        }
        if usage.active >= self.concurrency {
            return Err(Error::Throttled(2));
        }
        usage.requests += 1;
        if usage.requests > self.requests {
            let wait = usage.until.saturating_duration_since(now);
            return Err(Error::Throttled(wait.as_secs_f64().ceil().max(1.0) as u64));
        }
        usage.active += 1;
        counters.active += 1;
        Ok(Permit {
            limits: self.clone(),
            owner: owner.into(),
        })
    }

    fn charge_now(&self, usage: &mut Usage, size: usize, now: Instant) -> Result<()> {
        usage.prune_bytes(now);
        if usage.bytes + size > self.bytes {
            let wait = usage.wait_for_bytes(now, size, self.bytes);
            return Err(Error::Throttled(wait.as_secs_f64().ceil().max(1.0) as u64));
        }
        if size > 0 {
            usage.bytes += size;
            usage.byte_window.push_back((now, size));
        }
        Ok(())
    }
}

// A dropped request (including a timeout or cancelled stream) must release both concurrency slots.
pub(super) struct Permit {
    limits: Arc<Transfers>,
    owner: String,
}

impl Permit {
    pub fn charge(&self, size: usize) -> Result<()> {
        let mut counters = self.limits.counters.lock().map_err(|_| INTERNAL_ERROR)?;
        let usage = counters
            .accounts
            .get_mut(&self.owner)
            .ok_or(INTERNAL_ERROR)?;
        self.limits.charge_now(usage, size, Instant::now())
    }

    /// Reject starting a new download when the account has already exhausted its sliding window,
    /// without charging the entire file length upfront (ADR 0029).
    pub fn ensure_download_budget(&self) -> Result<()> {
        let mut counters = self.limits.counters.lock().map_err(|_| INTERNAL_ERROR)?;
        let now = Instant::now();
        let usage = counters
            .accounts
            .get_mut(&self.owner)
            .ok_or(INTERNAL_ERROR)?;
        usage.prune_bytes(now);
        if usage.bytes >= self.limits.bytes {
            let wait = usage.wait_for_bytes(now, 1, self.limits.bytes);
            return Err(Error::Throttled(wait.as_secs_f64().ceil().max(1.0) as u64));
        }
        Ok(())
    }

    /// Reserve bytes for one streamed download chunk inside the sliding window.
    /// Returns `Ok(None)` when immediately admitted, or `Ok(Some(delay))` to pace the stream.
    pub fn reserve_stream_chunk(&self, size: usize) -> Result<Option<Duration>> {
        if size == 0 {
            return Ok(None);
        }
        let mut counters = self.limits.counters.lock().map_err(|_| INTERNAL_ERROR)?;
        let now = Instant::now();
        let usage = counters
            .accounts
            .get_mut(&self.owner)
            .ok_or(INTERNAL_ERROR)?;
        usage.prune_bytes(now);
        if usage.bytes + size <= self.limits.bytes || usage.bytes == 0 {
            usage.bytes += size;
            usage.byte_window.push_back((now, size));
            return Ok(None);
        }
        Ok(Some(usage.wait_for_bytes(now, size, self.limits.bytes)))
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

/// Download stream wrapper that keeps `Permit` alive for the full body lifetime and
/// meters bytes incrementally against the account's sliding byte-rate window.
pub(super) struct MeteredStream {
    inner: ByteStream,
    permit: Permit,
    pending_chunk: Option<Bytes>,
    delay: Option<Pin<Box<tokio::time::Sleep>>>,
}

impl MeteredStream {
    pub(super) fn new(inner: ByteStream, permit: Permit) -> Self {
        Self {
            inner,
            permit,
            pending_chunk: None,
            delay: None,
        }
    }
}

impl Stream for MeteredStream {
    type Item = io::Result<Bytes>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        loop {
            if let Some(delay) = this.delay.as_mut() {
                match delay.as_mut().poll(cx) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(()) => this.delay = None,
                }
            }
            if let Some(chunk) = this.pending_chunk.take() {
                match this.permit.reserve_stream_chunk(chunk.len()) {
                    Ok(None) => return Poll::Ready(Some(Ok(chunk))),
                    Ok(Some(wait)) => {
                        this.pending_chunk = Some(chunk);
                        this.delay = Some(Box::pin(tokio::time::sleep(wait)));
                        continue;
                    }
                    Err(_) => {
                        return Poll::Ready(Some(Err(io::Error::other(
                            "rate limiter unavailable",
                        ))));
                    }
                }
            }
            match this.inner.as_mut().poll_next(cx) {
                Poll::Ready(Some(Ok(chunk))) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    match this.permit.reserve_stream_chunk(chunk.len()) {
                        Ok(None) => return Poll::Ready(Some(Ok(chunk))),
                        Ok(Some(wait)) => {
                            this.pending_chunk = Some(chunk);
                            this.delay = Some(Box::pin(tokio::time::sleep(wait)));
                            continue;
                        }
                        Err(_) => {
                            return Poll::Ready(Some(Err(io::Error::other(
                                "rate limiter unavailable",
                            ))));
                        }
                    }
                }
                Poll::Ready(Some(Err(err))) => return Poll::Ready(Some(Err(err))),
                Poll::Ready(None) => return Poll::Ready(None),
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

/// Yields at most one bounded chunk (`<= max_chunk`) per poll before returning `Poll::Pending`
/// (with waker re-armed), defeating `multer 3.1.0`'s greedy `StreamBuffer::poll_stream` loop.
pub(super) struct OneChunkPerPoll<S> {
    inner: Pin<Box<S>>,
    remainder: Option<Bytes>,
    max_chunk: usize,
    yielded: bool,
}

impl<S> OneChunkPerPoll<S> {
    pub(super) fn new(inner: S, max_chunk: usize) -> Self {
        Self {
            inner: Box::pin(inner),
            remainder: None,
            max_chunk: max_chunk.max(1),
            yielded: false,
        }
    }
}

impl<S, E> Stream for OneChunkPerPoll<S>
where
    S: Stream<Item = std::result::Result<Bytes, E>>,
{
    type Item = std::result::Result<Bytes, E>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        if this.yielded {
            this.yielded = false;
            cx.waker().wake_by_ref();
            return Poll::Pending;
        }
        if let Some(mut rest) = this.remainder.take() {
            let chunk = if rest.len() > this.max_chunk {
                let head = rest.split_to(this.max_chunk);
                this.remainder = Some(rest);
                head
            } else {
                rest
            };
            this.yielded = true;
            return Poll::Ready(Some(Ok(chunk)));
        }
        match this.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(Ok(mut buf))) => {
                if buf.is_empty() {
                    cx.waker().wake_by_ref();
                    return Poll::Pending;
                }
                let chunk = if buf.len() > this.max_chunk {
                    let head = buf.split_to(this.max_chunk);
                    this.remainder = Some(buf);
                    head
                } else {
                    buf
                };
                this.yielded = true;
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(err))) => Poll::Ready(Some(Err(err))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

impl From<multer::Error> for Error {
    fn from(error: multer::Error) -> Self {
        if let multer::Error::StreamReadFailed(source) = error
            && let Ok(cause) = source.downcast::<Self>()
        {
            return *cause;
        }
        INVALID.into()
    }
}

pub(super) struct StagedUpload {
    pub name: String,
    pub mime: &'static str,
    pub staged: StagedObject,
}

/// Stream multipart upload directly into a `0o600` staging file in bounded chunks, computing
/// SHA-256 incrementally and sniffing MIME from the <=64 KiB header buffer + staged file.
pub(super) async fn receive_staged(
    request: Request,
    permit: &Permit,
    staging_dir: &Path,
) -> Result<StagedUpload> {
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
        .ok_or(INVALID)?;
    let boundary = multer::parse_boundary(content_type)?;
    if boundary.is_empty() || boundary.len() > 16384 {
        return Err(INVALID.into());
    }
    // Charge wire bytes incrementally and wrap in OneChunkPerPoll to cap multer's internal buffer.
    let mut received = 0usize;
    let metered = request
        .into_body()
        .into_data_stream()
        .map(|chunk| -> Result<Bytes> {
            let chunk = chunk.map_err(|_| INVALID)?;
            received = received.saturating_add(chunk.len());
            if received > FORM_LIMIT {
                return Err(TOO_LARGE.into());
            }
            permit.charge(chunk.len())?;
            Ok(chunk)
        });
    let mut input = OneChunkPerPoll::new(metered, STREAM_CHUNK_SIZE);
    let mut form = Multipart::new(&mut input, boundary);
    let mut staged_upload: Option<StagedUpload> = None;

    while let Some(mut field) = form.next_field().await? {
        if field.index() >= 16
            || field
                .headers()
                .iter()
                .map(|(k, v)| k.as_str().len() + v.len())
                .sum::<usize>()
                > 16384
        {
            return Err(INVALID.into());
        }
        if field.name() != Some("file") && field.file_name().is_none() {
            let mut non_file_len = 0usize;
            while let Some(chunk) = field.chunk().await? {
                non_file_len = non_file_len.saturating_add(chunk.len());
                if non_file_len > 16384 {
                    return Err(INVALID.into());
                }
            }
            continue;
        }
        if field.name() != Some("file") || staged_upload.is_some() {
            return Err(INVALID.into());
        }
        let raw = field.file_name().filter(|s| !s.is_empty()).ok_or(INVALID)?;
        let name = formats::filename(raw)?;

        let (staging_path, mut file) = create_staging_file(staging_dir).await?;
        let mut header_buf = Vec::new();
        let mut hasher = Sha256::new();
        let mut text_validator = formats::TextValidator::new();
        let mut written = 0u64;

        let stream_result: Result<()> = async {
            while let Some(chunk) = field.chunk().await? {
                if chunk.is_empty() {
                    continue;
                }
                let next_written = written.saturating_add(chunk.len() as u64);
                if next_written > MAX_BYTES as u64 {
                    return Err(TOO_LARGE.into());
                }
                hasher.update(&chunk);
                text_validator.feed(&chunk);
                if header_buf.len() < formats::SNIFF_BYTES {
                    let take = (formats::SNIFF_BYTES - header_buf.len()).min(chunk.len());
                    header_buf.extend_from_slice(&chunk[..take]);
                }
                file.write_all(&chunk).await?;
                written = next_written;
            }
            if written == 0 {
                return Err(INVALID.into());
            }
            file.sync_all().await?;
            drop(file);
            Ok(())
        }
        .await;

        if let Err(err) = stream_result {
            let _ = fs::remove_file(&staging_path).await;
            return Err(err);
        }

        let digest = hex::encode(hasher.finalize());
        let staged = StagedObject::new(staging_path, written, digest);
        let text_status = text_validator.finish();
        let detect_name = name.clone();
        let detect_path = staged.path().to_path_buf();
        let mime = spawn_blocking(move || {
            formats::detect_staged(
                &detect_name,
                &header_buf,
                written,
                text_status,
                &detect_path,
            )
        })
        .await
        .map_err(|_| INTERNAL_ERROR)??;

        staged_upload = Some(StagedUpload { name, mime, staged });
    }

    // The multipart parser stops at the closing boundary. Count any trailing frames too.
    drop(form);
    while let Some(chunk) = input.next().await {
        chunk?;
    }
    staged_upload.ok_or(INVALID.into())
}

#[test]
fn accounts_share_concurrency_but_have_separate_byte_windows() {
    let transfers = Transfers::new(1, 3, 10);
    let first = transfers.acquire("one").unwrap();
    first.charge(10).unwrap();
    assert!(matches!(transfers.acquire("one"), Err(Error::Throttled(2))));
    let others = ["two", "three", "four"].map(|id| transfers.acquire(id).unwrap());
    assert!(matches!(
        transfers.acquire("five"),
        Err(Error::Throttled(2))
    ));
    others[0].charge(1).unwrap();
    drop(first);
    let next = transfers.acquire("one").unwrap();
    assert!(matches!(next.charge(1), Err(Error::Throttled(_))));
    assert!(matches!(
        next.ensure_download_budget(),
        Err(Error::Throttled(_))
    ));
    drop(next);
    {
        let mut counters = transfers.counters.lock().unwrap();
        let usage = counters.accounts.get_mut("one").unwrap();
        let expired = Instant::now() - WINDOW - Duration::from_secs(1);
        usage.until = expired;
        for (at, _) in &mut usage.byte_window {
            *at = expired;
        }
    }
    transfers.acquire("one").unwrap().charge(10).unwrap();
}

#[tokio::test]
async fn one_chunk_per_poll_breaks_multer_greedy_drain() {
    use futures_util::stream;
    use std::task::{Context, Poll};

    // Feed a single 256 KiB ready buffer and verify OneChunkPerPoll yields at most 64 KiB
    // and then returns Poll::Pending (re-arming the waker) before yielding the next 64 KiB.
    let big = Bytes::from(vec![b'x'; 256 * 1024]);
    let raw = stream::iter(vec![Ok::<Bytes, io::Error>(big)]);
    let mut wrapped = OneChunkPerPoll::new(raw, STREAM_CHUNK_SIZE);

    let waker = futures_util::task::noop_waker();
    let mut cx = Context::from_waker(&waker);

    let mut total = 0usize;
    let mut pending_breaks = 0usize;
    loop {
        match Pin::new(&mut wrapped).poll_next(&mut cx) {
            Poll::Ready(Some(Ok(chunk))) => {
                assert!(chunk.len() <= STREAM_CHUNK_SIZE);
                total += chunk.len();
            }
            Poll::Pending => {
                pending_breaks += 1;
            }
            Poll::Ready(None) => break,
            Poll::Ready(Some(Err(e))) => panic!("unexpected error: {e}"),
        }
    }
    assert_eq!(total, 256 * 1024);
    assert_eq!(pending_breaks, 4);
}
