//! Legacy price-watch routes (all 8 `/api/light-apps/watches*` endpoints), 100% parity with
//! `packages/light-apps/watches/{index,store,contract,devices,execution}.ts`.
use std::env;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, FromRequest, Path, Request},
    http::StatusCode,
    routing::{get, post},
};
use percent_encoding::percent_decode_str;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{LegacyCaller, notify_auth_change, now_ms, valid_uuid};
use crate::{ApiError, INTERNAL_ERROR, Snapshot};

const CAPABILITY: &str = "public-json-v1";
const MINUTE_MS: i64 = 60_000;
const LIFETIME_MS: i64 = 30 * 1440 * MINUTE_MS;
const HISTORY_SIZE: usize = 8;
const ONLINE_WINDOW_MS: i64 = 36_000;
const WATCH_BODY_LIMIT: usize = 4096;

const INVALID_WATCH: ApiError = ApiError(StatusCode::BAD_REQUEST, "请核对查价条件、操作和授权");
const TOO_LARGE: ApiError = ApiError(StatusCode::PAYLOAD_TOO_LARGE, "查价请求过大");
const BLOCKED_URL: ApiError = ApiError(StatusCode::FORBIDDEN, "仅支持公开网站的标准地址。");
const SECRET_INPUT: ApiError = ApiError(StatusCode::FORBIDDEN, "请移除凭据或私密参数后再查询。");

pub(super) fn routes() -> Router<Snapshot> {
    let limited = Router::new()
        .route("/api/light-apps/watches", post(create_watch))
        .route("/api/light-apps/watches/{id}", post(change_watch))
        .route("/api/light-apps/watches/device/claim", post(claim_job))
        .route("/api/light-apps/watches/device/begin", post(begin_job))
        .route("/api/light-apps/watches/device/result", post(finish_job))
        .route(
            "/api/light-apps/watches/device/disable",
            post(disable_device),
        )
        .layer(DefaultBodyLimit::max(WATCH_BODY_LIMIT));

    Router::new()
        .route("/api/light-apps/watches", get(list_watches))
        .route("/api/light-apps/watches/device", get(list_devices))
        .merge(limited)
}

struct WatchBody(Bytes);

impl FromRequest<Snapshot> for WatchBody {
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &Snapshot) -> Result<Self, ApiError> {
        let bytes = Bytes::from_request(request, state).await.map_err(|error| {
            if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
                TOO_LARGE
            } else {
                INVALID_WATCH
            }
        })?;
        Ok(Self(bytes))
    }
}

