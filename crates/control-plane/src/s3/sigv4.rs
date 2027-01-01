//! Pure Rust AWS Signature Version 4 (SigV4) request signer for path-style S3 (RustFS / Cloudflare R2 / S3).
use chrono::{DateTime, Utc};
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

pub const EMPTY_PAYLOAD_SHA256: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// Compute lowercase hex SHA-256 digest of bytes.
pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// AWS SigV4 URI percent-encoding: unreserved bytes (`A-Z`, `a-z`, `0-9`, `-`, `_`, `.`, `~`) pass
/// through verbatim; all other bytes are encoded as `%XX` with uppercase hex.
/// When `encode_slash` is false (for URI paths), `/` is preserved.
pub fn uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'~')
            || (!encode_slash && byte == b'/');
        if keep {
            out.push(byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

/// Encode a canonical S3 URI path (always starts with `/`, preserves path separators).
pub fn canonical_uri(path: &str) -> String {
    if path.is_empty() {
        return "/".to_owned();
    }
    let normalized = if path.starts_with('/') {
        path.to_owned()
    } else {
        format!("/{path}")
    };
    uri_encode(&normalized, false)
}

/// Build the AWS SigV4 canonical query string from `(key, value)` pairs.
pub fn canonical_query_string(params: &[(&str, &str)]) -> String {
    if params.is_empty() {
        return String::new();
    }
    let mut encoded: Vec<(String, String)> = params
        .iter()
        .map(|(k, v)| (uri_encode(k, true), uri_encode(v, true)))
        .collect();
    encoded.sort();
    encoded
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

/// Normalize a header value per SigV4: trim leading/trailing whitespace and collapse internal
/// runs of spaces/tabs to a single space.
fn trim_header_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut prev_space = false;
    for ch in value.trim().chars() {
        if ch == ' ' || ch == '\t' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out
}

/// Build canonical headers string and semicolon-separated signed headers list.
/// Input header names may be any case; duplicate header names are comma-joined in order.
pub fn canonical_headers(headers: &[(&str, &str)]) -> (String, String) {
    let mut pairs: Vec<(String, String)> = headers
        .iter()
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), trim_header_value(v)))
        .collect();
    pairs.sort_by(|a, b| a.0.cmp(&b.0));

    let mut merged: Vec<(String, String)> = Vec::with_capacity(pairs.len());
    for (k, v) in pairs {
        if let Some(last) = merged.last_mut()
            && last.0 == k
        {
            last.1.push(',');
            last.1.push_str(&v);
        } else {
            merged.push((k, v));
        }
    }

    let mut canonical = String::new();
    let mut signed = Vec::with_capacity(merged.len());
    for (k, v) in merged {
        canonical.push_str(&k);
        canonical.push(':');
        canonical.push_str(&v);
        canonical.push('\n');
        signed.push(k);
    }
    (canonical, signed.join(";"))
}

/// Construct the canonical request string and signed headers list.
pub fn canonical_request(
    method: &str,
    path: &str,
    query: &[(&str, &str)],
    headers: &[(&str, &str)],
    payload_sha256: &str,
) -> (String, String) {
    let uri = canonical_uri(path);
    let qs = canonical_query_string(query);
    let (canon_headers, signed_headers) = canonical_headers(headers);
    let request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        method.to_ascii_uppercase(),
        uri,
        qs,
        canon_headers,
        signed_headers,
        payload_sha256
    );
    (request, signed_headers)
}

/// Construct the AWS4-HMAC-SHA256 string to sign.
pub fn string_to_sign(
    amz_date: &str,
    credential_scope: &str,
    canonical_request_str: &str,
) -> String {
    format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{}",
        sha256_hex(canonical_request_str.as_bytes())
    )
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC-SHA256 accepts any key size");
    mac.update(data);
    mac.finalize().into_bytes().into()
}

/// Derive the SigV4 signing key (`kSigning`) for `(secret_key, date_stamp, region, service)`.
pub fn derive_signing_key(
    secret_access_key: &str,
    date_stamp: &str,
    region: &str,
    service: &str,
) -> [u8; 32] {
    let mut secret = Vec::with_capacity(4 + secret_access_key.len());
    secret.extend_from_slice(b"AWS4");
    secret.extend_from_slice(secret_access_key.as_bytes());
    let k_date = hmac_sha256(&secret, date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, service.as_bytes());
    hmac_sha256(&k_service, b"aws4_request")
}

/// Result of signing an HTTP request with AWS SigV4.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedHeaders {
    pub amz_date: String,
    pub payload_sha256: String,
    pub signed_headers: String,
    pub signature: String,
    pub authorization: String,
    pub canonical_request: String,
    pub string_to_sign: String,
}

/// Sign an HTTP request with AWS SigV4 using a pre-computed payload SHA-256 hex digest
/// (or `"UNSIGNED-PAYLOAD"`). Enables streaming uploads without buffering the body in RAM.
#[allow(clippy::too_many_arguments)]
pub fn sign_request_with_payload_hash(
    method: &str,
    path: &str,
    query: &[(&str, &str)],
    extra_headers: &[(&str, &str)],
    payload_sha256: &str,
    access_key_id: &str,
    secret_access_key: &str,
    region: &str,
    service: &str,
    timestamp: DateTime<Utc>,
) -> SignedHeaders {
    let amz_date = timestamp.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = timestamp.format("%Y%m%d").to_string();
    let payload_sha256 = payload_sha256.to_owned();

    let mut headers: Vec<(&str, &str)> = extra_headers.to_vec();
    if !headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("x-amz-content-sha256"))
    {
        headers.push(("x-amz-content-sha256", &payload_sha256));
    }
    if !headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("x-amz-date"))
    {
        headers.push(("x-amz-date", &amz_date));
    }

    let (canon_req, signed_headers) =
        canonical_request(method, path, query, &headers, &payload_sha256);
    let scope = format!("{date_stamp}/{region}/{service}/aws4_request");
    let sts = string_to_sign(&amz_date, &scope, &canon_req);
    let signing_key = derive_signing_key(secret_access_key, &date_stamp, region, service);
    let signature = hex::encode(hmac_sha256(&signing_key, sts.as_bytes()));
    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={access_key_id}/{scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );

    SignedHeaders {
        amz_date,
        payload_sha256,
        signed_headers,
        signature,
        authorization,
        canonical_request: canon_req,
        string_to_sign: sts,
    }
}

/// Sign an HTTP request with AWS SigV4 using an explicit timestamp.
///
/// `extra_headers` should include `"host"` and any request headers to sign (e.g. `"range"`,
/// `"content-type"`, `"cache-control"`, `"x-amz-meta-sha256"`). This function automatically adds
/// `"x-amz-content-sha256"` and `"x-amz-date"` if not already present.
#[allow(clippy::too_many_arguments)]
pub fn sign_request(
    method: &str,
    path: &str,
    query: &[(&str, &str)],
    extra_headers: &[(&str, &str)],
    payload: &[u8],
    access_key_id: &str,
    secret_access_key: &str,
    region: &str,
    service: &str,
    timestamp: DateTime<Utc>,
) -> SignedHeaders {
    let payload_sha256 = if payload.is_empty() {
        EMPTY_PAYLOAD_SHA256.to_owned()
    } else {
        sha256_hex(payload)
    };
    sign_request_with_payload_hash(
        method,
        path,
        query,
        extra_headers,
        &payload_sha256,
        access_key_id,
        secret_access_key,
        region,
        service,
        timestamp,
    )
}
