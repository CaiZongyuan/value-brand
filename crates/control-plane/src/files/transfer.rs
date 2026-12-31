use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    body::Bytes,
    extract::Request,
    http::{StatusCode, header},
};
use futures_util::StreamExt;
use multer::Multipart;

use super::{Error, MAX_BYTES, Result, formats};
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
            counters
                .accounts
                .retain(|_, usage| usage.active > 0 || usage.until > now);
            counters.sweep = Some(now + WINDOW);
        }
        if counters.active >= self.concurrency * 4 {
            return Err(Error::Throttled(2));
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
            return Err(Error::Throttled(2));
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

    fn check(&self, usage: &mut Usage, size: usize) -> Result<()> {
        if usage.requests > self.requests || usage.bytes + size > self.bytes {
            let wait = usage.until.saturating_duration_since(Instant::now());
            return Err(Error::Throttled(wait.as_secs_f64().ceil().max(1.0) as u64));
        }
        usage.bytes += size;
        Ok(())
    }
}

// A dropped request (including a timeout) must release both concurrency slots.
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
        self.limits.check(usage, size)
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        if let Ok(mut counters) = self.limits.counters.lock() {
            counters.active -= 1;
            if let Some(usage) = counters.accounts.get_mut(&self.owner) {
                usage.active -= 1
            }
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

pub(super) async fn receive(request: Request, permit: &Permit) -> Result<(String, Bytes)> {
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
    // Charge the original wire bytes, including malformed forms and chunked requests.
    let mut received = 0;
    let mut input = request
        .into_body()
        .into_data_stream()
        .map(|chunk| -> Result<Bytes> {
            let chunk = chunk.map_err(|_| INVALID)?;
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
            return Err(INVALID.into());
        }
        if field.name() != Some("file") && field.file_name().is_none() {
            if field.bytes().await?.len() > 16384 {
                return Err(INVALID.into());
            }
            continue;
        }
        if field.name() != Some("file") || file.is_some() {
            return Err(INVALID.into());
        }
        let raw = field.file_name().filter(|s| !s.is_empty()).ok_or(INVALID)?;
        let name = formats::filename(raw)?;
        let data = field.bytes().await?;
        if data.is_empty() {
            return Err(INVALID.into());
        }
        if data.len() > MAX_BYTES {
            return Err(TOO_LARGE.into());
        }
        file = Some((name, data));
    }
    // The multipart parser stops at the closing boundary. Count any trailing frames too.
    drop(form);
    while let Some(chunk) = input.next().await {
        chunk?;
    }
    file.ok_or(INVALID.into())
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
    drop(next);
    transfers
        .counters
        .lock()
        .unwrap()
        .accounts
        .get_mut("one")
        .unwrap()
        .until = Instant::now();
    transfers.acquire("one").unwrap().charge(10).unwrap();
}