// --- Stored & API DTOs (matching TS JSON layout byte-for-byte) ---

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    device_id: String,
    grant: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Grant {
    device_id: String,
    grant: String,
    local: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Destination {
    id: String,
    name: String,
    platform: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WatchDevice {
    id: String,
    name: String,
    platform: String,
    online: bool,
    local: bool,
    grant: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct WatchLease {
    device_id: String,
    id: String,
    run_id: String,
    token: String,
    version: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct WatchReceipt {
    device_id: String,
    id: String,
    run_id: String,
    token: String,
    version: i64,
    result: Value,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct WatchCommand {
    request_id: String,
    version: i64,
    action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<Selection>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Watch {
    url: String,
    field: String,
    currency: String,
    target: f64,
    interval_minutes: i64,
    deadline: i64,
    zone: String,
    locale: String,
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<Destination>,
    state: String,
    version: i64,
    next: Option<i64>,
    hit: Option<f64>,
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    notified_at: Option<i64>,
    history: Vec<Value>,
    checks: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredWatch {
    #[serde(default = "default_protocol")]
    protocol: u8,
    owner: String,
    room_id: String,
    watch: Watch,
    #[serde(skip_serializing_if = "Option::is_none")]
    original: Option<Selection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    binding: Option<Grant>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_command: Option<WatchCommand>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_attempt: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    lease: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    lease_until: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    receipt: Option<WatchReceipt>,
    #[serde(default)]
    sends: u32,
}

fn default_protocol() -> u8 {
    1
}

// --- Validation helpers ---

const CURRENCIES: &[&str] = &[
    "AED", "AFN", "ALL", "AMD", "ANG", "AOA", "ARS", "AUD", "AWG", "AZN", "BAM", "BBD", "BDT",
    "BGN", "BHD", "BIF", "BMD", "BND", "BOB", "BRL", "BSD", "BTN", "BWP", "BYN", "BZD", "CAD",
    "CDF", "CHF", "CLP", "CNY", "COP", "CRC", "CUP", "CVE", "CZK", "DJF", "DKK", "DOP", "DZD",
    "EGP", "ERN", "ETB", "EUR", "FJD", "FKP", "GBP", "GEL", "GHS", "GIP", "GMD", "GNF", "GTQ",
    "GYD", "HKD", "HNL", "HRK", "HTG", "HUF", "IDR", "ILS", "INR", "IQD", "IRR", "ISK", "JMD",
    "JOD", "JPY", "KES", "KGS", "KHR", "KMF", "KPW", "KRW", "KWD", "KYD", "KZT", "LAK", "LBP",
    "LKR", "LRD", "LSL", "LYD", "MAD", "MDL", "MGA", "MKD", "MMK", "MNT", "MOP", "MRU", "MUR",
    "MVR", "MWK", "MXN", "MYR", "MZN", "NAD", "NGN", "NIO", "NOK", "NPR", "NZD", "OMR", "PAB",
    "PEN", "PGK", "PHP", "PKR", "PLN", "PYG", "QAR", "RON", "RSD", "RUB", "RWF", "SAR", "SBD",
    "SCR", "SDG", "SEK", "SGD", "SHP", "SLE", "SLL", "SOS", "SRD", "SSP", "STN", "SVC", "SYP",
    "SZL", "THB", "TJS", "TMT", "TND", "TOP", "TRY", "TTD", "TWD", "TZS", "UAH", "UGX", "USD",
    "UYU", "UZS", "VED", "VES", "VND", "VUV", "WST", "XAF", "XCD", "XDR", "XOF", "XPF", "YER",
    "ZAR", "ZMW", "ZWL",
];

fn valid_timezone(zone: &str) -> bool {
    if zone.is_empty() || zone.len() > 64 {
        return false;
    }
    if matches!(
        zone,
        "UTC"
            | "GMT"
            | "Etc/UTC"
            | "Etc/GMT"
            | "Etc/UCT"
            | "EST"
            | "MST"
            | "HST"
            | "CET"
            | "EET"
            | "WET"
            | "MET"
            | "PRC"
            | "ROC"
            | "ROK"
            | "Japan"
            | "Hongkong"
            | "Singapore"
    ) {
        return true;
    }
    let Some((area, loc)) = zone.split_once('/') else {
        return false;
    };
    if !matches!(
        area,
        "Africa"
            | "America"
            | "Antarctica"
            | "Arctic"
            | "Asia"
            | "Atlantic"
            | "Australia"
            | "Europe"
            | "Indian"
            | "Pacific"
            | "Etc"
    ) {
        return false;
    }
    !loc.is_empty()
        && loc.split('/').all(|part| {
            !part.is_empty()
                && part.len() <= 32
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'+'))
        })
}

fn valid_request_id(value: &str) -> bool {
    if valid_uuid(value) {
        return true;
    }
    let parts: Vec<&str> = value.split('-').collect();
    parts.len() == 4
        && parts
            .iter()
            .all(|p| (1..=10).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()))
}

fn valid_amount(value: &Value) -> Option<f64> {
    let n = value.as_f64()?;
    if !n.is_finite() || n <= 0.0 {
        return None;
    }
    let formatted = ryu_js::Buffer::new().format_finite(n).to_owned();
    let (int_part, frac_part) = match formatted.split_once('.') {
        Some((i, f)) => (i, Some(f)),
        None => (formatted.as_str(), None),
    };
    let int_ok = (int_part == "0")
        || (!int_part.is_empty()
            && int_part.len() <= 9
            && !int_part.starts_with('0')
            && int_part.bytes().all(|b| b.is_ascii_digit()));
    let frac_ok = match frac_part {
        None => true,
        Some(f) => (1..=2).contains(&f.len()) && f.bytes().all(|b| b.is_ascii_digit()),
    };
    (int_ok && frac_ok).then_some(n)
}

fn has_private_part(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(['.', '/', '_', '-'])
        .filter(|s| !s.is_empty())
        .collect();
    for (idx, tok) in tokens.iter().enumerate() {
        if matches!(
            *tok,
            "apikey"
                | "auth"
                | "secret"
                | "password"
                | "token"
                | "signature"
                | "cookie"
                | "session"
                | "bearer"
                | "sk"
                | "ghp"
        ) {
            return true;
        }
        if *tok == "api" && tokens.get(idx + 1) == Some(&"key") {
            return true;
        }
    }
    false
}

fn is_public_param_key(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "id" | "sku"
            | "productid"
            | "product_id"
            | "hotelid"
            | "hotel_id"
            | "roomid"
            | "room_id"
            | "currency"
            | "date"
            | "checkin"
            | "check_in"
            | "checkout"
            | "check_out"
            | "guests"
            | "adults"
            | "children"
            | "rooms"
            | "lang"
            | "locale"
    )
}

fn is_public_source(input: &str) -> bool {
    if input.len() > 1024
        || input.contains('\\')
        || input.contains('#')
        || input.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return false;
    }
    let Some(after_scheme) = input.strip_prefix("https://").or_else(|| {
        input
            .get(..8)
            .filter(|s| s.eq_ignore_ascii_case("https://"))
            .map(|_| &input[8..])
    }) else {
        return false;
    };
    let host_end = after_scheme.find(['/', '?']).unwrap_or(after_scheme.len());
    let host = &after_scheme[..host_end];
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    {
        return false;
    }
    let host_lower = host.to_ascii_lowercase();
    let labels: Vec<&str> = host_lower.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    let tld = *labels.last().unwrap();
    if !(2..=63).contains(&tld.len())
        || !tld.as_bytes()[0].is_ascii_lowercase()
        || !tld
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    {
        return false;
    }
    for label in &labels[..labels.len() - 1] {
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label
                .bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
        {
            return false;
        }
    }
    for suffix in [
        ".localhost",
        ".local",
        ".lan",
        ".internal",
        ".home",
        ".arpa",
        ".onion",
        ".invalid",
        ".test",
        ".localdomain",
        ".nip.io",
        ".sslip.io",
    ] {
        if host_lower.ends_with(suffix) {
            return false;
        }
    }

    let Ok(decoded_full) = percent_decode_str(input).decode_utf8() else {
        return false;
    };
    // Reject /./ or /../ path traversal segments.
    let decoded_after_host = decoded_full.get(8 + host_end..).unwrap_or("");
    let path_only_decoded = decoded_after_host.split('?').next().unwrap_or("");
    if path_only_decoded
        .split('/')
        .any(|seg| seg == "." || seg == "..")
    {
        return false;
    }

    let remainder = &after_scheme[host_end..];
    let (raw_path, raw_query) = match remainder.split_once('?') {
        Some((p, q)) => (if p.is_empty() { "/" } else { p }, Some(q)),
        None => (if remainder.is_empty() { "/" } else { remainder }, None),
    };
    let Ok(pathname) = percent_decode_str(raw_path).decode_utf8() else {
        return false;
    };
    if !pathname.starts_with('/')
        || !pathname[1..]
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '.' | '/' | '_' | '-'))
        || has_private_part(&pathname)
    {
        return false;
    }
    // Reject long opaque token-like segments >= 48 chars of [A-Za-z0-9_-].
    let mut run = 0usize;
    for ch in pathname.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-') {
            run += 1;
            if run >= 48 {
                return false;
            }
        } else {
            run = 0;
        }
    }

    if let Some(q) = raw_query {
        for (k, v) in form_urlencoded::parse(q.as_bytes()) {
            if !is_public_param_key(&k)
                || v.is_empty()
                || v.chars().count() > 40
                || !v
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-'))
                || has_private_part(&v)
            {
                return false;
            }
        }
    }

    true
}

fn check_public_input(input: &str) -> Result<(), ApiError> {
    let decoded = form_urlencoded::parse(format!("v={}", input.replace('&', "%26")).as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_else(|| input.to_owned());

    for var in [
        "MODEL_API_KEY",
        "MCP_TOKEN",
        "BETTER_AUTH_SECRET",
        "CENTRIFUGO_API_KEY",
        "CENTRIFUGO_TOKEN_SECRET",
        "S3_ACCESS_KEY_ID",
        "S3_SECRET_ACCESS_KEY",
    ] {
        if let Ok(secret) = env::var(var)
            && !secret.is_empty()
            && (input.contains(&secret) || decoded.contains(&secret))
        {
            return Err(SECRET_INPUT);
        }
    }

    let lower = decoded.to_ascii_lowercase();
    if let Some(pos) = lower.find("http://").or_else(|| lower.find("https://")) {
        let after = &lower[pos..];
        let auth_part = after
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .split_once("://")
            .map(|(_, rest)| rest.split('/').next().unwrap_or(""))
            .unwrap_or("");
        if auth_part.contains('@') {
            return Err(SECRET_INPUT);
        }
    }
    if super::project_sync::contains_embedded_secret(&decoded) {
        return Err(SECRET_INPUT);
    }
    Ok(())
}

fn valid_field(field: &str) -> bool {
    if field.is_empty() {
        return true;
    }
    if field.len() > 96 || has_private_part(field) {
        return false;
    }
    let parts: Vec<&str> = field.split('.').collect();
    if parts.is_empty() || parts.len() > 6 {
        return false;
    }
    for part in parts {
        if matches!(part, "__proto__" | "constructor" | "prototype") {
            return false;
        }
        let mut bytes = part.bytes();
        let Some(first) = bytes.next() else {
            return false;
        };
        if !(first.is_ascii_alphabetic() || first == b'_') {
            return false;
        }
        if !bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
            return false;
        }
    }
    true
}

