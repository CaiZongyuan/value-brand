use std::{ops::Range, sync::Arc};

use axum::{
    body::Body,
    http::{HeaderMap, StatusCode, header::*},
    response::Response,
};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use tokio::task::spawn_blocking;

use super::{
    CORRUPT, Caller, MISSING, Result,
    storage::{authorize, open_object_stream},
    storage_port::StoragePort,
    transfer::{MeteredStream, Permit},
};
use crate::INTERNAL_ERROR;

fn number(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|digit| digit.is_ascii_digit()) {
        return None;
    }
    Some(value.parse().unwrap_or(u64::MAX))
}

fn parse(value: &str, size: u64) -> Option<Range<u64>> {
    let (unit, spec) = value.trim().split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (first, last) = spec.split_once('-')?;
    let span = if first.is_empty() {
        size.saturating_sub(number(last)?)..size
    } else {
        let end = if last.is_empty() {
            size
        } else {
            number(last)?.saturating_add(1).min(size)
        };
        number(first)?..end
    };
    (!span.is_empty()).then_some(span)
}

fn disposition(name: &str, mime: &str) -> String {
    let inline = matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    ) || mime.strip_prefix("audio/").is_some_and(|subtype| {
        !subtype.is_empty()
            && subtype
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    });
    let kind = if inline { "inline" } else { "attachment" };
    const FILENAME: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*');
    let encoded = utf8_percent_encode(name, FILENAME);
    format!("{kind}; filename*=UTF-8''{encoded}")
}

pub(super) async fn respond(
    storage: &Arc<dyn StoragePort>,
    caller: &Caller,
    id: &str,
    head: bool,
    headers: &HeaderMap,
    permit: Permit,
) -> Result<Response> {
    let storage_key = storage.storage_key().to_owned();
    let object = {
        let caller_c = caller.clone();
        let id_c = id.to_owned();
        let key_c = storage_key.clone();
        spawn_blocking(move || authorize(&caller_c, &id_c, &key_c))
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
        .header(CACHE_CONTROL, "private, no-store")
        .header(ACCEPT_RANGES, "bytes");
    let mut range = None;
    let mut size = file.size;

    // HEAD always describes the full object. If-Range mismatch requests the full body.
    if !head
        && let Some(requested) = headers.get(RANGE)
        && headers
            .get(IF_RANGE)
            .is_none_or(|v| v.is_empty() || v.as_bytes() == etag.as_bytes())
    {
        let parsed = requested.to_str().ok().and_then(|s| parse(s, file.size));
        let Some(span) = parsed.filter(|_| headers.get_all(RANGE).iter().count() == 1) else {
            return response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(CONTENT_RANGE, format!("bytes */{}", file.size))
                .body(Body::empty())
                .map_err(|_| CORRUPT.into());
        };
        size = span.end - span.start;
        response = response.status(StatusCode::PARTIAL_CONTENT).header(
            CONTENT_RANGE,
            format!("bytes {}-{}/{}", span.start, span.end - 1, file.size),
        );
        range = Some(span);
    }

    if !head {
        // Reject already-exhausted accounts immediately without upfront-charging full file size.
        permit.ensure_download_budget()?;
    }

    let stream = open_object_stream(storage, caller, &object, range, head).await?;

    // Re-authorize after open/S3-header I/O so revocation during read cannot leak data.
    // A legacy BLOB can gain its first digest during this read as migration finishes.
    let current = {
        let caller_c = caller.clone();
        let id_c = id.to_owned();
        let key_c = storage_key.clone();
        spawn_blocking(move || authorize(&caller_c, &id_c, &key_c))
            .await
            .map_err(|_| INTERNAL_ERROR)??
    };
    if current.attachment != *file || (!object.digest.is_empty() && current.digest != object.digest)
    {
        return Err(MISSING.into());
    }

    let body = match stream {
        Some(stream) if !head => Body::from_stream(MeteredStream::new(stream, permit)),
        _ => Body::empty(),
    };

    let mime = if file.mime.starts_with("text/") {
        format!("{}; charset=utf-8", file.mime)
    } else {
        file.mime.clone()
    };
    response
        .header(CONTENT_TYPE, mime)
        .header(CONTENT_DISPOSITION, disposition(&file.name, &file.mime))
        .header(CONTENT_LENGTH, size)
        .header(ETAG, etag)
        .header(CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox")
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(body)
        .map_err(|_| CORRUPT.into())
}