// --- Device registry & bindings ---

fn require_client(
    tx: &Connection,
    owner: &str,
    session_id: &str,
    device_id: &str,
    now: i64,
) -> Result<(), ApiError> {
    let row: Option<(String, i64)> = tx
        .prepare_cached(
            "SELECT d.presence, d.lastSeen
             FROM device_registrations d
             JOIN auth_session s ON s.id = d.sessionId AND s.userId = d.userId
             WHERE d.userId = ?1 AND julianday(s.expiresAt) > julianday('now')
               AND d.sessionId = ?2 AND d.id = ?3",
        )?
        .query_row(params![owner, session_id, device_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;

    let (presence, last_seen) =
        row.ok_or(ApiError(StatusCode::FORBIDDEN, "只能操作当前登录的设备"))?;
    if presence == "disabled" {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "目标设备已停用，请重新选择设备",
        ));
    }
    if presence != "foreground" || last_seen + ONLINE_WINDOW_MS <= now {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "目标设备已离线，请重新选择设备",
        ));
    }
    Ok(())
}

fn advertise_device(
    tx: &Connection,
    owner: &str,
    session_id: &str,
    device_id: &str,
    now: i64,
) -> Result<(), ApiError> {
    require_client(tx, owner, session_id, device_id, now)?;
    let (local_only, local_grant, remote_grant): (i64, Option<String>, Option<String>) = tx
        .prepare_cached(
            "SELECT d.localOnly, w.localGrant, w.remoteGrant
             FROM device_registrations d
             LEFT JOIN light_watch_devices w ON w.deviceId = d.id
             WHERE d.id = ?1",
        )?
        .query_row([device_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?;

    if local_grant.is_some() && (local_only != 0 || remote_grant.is_some()) {
        return Ok(());
    }
    let new_local = Uuid::new_v4().to_string();
    let new_remote = (local_only == 0).then(|| Uuid::new_v4().to_string());
    tx.prepare_cached(
        "INSERT INTO light_watch_devices(deviceId, localGrant, remoteGrant)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(deviceId) DO UPDATE SET remoteGrant = excluded.remoteGrant",
    )?
    .execute(params![device_id, new_local, new_remote])?;
    Ok(())
}

fn query_watch_devices(
    tx: &Connection,
    owner: &str,
    session_id: &str,
    now: i64,
) -> rusqlite::Result<Vec<WatchDevice>> {
    let mut stmt = tx.prepare_cached(
        "SELECT d.id, d.name, d.platform, d.presence, d.lastSeen,
                (d.sessionId = ?2) AS is_local, w.localGrant, w.remoteGrant
         FROM device_registrations d
         JOIN auth_session s ON s.id = d.sessionId AND s.userId = d.userId
         JOIN light_watch_devices w ON w.deviceId = d.id
         WHERE d.userId = ?1 AND julianday(s.expiresAt) > julianday('now')
           AND d.presence <> 'disabled'
           AND (d.localOnly = 0 OR d.sessionId = ?2)
         ORDER BY d.lastSeen DESC",
    )?;
    let mut devices = Vec::new();
    let mut rows = stmt.query(params![owner, session_id])?;
    while let Some(row) = rows.next()? {
        let presence: String = row.get(3)?;
        let last_seen: i64 = row.get(4)?;
        let local: bool = row.get::<_, i64>(5)? != 0;
        let local_grant: String = row.get(6)?;
        let remote_grant: Option<String> = row.get(7)?;
        let grant = if local {
            Some(local_grant)
        } else {
            remote_grant
        };
        if let Some(grant) = grant {
            devices.push(WatchDevice {
                id: row.get(0)?,
                name: row.get(1)?,
                platform: row.get(2)?,
                online: presence == "foreground" && last_seen + ONLINE_WINDOW_MS > now,
                local,
                grant,
            });
        }
    }
    Ok(devices)
}

fn bind_device(
    tx: &Connection,
    owner: &str,
    session_id: &str,
    selection: &Selection,
    now: i64,
) -> Result<(Destination, Grant), ApiError> {
    let found = query_watch_devices(tx, owner, session_id, now)?
        .into_iter()
        .find(|d| d.id == selection.device_id && d.grant == selection.grant)
        .ok_or(ApiError(
            StatusCode::FORBIDDEN,
            "设备授权已变更，请刷新后重新选择",
        ))?;
    Ok((
        Destination {
            id: found.id,
            name: found.name,
            platform: found.platform,
        },
        Grant {
            device_id: selection.device_id.clone(),
            grant: selection.grant.clone(),
            local: found.local,
        },
    ))
}

fn binding_valid(
    tx: &Connection,
    owner: &str,
    binding: Option<&Grant>,
    session_id: Option<&str>,
) -> rusqlite::Result<bool> {
    let Some(binding) = binding else {
        return Ok(false);
    };
    let local_num = i64::from(binding.local);
    tx.prepare_cached(
        "SELECT 1 FROM light_watch_devices w
         JOIN device_registrations d ON d.id = w.deviceId
         JOIN auth_session s ON s.id = d.sessionId AND s.userId = d.userId
         WHERE d.id = ?1 AND d.userId = ?2 AND julianday(s.expiresAt) > julianday('now')
           AND d.presence <> 'disabled'
           AND (d.localOnly = 0 OR (?3 = 1 AND (?4 IS NULL OR d.sessionId = ?4)))
           AND CASE WHEN ?3 = 1 THEN w.localGrant ELSE w.remoteGrant END = ?5",
    )?
    .exists(params![
        binding.device_id,
        owner,
        local_num,
        session_id,
        binding.grant
    ])
}

// --- Watch permissions & state transitions ---

fn has_permission(tx: &Connection, owner: &str, room_id: &str) -> rusqlite::Result<bool> {
    let user_ok = tx
        .prepare_cached("SELECT 1 FROM auth_user WHERE id = ?1 AND role IN ('user', 'admin')")?
        .exists([owner])?;
    if !user_ok {
        return Ok(false);
    }
    let main_key = format!("main:{owner}");
    let room_ok = tx
        .prepare_cached(
            "SELECT 1 FROM chat_rooms r
             JOIN chat_members u ON u.roomId = r.id AND u.participantId = r.ownerId AND u.kind = 'human' AND u.endSeq IS NULL
             JOIN chat_members a ON a.roomId = r.id AND a.participantId = 'agent:' || r.ownerId AND a.kind = 'agent' AND a.endSeq IS NULL
             WHERE r.id = ?1 AND r.ownerId = ?2 AND r.kind = 'main' AND r.uniqueKey = ?3 AND r.closed = 0
               AND (SELECT count(*) FROM chat_members WHERE roomId = r.id AND endSeq IS NULL) = 2",
        )?
        .exists(params![room_id, owner, main_key])?;
    if !room_ok {
        return Ok(false);
    }
    let settings_raw: Option<String> = tx
        .prepare_cached(
            "SELECT data FROM personal_entries WHERE owner = ?1 AND kind = 'settings' AND id = ?1",
        )?
        .query_row([owner], |row| row.get(0))
        .optional()?;
    if let Some(raw) = settings_raw
        && let Ok(val) = serde_json::from_str::<Value>(&raw)
        && let Some(proactive) = val
            .get("notifications")
            .and_then(|n| n.get("proactive"))
            .and_then(Value::as_bool)
    {
        return Ok(proactive);
    }
    Ok(true)
}

fn ensure_main_room(tx: &Transaction<'_>, owner: &str) -> Result<String, ApiError> {
    let unique_key = format!("main:{owner}");
    if let Some(id) = tx
        .prepare_cached("SELECT id FROM chat_rooms WHERE uniqueKey = ?1")?
        .query_row([&unique_key], |row| row.get(0))
        .optional()?
    {
        return Ok(id);
    }
    let id = Uuid::new_v4().to_string();
    let assistant = format!("agent:{owner}");
    tx.prepare_cached(
        "INSERT INTO chat_rooms(id, kind, title, ownerId, uniqueKey, updatedAt)
         VALUES (?1, 'main', '新话题', ?2, ?3, CAST(unixepoch('subsec') * 1000 AS INTEGER))",
    )?
    .execute(params![id, owner, unique_key])?;
    tx.prepare_cached(
        "INSERT INTO chat_members(roomId, participantId, kind, startSeq, readSeq)
         VALUES (?1, ?2, 'human', 1, 0), (?1, ?3, 'agent', 1, 0)",
    )?
    .execute(params![id, owner, assistant])?;
    notify_auth_change(tx, owner, "conversation", &id)?;
    Ok(id)
}

fn release_lease(record: &mut StoredWatch) {
    record.lease = None;
    record.lease_until = None;
    record.started_at = None;
    record.watch.progress = None;
}

fn stop_watch(record: &mut StoredWatch, state: &str, reason: Option<&str>) {
    release_lease(record);
    record.run_id = None;
    record.watch.state = state.to_owned();
    record.watch.reason = reason.map(str::to_owned);
    record.watch.next = None;
    record.watch.version += 1;
}

fn unbind_watch(record: &mut StoredWatch) {
    stop_watch(record, "paused", Some("device"));
    record.binding = None;
    record.watch.device = None;
}

fn save_watch(
    tx: &Transaction<'_>,
    record: &StoredWatch,
    now: i64,
    notify: bool,
) -> Result<(), ApiError> {
    let ended = !matches!(record.watch.state.as_str(), "active" | "paused");
    let due =
        if record.watch.state == "active" && record.watch.progress.as_deref() != Some("waiting") {
            record.lease_until.or(record.watch.next)
        } else {
            None
        };
    let wake_at = if ended {
        None
    } else {
        Some(
            record
                .watch
                .deadline
                .min(due.unwrap_or(record.watch.deadline)),
        )
    };
    let retire_at = if ended {
        Some(record.watch.deadline.max(now + 7 * 1440 * MINUTE_MS))
    } else {
        None
    };
    let data = serde_json::to_string(record).map_err(|_| INTERNAL_ERROR)?;
    tx.prepare_cached(
        "UPDATE light_watches SET data = ?1, wakeAt = ?2, retireAt = ?3 WHERE id = ?4",
    )?
    .execute(params![data, wake_at, retire_at, record.watch.id])?;
    if notify {
        notify_auth_change(tx, &record.owner, "lightWatch", &record.watch.id)?;
    }
    Ok(())
}

fn reconcile_watch(
    tx: &Transaction<'_>,
    record: &mut StoredWatch,
    now: i64,
) -> Result<(), ApiError> {
    if !matches!(record.watch.state.as_str(), "active" | "paused") {
        return Ok(());
    }
    if record.watch.deadline <= now {
        stop_watch(record, "expired", None);
    } else if record.binding.is_some()
        && !binding_valid(tx, &record.owner, record.binding.as_ref(), None)?
    {
        unbind_watch(record);
    } else if record.watch.state == "active" && !has_permission(tx, &record.owner, &record.room_id)?
    {
        stop_watch(record, "paused", Some("permission"));
    } else {
        return Ok(());
    }
    save_watch(tx, record, now, true)
}

fn load_watch(tx: &Connection, id: &str) -> Result<Option<StoredWatch>, ApiError> {
    let raw: Option<String> = tx
        .prepare_cached("SELECT data FROM light_watches WHERE id = ?1")?
        .query_row([id], |row| row.get(0))
        .optional()?;
    match raw {
        Some(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|_| INTERNAL_ERROR),
        None => Ok(None),
    }
}

fn reserve_usage(tx: &Connection, owner: &str, kind: &str, now: i64) -> rusqlite::Result<i64> {
    tx.prepare_cached("DELETE FROM light_watch_usage WHERE at <= ?1")?
        .execute([now - MINUTE_MS])?;
    let (total, oldest, personal, first): (i64, Option<i64>, i64, Option<i64>) = tx
        .prepare_cached(
            "SELECT count(*), min(at),
                    count(*) FILTER (WHERE owner = ?1), min(at) FILTER (WHERE owner = ?1)
             FROM light_watch_usage WHERE kind = ?2",
        )?
        .query_row(params![owner, kind], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?;
    let (per_user, per_server) = if kind == "check" { (4, 30) } else { (12, 120) };
    let server_retry = if total >= per_server {
        oldest.unwrap_or(now) + MINUTE_MS
    } else {
        0
    };
    let user_retry = if personal >= per_user {
        first.unwrap_or(now) + MINUTE_MS
    } else {
        0
    };
    let retry_at = server_retry.max(user_retry);
    if retry_at > 0 {
        return Ok(retry_at);
    }
    tx.prepare_cached("INSERT INTO light_watch_usage(owner, kind, at) VALUES (?1, ?2, ?3)")?
        .execute(params![owner, kind, now])?;
    Ok(0)
}

fn charge_command(tx: &Connection, owner: &str, now: i64) -> Result<(), ApiError> {
    if reserve_usage(tx, owner, "command", now)? > 0 {
        return Err(ApiError(
            StatusCode::TOO_MANY_REQUESTS,
            "操作频繁，请稍后再试",
        ));
    }
    Ok(())
}

fn reconcile_list(tx: &Transaction<'_>, owner: &str, now: i64) -> Result<Vec<Watch>, ApiError> {
    let mut stmt = tx.prepare_cached(
        "SELECT data FROM light_watches
         WHERE owner = ?1 AND (retireAt IS NULL OR retireAt > ?2)
         ORDER BY retireAt IS NOT NULL, rowid DESC",
    )?;
    let raw_rows: Vec<String> = stmt
        .query_map(params![owner, now], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut watches = Vec::with_capacity(raw_rows.len());
    for raw in raw_rows {
        let mut record: StoredWatch = serde_json::from_str(&raw).map_err(|_| INTERNAL_ERROR)?;
        reconcile_watch(tx, &mut record, now)?;
        watches.push(record.watch);
    }
    Ok(watches)
}

// --- Route handlers ---

async fn list_watches(caller: LegacyCaller) -> Result<Json<Value>, ApiError> {
    let list = caller
        .write(move |tx, session| {
            let now = now_ms()?;
            let watches = reconcile_list(tx, &session.user_id, now)?;
            serde_json::to_value(watches).map_err(|_| INTERNAL_ERROR)
        })
        .await?;
    Ok(Json(list))
}

async fn list_devices(caller: LegacyCaller) -> Result<Json<Value>, ApiError> {
    let devices = caller
        .read(move |tx, session| {
            let now = now_ms()?;
            let list = query_watch_devices(tx, &session.user_id, &session.session_id, now)?;
            Ok(json!({ "devices": list }))
        })
        .await?;
    Ok(Json(devices))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClientInput {
    device_id: String,
    capability: String,
}

fn parse_client(bytes: &[u8]) -> Result<ClientInput, ApiError> {
    let raw: Value = serde_json::from_slice(bytes).map_err(|_| INVALID_WATCH)?;
    if !raw.is_object() {
        return Err(INVALID_WATCH);
    }
    let input: ClientInput = serde_json::from_value(raw).map_err(|_| INVALID_WATCH)?;
    if !valid_uuid(&input.device_id) || input.capability != CAPABILITY {
        return Err(INVALID_WATCH);
    }
    Ok(input)
}

async fn claim_job(
    caller: LegacyCaller,
    WatchBody(bytes): WatchBody,
) -> Result<Json<Value>, ApiError> {
    let input = parse_client(&bytes)?;
    let job = caller
        .write(move |tx, session| {
            let now = now_ms()?;
            let owner = &session.user_id;
            advertise_device(tx, owner, &session.session_id, &input.device_id, now)?;

            let candidate_ids: Vec<String> = {
                let mut stmt = tx.prepare_cached(
                    "SELECT id FROM light_watches
                     WHERE owner = ?1 AND wakeAt IS NOT NULL
                       AND json_extract(data, '$.binding.deviceId') = ?2
                       AND json_extract(data, '$.watch.next') <= ?3
                     ORDER BY json_extract(data, '$.watch.next'), rowid",
                )?;
                stmt.query_map(params![owner, input.device_id, now], |row| row.get(0))?
                    .collect::<rusqlite::Result<_>>()?
            };

            for id in candidate_ids {
                let Some(mut record) = load_watch(tx, &id)? else {
                    continue;
                };
                reconcile_watch(tx, &mut record, now)?;
                if record.watch.state != "active"
                    || record.watch.hit.is_some()
                    || record.lease_until.unwrap_or(0) > now
                {
                    continue;
                }
                release_lease(&mut record);
                let retry = reserve_usage(tx, owner, "check", now)?;
                if retry > 0 {
                    record.watch.next = Some(retry);
                    record.watch.reason = Some("limit".into());
                    save_watch(tx, &record, now, true)?;
                    continue;
                }
                let run_id = record
                    .run_id
                    .get_or_insert_with(|| Uuid::new_v4().to_string())
                    .clone();
                let lease_token = Uuid::new_v4().to_string();
                record.lease = Some(lease_token.clone());
                record.lease_until = Some((now + MINUTE_MS).min(record.watch.deadline));
                record.last_attempt = Some(now);
                record.watch.progress = Some("checking".into());
                record.watch.reason = None;
                let watch_id = record.watch.id.clone();
                let version = record.watch.version;
                save_watch(tx, &record, now, true)?;
                return Ok(json!({
                    "job": {
                        "deviceId": input.device_id,
                        "id": watch_id,
                        "version": version,
                        "runId": run_id,
                        "token": lease_token,
                    }
                }));
            }
            Ok(json!({ "job": Value::Null }))
        })
        .await?;
    Ok(Json(job))
}

fn parse_lease(bytes: &[u8]) -> Result<WatchLease, ApiError> {
    let raw: Value = serde_json::from_slice(bytes).map_err(|_| INVALID_WATCH)?;
    let Some(obj) = raw.as_object() else {
        return Err(INVALID_WATCH);
    };
    if obj.len() != 5 {
        return Err(INVALID_WATCH);
    }
    let lease: WatchLease = serde_json::from_value(raw).map_err(|_| INVALID_WATCH)?;
    if !valid_uuid(&lease.device_id)
        || !valid_uuid(&lease.id)
        || !valid_uuid(&lease.run_id)
        || !valid_uuid(&lease.token)
        || lease.version < 1
    {
        return Err(INVALID_WATCH);
    }
    Ok(lease)
}

fn current_watch_for_lease(
    tx: &Connection,
    owner: &str,
    session_id: &str,
    device_id: &str,
    watch_id: &str,
    now: i64,
) -> Result<StoredWatch, ApiError> {
    require_client(tx, owner, session_id, device_id, now)?;
    let record = load_watch(tx, watch_id)?;
    let Some(record) = record else {
        return Err(ApiError(StatusCode::FORBIDDEN, "查价授权已失效"));
    };
    if record.owner != owner
        || record.binding.as_ref().map(|b| b.device_id.as_str()) != Some(device_id)
        || !binding_valid(tx, owner, record.binding.as_ref(), None)?
    {
        return Err(ApiError(StatusCode::FORBIDDEN, "查价授权已失效"));
    }
    Ok(record)
}

fn require_active_lease(
    tx: &Connection,
    record: &StoredWatch,
    version: i64,
    run_id: &str,
    token: &str,
    now: i64,
) -> Result<(), ApiError> {
    if record.watch.state != "active"
        || record.watch.version != version
        || record.watch.hit.is_some()
        || record.run_id.as_deref() != Some(run_id)
        || record.lease.as_deref() != Some(token)
        || record.lease_until.is_none_or(|until| until <= now)
        || record.watch.deadline <= now
    {
        return Err(ApiError(StatusCode::CONFLICT, "查价领取已失效"));
    }
    if !has_permission(tx, &record.owner, &record.room_id)? {
        return Err(ApiError(StatusCode::FORBIDDEN, "查价权限已变更"));
    }
    Ok(())
}

async fn begin_job(
    caller: LegacyCaller,
    WatchBody(bytes): WatchBody,
) -> Result<Json<Value>, ApiError> {
    let input = parse_lease(&bytes)?;
    let result = caller
        .write(move |tx, session| {
            let now = now_ms()?;
            let mut record = current_watch_for_lease(
                tx,
                &session.user_id,
                &session.session_id,
                &input.device_id,
                &input.id,
                now,
            )?;
            require_active_lease(tx, &record, input.version, &input.run_id, &input.token, now)?;
            if record.started_at.is_some() {
                return Err(ApiError(StatusCode::CONFLICT, "已经开始检查"));
            }
            if !is_public_source(&record.watch.url)
                || !valid_field(&record.watch.field)
                || CURRENCIES
                    .binary_search(&record.watch.currency.as_str())
                    .is_err()
            {
                return Err(ApiError(StatusCode::FORBIDDEN, "请重新核对报价来源"));
            }
            check_public_input(&record.watch.url)?;
            check_public_input(&record.watch.field)?;
            record.started_at = Some(now);
            let remaining_ms = record.lease_until.unwrap_or(now) - now;
            let source = json!({
                "url": record.watch.url,
                "field": record.watch.field,
                "currency": record.watch.currency,
            });
            save_watch(tx, &record, now, false)?;
            Ok(json!({
                "source": source,
                "remainingMs": remaining_ms,
            }))
        })
        .await?;
    Ok(Json(result))
}

fn parse_receipt(bytes: &[u8]) -> Result<WatchReceipt, ApiError> {
    let raw: Value = serde_json::from_slice(bytes).map_err(|_| INVALID_WATCH)?;
    let Some(obj) = raw.as_object() else {
        return Err(INVALID_WATCH);
    };
    if obj.len() != 6 {
        return Err(INVALID_WATCH);
    }
    let receipt: WatchReceipt = serde_json::from_value(raw).map_err(|_| INVALID_WATCH)?;
    if !valid_uuid(&receipt.device_id)
        || !valid_uuid(&receipt.id)
        || !valid_uuid(&receipt.run_id)
        || !valid_uuid(&receipt.token)
        || receipt.version < 1
    {
        return Err(INVALID_WATCH);
    }
    let Some(res_obj) = receipt.result.as_object() else {
        return Err(INVALID_WATCH);
    };
    let valid_result = if res_obj.len() == 1 && res_obj.contains_key("price") {
        valid_amount(&res_obj["price"]).is_some()
    } else if res_obj.len() == 1 && res_obj.contains_key("error") {
        res_obj["error"]
            .as_str()
            .is_some_and(|e| matches!(e, "quote" | "network" | "timeout" | "blocked" | "size"))
    } else if res_obj.len() == 2 && res_obj.get("error").and_then(Value::as_str) == Some("http") {
        res_obj
            .get("status")
            .and_then(Value::as_i64)
            .is_some_and(|s| (100..=599).contains(&s))
    } else {
        false
    };
    if !valid_result {
        return Err(INVALID_WATCH);
    }
    Ok(receipt)
}

async fn finish_job(
    caller: LegacyCaller,
    WatchBody(bytes): WatchBody,
) -> Result<Json<Value>, ApiError> {
    let input = parse_receipt(&bytes)?;
    caller
        .write(move |tx, session| {
            let now = now_ms()?;
            let mut record = current_watch_for_lease(
                tx,
                &session.user_id,
                &session.session_id,
                &input.device_id,
                &input.id,
                now,
            )?;
            let replay_version = if record.watch.state == "matched" {
                record.watch.version - 1
            } else {
                record.watch.version
            };
            if let Some(ref saved) = record.receipt
                && saved.token == input.token
                && input.version == replay_version
                && record.watch.deadline > now
            {
                if !has_permission(tx, &record.owner, &record.room_id)? {
                    return Err(ApiError(StatusCode::FORBIDDEN, "查价权限已变更"));
                }
                if saved != &input {
                    return Err(ApiError(StatusCode::CONFLICT, "回执与原结果不符"));
                }
                return Ok(());
            }

            require_active_lease(tx, &record, input.version, &input.run_id, &input.token, now)?;
            let Some(started_at) = record.started_at else {
                return Err(ApiError(StatusCode::CONFLICT, "尚未开始检查"));
            };
            release_lease(&mut record);
            record.run_id = None;
            record.receipt = Some(input.clone());

            let mut entry = input.result.as_object().cloned().ok_or(INVALID_WATCH)?;
            entry.insert("at".into(), json!(started_at));
            if let Some(ref dev) = record.watch.device {
                entry.insert("device".into(), Value::String(dev.name.clone()));
            }
            record.watch.history.insert(0, Value::Object(entry));
            record.watch.history.truncate(HISTORY_SIZE);
            record.watch.checks += 1;
            if let Some(price) = input.result.get("price").and_then(Value::as_f64)
                && price <= record.watch.target
            {
                record.watch.hit = Some(price);
            }
            record.watch.next = Some(if record.watch.hit.is_some() {
                now
            } else {
                started_at + record.watch.interval_minutes * MINUTE_MS
            });
            save_watch(tx, &record, now, true)?;
            Ok(())
        })
        .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn disable_device(
    caller: LegacyCaller,
    WatchBody(bytes): WatchBody,
) -> Result<Json<Value>, ApiError> {
    let input = parse_client(&bytes)?;
    caller
        .write(move |tx, session| {
            let now = now_ms()?;
            let ok = tx
                .prepare_cached(
                    "SELECT 1 FROM device_registrations d
                     JOIN auth_session s ON s.id = d.sessionId AND s.userId = d.userId
                     WHERE d.userId = ?1 AND julianday(s.expiresAt) > julianday('now')
                       AND d.sessionId = ?2 AND d.id = ?3",
                )?
                .exists(params![
                    session.user_id,
                    session.session_id,
                    input.device_id
                ])?;
            if !ok {
                return Err(ApiError(StatusCode::FORBIDDEN, "只能操作当前登录的设备"));
            }
            tx.prepare_cached("DELETE FROM light_watch_devices WHERE deviceId = ?1")?
                .execute([&input.device_id])?;
            reconcile_list(tx, &session.user_id, now)?;
            Ok(())
        })
        .await?;
    Ok(Json(json!({ "ok": true })))
}

struct CreateWatchParsed {
    request_id: String,
    device: Selection,
    url: String,
    field: String,
    currency: String,
    target: f64,
    interval_minutes: i64,
    deadline: i64,
    zone: String,
    locale: String,
}

fn parse_create_watch(bytes: &[u8]) -> Result<CreateWatchParsed, ApiError> {
    let raw: Value = serde_json::from_slice(bytes).map_err(|_| INVALID_WATCH)?;
    let Some(obj) = raw.as_object() else {
        return Err(INVALID_WATCH);
    };
    const EXPECTED_KEYS: &[&str] = &[
        "url",
        "field",
        "currency",
        "target",
        "intervalMinutes",
        "deadline",
        "zone",
        "locale",
        "requestId",
        "authorize",
        "device",
    ];
    if obj.len() != EXPECTED_KEYS.len() || !obj.keys().all(|k| EXPECTED_KEYS.contains(&k.as_str()))
    {
        return Err(INVALID_WATCH);
    }
    let request_id = obj["requestId"].as_str().ok_or(INVALID_WATCH)?;
    if !valid_request_id(request_id) {
        return Err(INVALID_WATCH);
    }
    if obj["authorize"].as_str() != Some("private-main") {
        return Err(INVALID_WATCH);
    }
    let device: Selection =
        serde_json::from_value(obj["device"].clone()).map_err(|_| INVALID_WATCH)?;
    if !valid_uuid(&device.device_id) || !valid_uuid(&device.grant) {
        return Err(INVALID_WATCH);
    }
    let url = obj["url"].as_str().ok_or(INVALID_WATCH)?;
    if !is_public_source(url) {
        return Err(INVALID_WATCH);
    }
    let field = obj["field"].as_str().ok_or(INVALID_WATCH)?;
    if !valid_field(field) {
        return Err(INVALID_WATCH);
    }
    let currency = obj["currency"].as_str().ok_or(INVALID_WATCH)?;
    if CURRENCIES.binary_search(&currency).is_err() {
        return Err(INVALID_WATCH);
    }
    let target = valid_amount(&obj["target"]).ok_or(INVALID_WATCH)?;
    let interval_minutes = obj["intervalMinutes"].as_i64().ok_or(INVALID_WATCH)?;
    if !(15..=1440).contains(&interval_minutes) {
        return Err(INVALID_WATCH);
    }
    let deadline = obj["deadline"].as_i64().ok_or(INVALID_WATCH)?;
    if deadline < 1 {
        return Err(INVALID_WATCH);
    }
    let zone = obj["zone"].as_str().ok_or(INVALID_WATCH)?;
    if !valid_timezone(zone) {
        return Err(INVALID_WATCH);
    }
    let locale = obj["locale"].as_str().ok_or(INVALID_WATCH)?;
    if !matches!(locale, "zh-CN" | "en") {
        return Err(INVALID_WATCH);
    }

    Ok(CreateWatchParsed {
        request_id: request_id.to_owned(),
        device,
        url: url.to_owned(),
        field: field.to_owned(),
        currency: currency.to_owned(),
        target,
        interval_minutes,
        deadline,
        zone: zone.to_owned(),
        locale: locale.to_owned(),
    })
}

async fn create_watch(
    caller: LegacyCaller,
    WatchBody(bytes): WatchBody,
) -> Result<Json<Value>, ApiError> {
    let input = parse_create_watch(&bytes)?;
    let watch = caller
        .write(move |tx, session| {
            let owner = &session.user_id;
            let prior_raw: Option<String> = tx
                .prepare_cached(
                    "SELECT data FROM light_watches WHERE owner = ?1 AND requestId = ?2",
                )?
                .query_row(params![owner, input.request_id], |row| row.get(0))
                .optional()?;
            if let Some(raw) = prior_raw {
                let prior: StoredWatch = serde_json::from_str(&raw).map_err(|_| INTERNAL_ERROR)?;
                let same_device = prior.original.as_ref() == Some(&input.device);
                let same_config = prior.watch.url == input.url
                    && prior.watch.field == input.field
                    && prior.watch.currency == input.currency
                    && (prior.watch.target - input.target).abs() == 0.0
                    && prior.watch.interval_minutes == input.interval_minutes
                    && prior.watch.deadline == input.deadline
                    && prior.watch.zone == input.zone
                    && prior.watch.locale == input.locale;
                if !same_device || !same_config {
                    return Err(ApiError(StatusCode::CONFLICT, "请求编号已用于其他条件"));
                }
                return serde_json::to_value(&prior.watch).map_err(|_| INTERNAL_ERROR);
            }

            let now = now_ms()?;
            if input.deadline <= now || input.deadline > now + LIFETIME_MS {
                return Err(ApiError(
                    StatusCode::BAD_REQUEST,
                    "请选择未来 30 天内的截止时间",
                ));
            }
            check_public_input(&input.url)?;
            if !is_public_source(&input.url) {
                return Err(BLOCKED_URL);
            }
            check_public_input(&input.field)?;

            let (device, binding) =
                bind_device(tx, owner, &session.session_id, &input.device, now)?;
            charge_command(tx, owner, now)?;

            tx.prepare_cached("DELETE FROM light_watches WHERE owner = ?1 AND retireAt <= ?2")?
                .execute(params![owner, now])?;
            tx.prepare_cached(
                "DELETE FROM light_watches WHERE id IN
                 (SELECT id FROM light_watches WHERE retireAt <= ?1 ORDER BY retireAt LIMIT 128)",
            )?
            .execute([now])?;

            let (owner_total, owner_active): (i64, i64) = tx
                .prepare_cached(
                    "SELECT count(*), count(wakeAt) FROM light_watches WHERE owner = ?1",
                )?
                .query_row([owner], |row| Ok((row.get(0)?, row.get(1)?)))?;
            if owner_active >= 8 || owner_total >= 32 {
                return Err(ApiError(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "查价任务或历史已达账号上限",
                ));
            }

            let instance_total: i64 = tx
                .prepare_cached("SELECT count(*) FROM light_watches")?
                .query_row([], |row| row.get(0))?;
            let instance_active: i64 = tx
                .prepare_cached("SELECT count(*) FROM light_watches WHERE wakeAt IS NOT NULL")?
                .query_row([], |row| row.get(0))?;
            if instance_total >= 8192 || instance_active >= 1000 {
                return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "实例查价额度不足"));
            }

            let room_id = ensure_main_room(tx, owner)?;
            if !has_permission(tx, owner, &room_id)? {
                return Err(ApiError(
                    StatusCode::FORBIDDEN,
                    "请检查私人主对话和主动提醒权限",
                ));
            }

            let id = Uuid::new_v4().to_string();
            let watch = Watch {
                url: input.url,
                field: input.field,
                currency: input.currency,
                target: input.target,
                interval_minutes: input.interval_minutes,
                deadline: input.deadline,
                zone: input.zone,
                locale: input.locale,
                id: id.clone(),
                device: Some(device),
                state: "active".into(),
                version: 1,
                next: Some(now),
                hit: None,
                reason: None,
                progress: None,
                notified_at: None,
                history: Vec::new(),
                checks: 0,
            };
            let record = StoredWatch {
                protocol: 1,
                owner: owner.clone(),
                room_id,
                watch: watch.clone(),
                original: Some(input.device),
                binding: Some(binding),
                last_command: None,
                last_attempt: None,
                run_id: None,
                lease: None,
                lease_until: None,
                started_at: None,
                receipt: None,
                sends: 0,
            };
            let data = serde_json::to_string(&record).map_err(|_| INTERNAL_ERROR)?;
            tx.prepare_cached(
                "INSERT INTO light_watches(id, owner, requestId, data, wakeAt)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?
            .execute(params![id, owner, input.request_id, data, now])?;
            notify_auth_change(tx, owner, "lightWatch", &id)?;

            serde_json::to_value(&watch).map_err(|_| INTERNAL_ERROR)
        })
        .await?;
    Ok(Json(watch))
}

fn parse_watch_command(bytes: &[u8]) -> Result<WatchCommand, ApiError> {
    let raw: Value = serde_json::from_slice(bytes).map_err(|_| INVALID_WATCH)?;
    let Some(obj) = raw.as_object() else {
        return Err(INVALID_WATCH);
    };
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .ok_or(INVALID_WATCH)?;
    match action {
        "check" | "pause" | "resume" | "cancel" | "revoke" => {
            if obj.len() != 3 {
                return Err(INVALID_WATCH);
            }
        }
        "bind" => {
            if obj.len() != 4 || !obj.contains_key("device") {
                return Err(INVALID_WATCH);
            }
        }
        _ => return Err(INVALID_WATCH),
    }
    let cmd: WatchCommand = serde_json::from_value(raw).map_err(|_| INVALID_WATCH)?;
    if !valid_request_id(&cmd.request_id) || cmd.version < 1 {
        return Err(INVALID_WATCH);
    }
    if let Some(ref dev) = cmd.device
        && (!valid_uuid(&dev.device_id) || !valid_uuid(&dev.grant))
    {
        return Err(INVALID_WATCH);
    }
    Ok(cmd)
}

async fn change_watch(
    caller: LegacyCaller,
    Path(id): Path<String>,
    WatchBody(bytes): WatchBody,
) -> Result<Json<Value>, ApiError> {
    let input = parse_watch_command(&bytes)?;
    let watch = caller
        .write(move |tx, session| {
            let owner = &session.user_id;
            let Some(mut record) = load_watch(tx, &id)? else {
                return Err(ApiError(StatusCode::NOT_FOUND, "查价任务不存在"));
            };
            if record.owner != *owner {
                return Err(ApiError(StatusCode::NOT_FOUND, "查价任务不存在"));
            }
            if let Some(ref last) = record.last_command
                && last.request_id == input.request_id
            {
                if last != &input {
                    return Err(ApiError(StatusCode::CONFLICT, "请求编号已使用"));
                }
                return serde_json::to_value(&record.watch).map_err(|_| INTERNAL_ERROR);
            }
            let now = now_ms()?;
            if record.watch.version != input.version
                || record.watch.deadline <= now
                || !matches!(record.watch.state.as_str(), "active" | "paused")
            {
                return Err(ApiError(StatusCode::CONFLICT, "任务已结束或变更，请刷新"));
            }

            match input.action.as_str() {
                "cancel" => stop_watch(&mut record, "cancelled", None),
                "revoke" if record.binding.is_some() => unbind_watch(&mut record),
                "pause" if record.watch.state == "active" => {
                    stop_watch(&mut record, "paused", None)
                }
                action => {
                    let is_bind = action == "bind"
                        && record.binding.is_none()
                        && record.watch.state == "paused";
                    let is_resume = action == "resume" && record.watch.state == "paused";
                    let is_check = action == "check"
                        && record.watch.state == "active"
                        && record.watch.hit.is_none()
                        && record.lease.is_none();
                    if !is_bind && !is_resume && !is_check {
                        return Err(ApiError(StatusCode::CONFLICT, "当前状态无法执行，请刷新"));
                    }
                    if is_bind {
                        if record.watch.hit.is_none() && !is_public_source(&record.watch.url) {
                            return Err(ApiError(
                                StatusCode::FORBIDDEN,
                                "请使用公开 HTTPS 域名重新创建计划",
                            ));
                        }
                        let sel = input.device.as_ref().ok_or(INVALID_WATCH)?;
                        let (dev, binding) = bind_device(tx, owner, &session.session_id, sel, now)?;
                        record.watch.device = Some(dev);
                        record.binding = Some(binding);
                    }
                    if !binding_valid(
                        tx,
                        owner,
                        record.binding.as_ref(),
                        Some(&session.session_id),
                    )? {
                        return Err(ApiError(StatusCode::FORBIDDEN, "请重新选择执行设备"));
                    }
                    if !has_permission(tx, owner, &record.room_id)? {
                        return Err(ApiError(
                            StatusCode::FORBIDDEN,
                            "请检查私人主对话和主动提醒权限",
                        ));
                    }
                    charge_command(tx, owner, now)?;
                    let available_at = record.last_attempt.unwrap_or(0) + MINUTE_MS;
                    if is_check && available_at > now {
                        return Err(ApiError(
                            StatusCode::TOO_MANY_REQUESTS,
                            "每项任务每分钟只能检查一次",
                        ));
                    }
                    record.watch.next = Some(if record.watch.hit.is_some() {
                        now
                    } else {
                        let base = now.max(available_at);
                        if is_bind {
                            base.max(record.watch.next.unwrap_or(0))
                        } else {
                            base
                        }
                    });
                    record.watch.progress = None;
                    record.run_id = None;
                    record.watch.state = "active".into();
                    record.watch.reason = None;
                    record.watch.version += 1;
                    record.sends = 0;
                }
            }

            record.last_command = Some(input);
            save_watch(tx, &record, now, true)?;
            serde_json::to_value(&record.watch).map_err(|_| INTERNAL_ERROR)
        })
        .await?;
    Ok(Json(watch))
}
