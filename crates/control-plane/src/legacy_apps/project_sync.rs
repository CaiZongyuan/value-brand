//! Legacy personal project/widget sync (`/api/light-apps/project-sync*`) and retired
//! legacy server function receipt endpoints (`/api/light-apps/functions*`).
//! 100% parity with `packages/light-apps/projects/{sync-routes,sync-contract,function-routes}.ts`.
use std::collections::HashSet;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, FromRequest, Path, RawQuery, Request},
    http::StatusCode,
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use unicode_properties::{GeneralCategoryGroup, UnicodeGeneralCategory};

use super::{LegacyCaller, now_ms, sha256_hex, share_usage_bytes, valid_uuid};
use crate::{ApiError, INTERNAL_ERROR, Snapshot};

const PROJECT_FILES_MAX: usize = 48;
const PROJECT_BYTES_MAX: usize = 256 * 1024;
const PROJECT_FILE_BYTES_MAX: usize = 128 * 1024;
const PROJECT_DATA_BYTES_MAX: usize = 2 * 1024 * 1024;
const PROJECT_DEPS_MAX: usize = 12;
const PROJECT_VERSIONS_MAX: usize = 12;
const PROJECT_TURNS_MAX: usize = 32;
const PROJECT_TESTS_MAX: usize = 12;
const PROJECT_BUNDLE_BYTES_MAX: usize = 2 * 1024 * 1024;
const INSTANCE_BYTES_MAX: i64 = 128 * 1024 * 1024;
const MAX_TIMESTAMP: i64 = 8_640_000_000_000_000;
const MAX_DEPTH: usize = 32;

const WIDGET_TITLE_MAX: usize = 80;
const WIDGET_HTML_MAX: usize = 128 * 1024;
const WIDGET_STATE_MAX: usize = 64 * 1024;
const WIDGET_REQUEST_MAX: usize = 4000;
const WIDGET_VERSIONS_MAX: usize = 12;
const WIDGET_PREFIX: &str = "widget:";

const SYNC_BODY_LIMIT: usize = PROJECT_DATA_BYTES_MAX + 1024;
const FUNCTION_BODY_LIMIT: usize = 896 * 1024;

const SYNC_CONFLICT: ApiError = ApiError(
    StatusCode::CONFLICT,
    "个人同步版本已变更，请刷新后核对两份内容",
);
const INSTANCE_CHANGED: ApiError = ApiError(StatusCode::CONFLICT, "实例已变更，请重新登录");
const INVALID_SYNC_KEY: ApiError = ApiError(StatusCode::BAD_REQUEST, "工程或同步范围无效");
const INVALID_SYNC_REQ: ApiError = ApiError(StatusCode::BAD_REQUEST, "请检查同步请求");
const INVALID_SYNC_PAYLOAD: ApiError = ApiError(
    StatusCode::BAD_REQUEST,
    "同步内容无效，请检查格式、凭据和授权字段",
);
const SYNC_NOT_FOUND: ApiError = ApiError(StatusCode::NOT_FOUND, "找不到个人同步副本");
const SYNC_TOO_LARGE: ApiError = ApiError(StatusCode::PAYLOAD_TOO_LARGE, "同步内容过大");
const QUOTA_EXCEEDED: ApiError = ApiError(
    StatusCode::PAYLOAD_TOO_LARGE,
    "轻应用存储空间不足，请清理后重试",
);

const FN_CONFLICT: ApiError = ApiError(StatusCode::CONFLICT, "函数数据或请求已变更，请核对后重试");
const FN_TOO_LARGE: ApiError = ApiError(StatusCode::PAYLOAD_TOO_LARGE, "函数请求过大");
const FN_INVALID: ApiError = ApiError(StatusCode::BAD_REQUEST, "请检查函数请求参数");

pub(super) fn routes() -> Router<Snapshot> {
    Router::new()
        .route("/api/light-apps/project-sync", get(list_sync))
        .route(
            "/api/light-apps/project-sync/{id}",
            get(list_sync_for_project),
        )
        .route(
            "/api/light-apps/project-sync/{id}/{part}",
            get(get_sync_part)
                .post(post_sync_part)
                .delete(delete_sync_part)
                .layer(DefaultBodyLimit::max(SYNC_BODY_LIMIT)),
        )
        .route(
            "/api/light-apps/functions/run",
            post(run_legacy_function).layer(DefaultBodyLimit::max(FUNCTION_BODY_LIMIT)),
        )
        .route(
            "/api/light-apps/functions/{projectId}",
            get(get_legacy_functions).delete(delete_legacy_functions),
        )
}

struct SyncBody(Bytes);

impl FromRequest<Snapshot> for SyncBody {
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &Snapshot) -> Result<Self, ApiError> {
        let bytes = Bytes::from_request(request, state).await.map_err(|error| {
            if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
                SYNC_TOO_LARGE
            } else {
                INVALID_SYNC_REQ
            }
        })?;
        Ok(Self(bytes))
    }
}

struct FunctionBody(Bytes);

impl FromRequest<Snapshot> for FunctionBody {
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &Snapshot) -> Result<Self, ApiError> {
        let bytes = Bytes::from_request(request, state).await.map_err(|error| {
            if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
                FN_TOO_LARGE
            } else {
                FN_INVALID
            }
        })?;
        Ok(Self(bytes))
    }
}

fn query_param(raw: Option<&str>, name: &str) -> Option<String> {
    let raw = raw?;
    form_urlencoded::parse(raw.as_bytes())
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
}

fn check_sync_access(
    caller: &LegacyCaller,
    raw_query: Option<&str>,
    legacy: bool,
) -> Result<(), ApiError> {
    caller.require_expected_user_header()?;
    let instance_param = query_param(raw_query, "instance");
    if (!legacy || instance_param.is_some())
        && instance_param.as_deref() != Some(caller.snapshot.instance_id.as_str())
    {
        return Err(INSTANCE_CHANGED);
    }
    Ok(())
}

fn valid_project_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && id != "."
        && id != ".."
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'.' | b'-'))
}

fn valid_part(part: &str) -> bool {
    matches!(part, "project" | "data" | "development")
}

fn valid_request_id(id: &str) -> bool {
    (16..=80).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn is_safe_js_name(name: &str) -> bool {
    !matches!(
        name,
        "__proto__"
            | "prototype"
            | "constructor"
            | "hasOwnProperty"
            | "isPrototypeOf"
            | "propertyIsEnumerable"
            | "toLocaleString"
            | "toString"
            | "valueOf"
            | "__defineGetter__"
            | "__defineSetter__"
            | "__lookupGetter__"
            | "__lookupSetter__"
    )
}

fn valid_relative_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 512 {
        return false;
    }
    if path
        .bytes()
        .any(|b| matches!(b, b'\\' | b':' | b'%' | b'?' | b'#' | 0x00..=0x1f | 0x7f))
    {
        return false;
    }
    path.split('/').all(|seg| {
        !seg.is_empty() && seg == seg.trim() && seg != "." && seg != ".." && is_safe_js_name(seg)
    })
}

fn valid_package_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 214 {
        return false;
    }
    let rest = if let Some(scoped) = name.strip_prefix('@') {
        let Some((scope, pkg)) = scoped.split_once('/') else {
            return false;
        };
        if !valid_npm_segment(scope) {
            return false;
        }
        pkg
    } else {
        name
    };
    valid_npm_segment(rest)
}

fn valid_npm_segment(seg: &str) -> bool {
    let mut bytes = seg.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !matches!(first, b'a'..=b'z' | b'0'..=b'9') {
        return false;
    }
    bytes.all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-'))
}

fn valid_exact_semver(version: &str) -> bool {
    if version.is_empty() || version.len() > 256 {
        return false;
    }
    let (core_and_pre, build) = match version.split_once('+') {
        Some((a, b)) => (a, Some(b)),
        None => (version, None),
    };
    if let Some(build) = build
        && (build.is_empty()
            || build.split('.').any(|part| {
                part.is_empty() || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            }))
    {
        return false;
    }
    let (core, pre) = match core_and_pre.split_once('-') {
        Some((a, b)) => (a, Some(b)),
        None => (core_and_pre, None),
    };
    if let Some(pre) = pre
        && (pre.is_empty()
            || pre.split('.').any(|part| {
                part.is_empty()
                    || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    || (part.len() > 1
                        && part.starts_with('0')
                        && part.bytes().all(|b| b.is_ascii_digit()))
            }))
    {
        return false;
    }
    let mut parts = core.split('.');
    let (Some(maj), Some(min), Some(pat), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    for p in [maj, min, pat] {
        if p.is_empty()
            || (p.len() > 1 && p.starts_with('0'))
            || !p.bytes().all(|b| b.is_ascii_digit())
        {
            return false;
        }
        let Ok(n) = p.parse::<u64>() else {
            return false;
        };
        if n > 9_007_199_254_740_991 {
            return false;
        }
    }
    true
}

fn valid_function_name(name: &str) -> bool {
    if !is_safe_js_name(name) {
        return false;
    }
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    let is_id_start = |c: char| {
        c == '$' || c == '_' || matches!(c.general_category_group(), GeneralCategoryGroup::Letter)
    };
    let is_id_continue = |c: char| {
        is_id_start(c)
            || matches!(
                c.general_category_group(),
                GeneralCategoryGroup::Number | GeneralCategoryGroup::Mark
            )
    };
    if !is_id_start(first) {
        return false;
    }
    let mut count = 1usize;
    for c in chars {
        count += 1;
        if count > 128 || !is_id_continue(c) {
            return false;
        }
    }
    true
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_private_field_key(key: &str) -> bool {
    let norm: String = key
        .chars()
        .filter(|c| !matches!(c, '-' | '_' | ' '))
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if matches!(
        norm.as_str(),
        "apikey"
            | "privatekey"
            | "secretkey"
            | "accesskey"
            | "modelkey"
            | "password"
            | "passwd"
            | "authorization"
            | "bearer"
            | "token"
            | "accesstoken"
            | "refreshtoken"
            | "authtoken"
            | "sessiontoken"
            | "apitoken"
            | "devicetoken"
            | "providertoken"
            | "credential"
            | "credentials"
            | "secret"
            | "secrets"
            | "clientsecret"
            | "clientsecrets"
            | "cookie"
            | "cookies"
            | "permission"
            | "permissions"
            | "grant"
            | "grants"
            | "authorizations"
            | "pluginpermission"
            | "pluginpermissions"
            | "plugingrant"
            | "plugingrants"
            | "pluginauthorization"
            | "pluginauthorizations"
            | "devicepermission"
            | "devicepermissions"
            | "devicegrant"
            | "devicegrants"
            | "deviceauthorization"
            | "deviceauthorizations"
    ) {
        return true;
    }
    let lower = key.to_ascii_lowercase();
    lower
        .split('/')
        .any(|seg| seg == ".env" || seg.starts_with(".env."))
}

/// Exact zero-dependency Rust equivalent of `embeddedSecret` in `sync-contract.ts`.
pub(crate) fn contains_embedded_secret(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let len = bytes.len();

    // Branch 3: -----BEGIN [\w ]*PRIVATE KEY-----
    let mut search_from = 0;
    while let Some(pos) = lower[search_from..].find("-----begin ") {
        let start = search_from + pos + "-----begin ".len();
        if let Some(end_rel) = lower[start..].find("private key-----") {
            let mid = &bytes[start..start + end_rel];
            if mid.iter().all(|&b| is_word_byte(b) || b == b' ') {
                return true;
            }
        }
        search_from = start;
    }

    const KV_TOKENS: &[&str] = &[
        "password",
        "api_key",
        "api-key",
        "apikey",
        "access_token",
        "access-token",
        "accesstoken",
        "refresh_token",
        "refresh-token",
        "refreshtoken",
        "auth_token",
        "auth-token",
        "authtoken",
        "session_token",
        "session-token",
        "sessiontoken",
        "_token",
        "-token",
        "token",
        "client_secret",
        "client-secret",
        "clientsecret",
        "plugin_grants",
        "plugin-grants",
        "plugingrants",
        "plugin_grant",
        "plugin-grant",
        "plugingrant",
        "credentials",
        "credential",
    ];

    for i in 0..len {
        let at_boundary = i == 0 || !is_word_byte(bytes[i - 1]);
        if !at_boundary {
            continue;
        }
        let rest = &bytes[i..];

        // Branch 1: \bBearer\s+[\w.~-]+
        if rest.starts_with(b"bearer") {
            let mut j = i + 6;
            let ws_start = j;
            while j < len && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > ws_start
                && j < len
                && (is_word_byte(bytes[j]) || matches!(bytes[j], b'.' | b'~' | b'-'))
            {
                return true;
            }
        }

        // Branch 2: \bsk-[a-zA-Z0-9_-]{12,}
        if rest.starts_with(b"sk-") {
            let mut j = i + 3;
            while j < len && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b'_' | b'-')) {
                j += 1;
            }
            if j - (i + 3) >= 12 {
                return true;
            }
        }

        // Branch 4: \b(?:password|api[_-]?key|...)["']?\s*[:=]\s*["']?[^\s"',;}]+
        for kw in KV_TOKENS {
            let kb = kw.as_bytes();
            if rest.starts_with(kb) {
                let mut j = i + kb.len();
                if j < len && matches!(bytes[j], b'"' | b'\'') {
                    j += 1;
                }
                while j < len && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < len && matches!(bytes[j], b':' | b'=') {
                    j += 1;
                    while j < len && bytes[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if j < len && matches!(bytes[j], b'"' | b'\'') {
                        j += 1;
                    }
                    if j < len
                        && !bytes[j].is_ascii_whitespace()
                        && !matches!(bytes[j], b'"' | b'\'' | b',' | b';' | b'}')
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn check_private_fields(value: &Value, depth: usize) -> Result<(), ApiError> {
    if depth > MAX_DEPTH {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    match value {
        Value::String(s) => {
            if contains_embedded_secret(s) {
                return Err(INVALID_SYNC_PAYLOAD);
            }
        }
        Value::Array(arr) => {
            for item in arr {
                check_private_fields(item, depth + 1)?;
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                if !is_safe_js_name(k) || is_private_field_key(k) {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                check_private_fields(v, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn check_widget_state(value: &Value, max_bytes: usize) -> Result<(), ApiError> {
    if !value.is_object() {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    fn walk(v: &Value, depth: usize) -> Result<(), ApiError> {
        if depth > MAX_DEPTH {
            return Err(INVALID_SYNC_PAYLOAD);
        }
        match v {
            Value::Object(map) => {
                for (k, val) in map {
                    if matches!(k.as_str(), "__proto__" | "constructor" | "prototype") {
                        return Err(INVALID_SYNC_PAYLOAD);
                    }
                    walk(val, depth + 1)?;
                }
            }
            Value::Array(items) => {
                for item in items {
                    walk(item, depth + 1)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    walk(value, 0)?;
    let encoded = serde_json::to_string(value).map_err(|_| INVALID_SYNC_PAYLOAD)?;
    if encoded.len() > max_bytes {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    Ok(())
}

fn fits_utf8(text: &str, max_bytes: usize) -> bool {
    text.len() <= max_bytes
}

fn validate_widget_snapshot(part: &str, value: &Value) -> Result<(), ApiError> {
    let Some(obj) = value.as_object() else {
        return Err(INVALID_SYNC_PAYLOAD);
    };
    match part {
        "data" => {
            if obj.len() != 1 || !obj.contains_key("state") {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            check_widget_state(&obj["state"], WIDGET_STATE_MAX)?;
        }
        "development" => {
            if obj.len() != 1 || !obj.contains_key("requests") {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            let Some(requests) = obj["requests"].as_array() else {
                return Err(INVALID_SYNC_PAYLOAD);
            };
            if requests.len() > WIDGET_VERSIONS_MAX {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            for item in requests {
                let Some(m) = item.as_object() else {
                    return Err(INVALID_SYNC_PAYLOAD);
                };
                if m.len() != 3 {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                let version = m.get("version").and_then(Value::as_i64).unwrap_or(0);
                let created_at = m.get("createdAt").and_then(Value::as_i64).unwrap_or(-1);
                let req = m.get("request").and_then(Value::as_str);
                if version < 1
                    || created_at < 0
                    || req.is_none_or(|r| r.encode_utf16().count() > WIDGET_REQUEST_MAX)
                {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
            }
        }
        "project" => {
            if obj.len() != 1 || !obj.contains_key("versions") {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            let Some(versions) = obj["versions"].as_array() else {
                return Err(INVALID_SYNC_PAYLOAD);
            };
            if versions.is_empty() || versions.len() > WIDGET_VERSIONS_MAX {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            let mut prev: Option<(i64, i64)> = None;
            for item in versions {
                let Some(m) = item.as_object() else {
                    return Err(INVALID_SYNC_PAYLOAD);
                };
                if m.len() != 5 {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                let version = m.get("version").and_then(Value::as_i64).unwrap_or(0);
                let created_at = m.get("createdAt").and_then(Value::as_i64).unwrap_or(-1);
                let title = m.get("title").and_then(Value::as_str).unwrap_or("");
                let html = m.get("html").and_then(Value::as_str).unwrap_or("");
                let request = m.get("request").and_then(Value::as_str);
                if version < 1
                    || created_at < 0
                    || title.trim().is_empty()
                    || title.encode_utf16().count() > WIDGET_TITLE_MAX
                    || html.trim().is_empty()
                    || !fits_utf8(html, WIDGET_HTML_MAX)
                    || request != Some("")
                {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                if let Some((pv, pc)) = prev
                    && (version != pv + 1 || created_at < pc)
                {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                prev = Some((version, created_at));
            }
        }
        _ => return Err(INVALID_SYNC_KEY),
    }
    check_private_fields(value, 0)?;
    let encoded = serde_json::to_string(value).map_err(|_| INVALID_SYNC_PAYLOAD)?;
    if encoded.len() > PROJECT_DATA_BYTES_MAX {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    Ok(())
}

fn validate_project_draft(
    value: &Value,
    require_populated_entry: bool,
) -> Result<Map<String, Value>, ApiError> {
    let Some(obj) = value.as_object() else {
        return Err(INVALID_SYNC_PAYLOAD);
    };
    let allowed_keys: HashSet<&str> = [
        "format",
        "kind",
        "title",
        "entry",
        "files",
        "dependencies",
        "functions",
        "tests",
    ]
    .into_iter()
    .collect();
    if obj.len() != allowed_keys.len() || !obj.keys().all(|k| allowed_keys.contains(k.as_str())) {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    if obj.get("format").and_then(Value::as_i64) != Some(1) {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
    if !matches!(kind, "web" | "react" | "plugin") {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    let title = obj.get("title").and_then(Value::as_str).unwrap_or("");
    if title.trim().is_empty() || title.encode_utf16().count() > 160 {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    let entry = obj.get("entry").and_then(Value::as_str).unwrap_or("");
    if !valid_relative_path(entry) {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    let ext_ok = match kind {
        "web" => entry.ends_with(".html"),
        "react" => entry.ends_with(".jsx") || entry.ends_with(".tsx"),
        "plugin" => entry.ends_with(".js"),
        _ => false,
    };
    if !ext_ok {
        return Err(INVALID_SYNC_PAYLOAD);
    }

    let Some(files) = obj.get("files").and_then(Value::as_object) else {
        return Err(INVALID_SYNC_PAYLOAD);
    };
    if files.len() > PROJECT_FILES_MAX {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    for (name, content) in files {
        let Some(text) = content.as_str() else {
            return Err(INVALID_SYNC_PAYLOAD);
        };
        if !valid_relative_path(name) || !fits_utf8(text, PROJECT_FILE_BYTES_MAX) {
            return Err(INVALID_SYNC_PAYLOAD);
        }
    }

    let Some(deps) = obj.get("dependencies").and_then(Value::as_object) else {
        return Err(INVALID_SYNC_PAYLOAD);
    };
    if deps.len() > PROJECT_DEPS_MAX {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    for (pkg, ver) in deps {
        let Some(ver_str) = ver.as_str() else {
            return Err(INVALID_SYNC_PAYLOAD);
        };
        if !is_safe_js_name(pkg) || !valid_package_name(pkg) || !valid_exact_semver(ver_str) {
            return Err(INVALID_SYNC_PAYLOAD);
        }
    }

    let Some(functions) = obj.get("functions").and_then(Value::as_object) else {
        return Err(INVALID_SYNC_PAYLOAD);
    };
    if functions.len() > PROJECT_FILES_MAX {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    for (fname, fpath) in functions {
        let Some(path_str) = fpath.as_str() else {
            return Err(INVALID_SYNC_PAYLOAD);
        };
        if !valid_function_name(fname)
            || !valid_relative_path(path_str)
            || !path_str.ends_with(".js")
        {
            return Err(INVALID_SYNC_PAYLOAD);
        }
    }

    let Some(tests) = obj.get("tests").and_then(Value::as_array) else {
        return Err(INVALID_SYNC_PAYLOAD);
    };
    if tests.len() > PROJECT_TESTS_MAX {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    for step in tests {
        let Some(m) = step.as_object() else {
            return Err(INVALID_SYNC_PAYLOAD);
        };
        for k in m.keys() {
            if !matches!(k.as_str(), "action" | "selector" | "value") {
                return Err(INVALID_SYNC_PAYLOAD);
            }
        }
        let action = m.get("action").and_then(Value::as_str).unwrap_or("");
        if !matches!(action, "click" | "fill" | "expectText") {
            return Err(INVALID_SYNC_PAYLOAD);
        }
        let selector = m.get("selector").and_then(Value::as_str).unwrap_or("");
        if selector.trim().is_empty() || selector.encode_utf16().count() > 1024 {
            return Err(INVALID_SYNC_PAYLOAD);
        }
        match m.get("value") {
            Some(v) => {
                let Some(s) = v.as_str() else {
                    return Err(INVALID_SYNC_PAYLOAD);
                };
                if s.encode_utf16().count() > 8192 {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
            }
            None if action != "click" => return Err(INVALID_SYNC_PAYLOAD),
            None => {}
        }
    }

    if require_populated_entry {
        let has_content = |file: &str| {
            files
                .get(file)
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty())
        };
        if !has_content(entry) {
            return Err(INVALID_SYNC_PAYLOAD);
        }
        for fpath in functions.values() {
            if let Some(p) = fpath.as_str()
                && !has_content(p)
            {
                return Err(INVALID_SYNC_PAYLOAD);
            }
        }
    }

    let raw = serde_json::to_string(value).map_err(|_| INVALID_SYNC_PAYLOAD)?;
    if !fits_utf8(&raw, PROJECT_BYTES_MAX) {
        return Err(INVALID_SYNC_PAYLOAD);
    }

    Ok(deps.clone())
}

fn validate_project_snapshot(part: &str, value: &Value) -> Result<(), ApiError> {
    let Some(obj) = value.as_object() else {
        return Err(INVALID_SYNC_PAYLOAD);
    };
    match part {
        "project" => {
            if obj.len() != 2 || !obj.contains_key("draft") || !obj.contains_key("versions") {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            validate_project_draft(&obj["draft"], false)?;
            let Some(versions) = obj["versions"].as_array() else {
                return Err(INVALID_SYNC_PAYLOAD);
            };
            if versions.len() > PROJECT_VERSIONS_MAX {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            let mut prev: Option<(i64, i64)> = None;
            for item in versions {
                let Some(m) = item.as_object() else {
                    return Err(INVALID_SYNC_PAYLOAD);
                };
                for k in m.keys() {
                    if !matches!(
                        k.as_str(),
                        "number"
                            | "createdAt"
                            | "project"
                            | "lock"
                            | "compiledHtml"
                            | "contentDigest"
                            | "sdkVersion"
                            | "reactRuntimeVersion"
                    ) {
                        return Err(INVALID_SYNC_PAYLOAD);
                    }
                }
                let number = m.get("number").and_then(Value::as_i64).unwrap_or(0);
                let created_at = m.get("createdAt").and_then(Value::as_i64).unwrap_or(-1);
                if number < 1 || !(0..=MAX_TIMESTAMP).contains(&created_at) {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                let Some(proj) = m.get("project") else {
                    return Err(INVALID_SYNC_PAYLOAD);
                };
                let deps = validate_project_draft(proj, true)?;
                let Some(lock) = m.get("lock").and_then(Value::as_object) else {
                    return Err(INVALID_SYNC_PAYLOAD);
                };
                if lock.len() != deps.len() || lock.len() > PROJECT_DEPS_MAX {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                for (pkg, expected_ver) in &deps {
                    let Some(entry) = lock.get(pkg).and_then(Value::as_object) else {
                        return Err(INVALID_SYNC_PAYLOAD);
                    };
                    if entry.len() != 2 {
                        return Err(INVALID_SYNC_PAYLOAD);
                    }
                    let ver = entry.get("version").and_then(Value::as_str).unwrap_or("");
                    let integrity = entry.get("integrity").and_then(Value::as_str).unwrap_or("");
                    if Some(ver) != expected_ver.as_str()
                        || !valid_exact_semver(ver)
                        || integrity.is_empty()
                        || integrity.len() > 512
                        || integrity.chars().any(char::is_whitespace)
                    {
                        return Err(INVALID_SYNC_PAYLOAD);
                    }
                }
                if let Some(html) = m.get("compiledHtml") {
                    let Some(s) = html.as_str() else {
                        return Err(INVALID_SYNC_PAYLOAD);
                    };
                    if !fits_utf8(s, PROJECT_BUNDLE_BYTES_MAX) {
                        return Err(INVALID_SYNC_PAYLOAD);
                    }
                }
                if let Some(dig) = m.get("contentDigest") {
                    let Some(s) = dig.as_str() else {
                        return Err(INVALID_SYNC_PAYLOAD);
                    };
                    if s.len() != 64 || !s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
                        return Err(INVALID_SYNC_PAYLOAD);
                    }
                }
                if let Some(sdk) = m.get("sdkVersion")
                    && sdk.as_i64().is_none_or(|n| n < 1)
                {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                if let Some(rt) = m.get("reactRuntimeVersion")
                    && rt.as_str().is_none_or(|s| s.len() > 64)
                {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                if let Some((pn, pc)) = prev
                    && (number != pn + 1 || created_at < pc)
                {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                prev = Some((number, created_at));
            }
        }
        "data" => {
            if obj.len() != 2 || !obj.contains_key("kind") || !obj.contains_key("data") {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            let kind = obj["kind"].as_str().unwrap_or("");
            if !matches!(kind, "web" | "react" | "plugin") {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            let Some(data) = obj["data"].as_object() else {
                return Err(INVALID_SYNC_PAYLOAD);
            };
            for k in data.keys() {
                if !matches!(k.as_str(), "state" | "tables" | "files" | "functions") {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
            }
            let Some(state) = data.get("state") else {
                return Err(INVALID_SYNC_PAYLOAD);
            };
            if !state.is_object() {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            let Some(tables) = data.get("tables").and_then(Value::as_object) else {
                return Err(INVALID_SYNC_PAYLOAD);
            };
            for (tname, rows) in tables {
                if tname.trim().is_empty() || tname.len() > 512 || !is_safe_js_name(tname) {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                let Some(row_map) = rows.as_object() else {
                    return Err(INVALID_SYNC_PAYLOAD);
                };
                for rname in row_map.keys() {
                    if rname.trim().is_empty() || rname.len() > 512 || !is_safe_js_name(rname) {
                        return Err(INVALID_SYNC_PAYLOAD);
                    }
                }
            }
            let Some(files) = data.get("files").and_then(Value::as_object) else {
                return Err(INVALID_SYNC_PAYLOAD);
            };
            for (fpath, content) in files {
                if !valid_relative_path(fpath) || !content.is_string() {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
            }
            if let Some(fns) = data.get("functions") {
                let Some(fn_map) = fns.as_object() else {
                    return Err(INVALID_SYNC_PAYLOAD);
                };
                for (fname, fdb) in fn_map {
                    if !valid_function_name(fname) {
                        return Err(INVALID_SYNC_PAYLOAD);
                    }
                    check_widget_state(fdb, WIDGET_STATE_MAX)?;
                }
            }
        }
        "development" => {
            if obj.len() != 3
                || !obj.contains_key("kind")
                || !obj.contains_key("prompt")
                || !obj.contains_key("turns")
            {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            let kind = obj["kind"].as_str().unwrap_or("");
            if !matches!(kind, "web" | "react" | "plugin") {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            let Some(prompt) = obj["prompt"].as_str() else {
                return Err(INVALID_SYNC_PAYLOAD);
            };
            if prompt.encode_utf16().count() > 16_384 {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            let Some(turns) = obj["turns"].as_array() else {
                return Err(INVALID_SYNC_PAYLOAD);
            };
            if turns.len() > PROJECT_TURNS_MAX {
                return Err(INVALID_SYNC_PAYLOAD);
            }
            for turn in turns {
                let Some(m) = turn.as_object() else {
                    return Err(INVALID_SYNC_PAYLOAD);
                };
                for k in m.keys() {
                    if !matches!(
                        k.as_str(),
                        "request"
                            | "answer"
                            | "summary"
                            | "startedAt"
                            | "status"
                            | "steps"
                            | "characters"
                            | "error"
                            | "version"
                    ) {
                        return Err(INVALID_SYNC_PAYLOAD);
                    }
                }
                let Some(req) = m.get("request").and_then(Value::as_str) else {
                    return Err(INVALID_SYNC_PAYLOAD);
                };
                if req.encode_utf16().count() > 16_384 {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                for opt_msg in ["answer", "summary", "error"] {
                    if let Some(v) = m.get(opt_msg)
                        && v.as_str().is_none_or(|s| s.encode_utf16().count() > 16_384)
                    {
                        return Err(INVALID_SYNC_PAYLOAD);
                    }
                }
                let started_at = m.get("startedAt").and_then(Value::as_i64).unwrap_or(-1);
                if !(0..=MAX_TIMESTAMP).contains(&started_at) {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                let status = m.get("status").and_then(Value::as_str).unwrap_or("");
                if !matches!(status, "running" | "ready" | "failed" | "stopped") {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                let Some(steps) = m.get("steps").and_then(Value::as_array) else {
                    return Err(INVALID_SYNC_PAYLOAD);
                };
                if steps.len() > 64
                    || steps
                        .iter()
                        .any(|s| s.as_str().is_none_or(|t| t.encode_utf16().count() > 1024))
                {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                if let Some(c) = m.get("characters")
                    && c.as_i64().is_none_or(|n| n < 0)
                {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
                if let Some(v) = m.get("version")
                    && v.as_i64().is_none_or(|n| n < 1)
                {
                    return Err(INVALID_SYNC_PAYLOAD);
                }
            }
        }
        _ => return Err(INVALID_SYNC_KEY),
    }

    check_private_fields(value, 0)?;
    let encoded = serde_json::to_string(value).map_err(|_| INVALID_SYNC_PAYLOAD)?;
    if encoded.len() > PROJECT_DATA_BYTES_MAX {
        return Err(INVALID_SYNC_PAYLOAD);
    }
    Ok(())
}

fn validate_and_encode_payload(id: &str, part: &str, value: &Value) -> Result<String, ApiError> {
    if id.starts_with(WIDGET_PREFIX) {
        validate_widget_snapshot(part, value)?;
    } else {
        validate_project_snapshot(part, value)?;
    }
    serde_json::to_string(value).map_err(|_| INTERNAL_ERROR)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncReceipt {
    request_id: String,
    hash: String,
    version: i64,
    grant: i64,
}

fn query_sync_summaries(
    tx: &Connection,
    owner: &str,
    project_id: Option<&str>,
) -> rusqlite::Result<Value> {
    const BASE: &str = "SELECT projectId, part, version, grant, updatedAt, digest, bytes,
        coalesce(json_extract(value, '$.versions[#-1].project.title'),
                 json_extract(value, '$.draft.title'),
                 json_extract(value, '$.versions[#-1].title')) AS title
        FROM light_project_sync WHERE ownerId = ?1";

    let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
        Ok(json!({
            "projectId": row.get::<_, String>(0)?,
            "part": row.get::<_, String>(1)?,
            "version": row.get::<_, i64>(2)?,
            "grant": row.get::<_, i64>(3)?,
            "updatedAt": row.get::<_, i64>(4)?,
            "digest": row.get::<_, Option<String>>(5)?,
            "bytes": row.get::<_, i64>(6)?,
            "title": row.get::<_, Option<String>>(7)?,
        }))
    };

    let mut list = Vec::new();
    match project_id {
        Some(pid) => {
            let mut stmt = tx.prepare_cached(&format!("{BASE} AND projectId = ?2"))?;
            let mut rows = stmt.query(params![owner, pid])?;
            while let Some(row) = rows.next()? {
                list.push(map_row(row)?);
            }
        }
        None => {
            let mut stmt = tx.prepare_cached(&format!(
                "{BASE} AND value IS NOT NULL ORDER BY updatedAt DESC"
            ))?;
            let mut rows = stmt.query([owner])?;
            while let Some(row) = rows.next()? {
                list.push(map_row(row)?);
            }
        }
    }
    Ok(Value::Array(list))
}

async fn list_sync(
    caller: LegacyCaller,
    RawQuery(raw_query): RawQuery,
) -> Result<Json<Value>, ApiError> {
    check_sync_access(&caller, raw_query.as_deref(), false)?;
    let project_id = query_param(raw_query.as_deref(), "projectId");
    if let Some(ref pid) = project_id
        && !valid_project_id(pid)
    {
        return Err(ApiError(StatusCode::BAD_REQUEST, "工程编号无效"));
    }
    let result = caller
        .read(move |tx, session| {
            query_sync_summaries(tx, &session.user_id, project_id.as_deref())
                .map_err(ApiError::from)
        })
        .await?;
    Ok(Json(result))
}

async fn list_sync_for_project(
    caller: LegacyCaller,
    Path(id): Path<String>,
    RawQuery(raw_query): RawQuery,
) -> Result<Json<Value>, ApiError> {
    check_sync_access(&caller, raw_query.as_deref(), false)?;
    if !valid_project_id(&id) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "工程编号无效"));
    }
    let result = caller
        .read(move |tx, session| {
            query_sync_summaries(tx, &session.user_id, Some(&id)).map_err(ApiError::from)
        })
        .await?;
    Ok(Json(result))
}

async fn get_sync_part(
    caller: LegacyCaller,
    Path((id, part)): Path<(String, String)>,
    RawQuery(raw_query): RawQuery,
) -> Result<Json<Value>, ApiError> {
    check_sync_access(&caller, raw_query.as_deref(), false)?;
    if !valid_project_id(&id) || !valid_part(&part) {
        return Err(INVALID_SYNC_KEY);
    }
    let expected_version = query_param(raw_query.as_deref(), "version");
    let result = caller
        .read(move |tx, session| {
            let row: Option<(i64, i64, Option<String>, Option<String>)> = tx
                .prepare_cached(
                    "SELECT version, grant, digest, value FROM light_project_sync
                     WHERE ownerId = ?1 AND projectId = ?2 AND part = ?3",
                )?
                .query_row(params![session.user_id, id, part], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .optional()?;

            let Some((version, grant, digest, Some(value_raw))) = row else {
                return Err(SYNC_NOT_FOUND);
            };
            if expected_version.as_deref() != Some(version.to_string().as_str()) {
                return Err(SYNC_CONFLICT);
            }
            let value: Value = serde_json::from_str(&value_raw).map_err(|_| INTERNAL_ERROR)?;
            Ok(json!({
                "version": version,
                "grant": grant,
                "digest": digest,
                "value": value,
            }))
        })
        .await?;
    Ok(Json(result))
}

async fn post_sync_part(
    caller: LegacyCaller,
    Path((id, part)): Path<(String, String)>,
    RawQuery(raw_query): RawQuery,
    SyncBody(bytes): SyncBody,
) -> Result<Json<Value>, ApiError> {
    check_sync_access(&caller, raw_query.as_deref(), false)?;
    if !valid_project_id(&id) || !valid_part(&part) {
        return Err(INVALID_SYNC_KEY);
    }

    let raw: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID_SYNC_REQ)?;
    let Some(obj) = raw.as_object() else {
        return Err(INVALID_SYNC_REQ);
    };
    for key in obj.keys() {
        if !matches!(key.as_str(), "requestId" | "version" | "action" | "value") {
            return Err(INVALID_SYNC_REQ);
        }
    }
    let Some(request_id) = obj
        .get("requestId")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return Err(INVALID_SYNC_REQ);
    };
    if !valid_request_id(&request_id) {
        return Err(INVALID_SYNC_REQ);
    }
    let Some(expected) = obj.get("version").and_then(Value::as_i64) else {
        return Err(INVALID_SYNC_REQ);
    };
    if expected < 0 {
        return Err(INVALID_SYNC_REQ);
    }
    let Some(action) = obj.get("action").and_then(Value::as_str).map(str::to_owned) else {
        return Err(INVALID_SYNC_REQ);
    };
    if !matches!(action.as_str(), "start" | "update" | "pause" | "clear") {
        return Err(INVALID_SYNC_REQ);
    }

    let has_value = obj.contains_key("value");
    let needs_value = matches!(action.as_str(), "start" | "update");
    if has_value != needs_value {
        return Err(INVALID_SYNC_REQ);
    }

    let text = match obj.get("value") {
        Some(val) => Some(validate_and_encode_payload(&id, &part, val)?),
        None => None,
    };

    let hash_input =
        serde_json::to_string(&json!([action, expected, text])).map_err(|_| INTERNAL_ERROR)?;
    let hash = sha256_hex(hash_input.as_bytes());

    let result = caller
        .write(move |tx, session| {
            let owner = &session.user_id;
            let previous: Option<(i64, i64, Option<String>, String, i64)> = tx
                .prepare_cached(
                    "SELECT version, grant, value, receipts, bytes FROM light_project_sync
                     WHERE ownerId = ?1 AND projectId = ?2 AND part = ?3",
                )?
                .query_row(params![owner, id, part], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
                })
                .optional()?;

            let (prev_version, prev_grant, prev_value, prev_receipts_raw, prev_bytes) =
                match previous {
                    Some(row) => row,
                    None => (0, 0, None, "[]".to_owned(), 0),
                };

            let receipts: Vec<SyncReceipt> =
                serde_json::from_str(&prev_receipts_raw).unwrap_or_default();
            if let Some(prior) = receipts.iter().find(|r| r.request_id == request_id) {
                if prior.hash != hash {
                    return Err(SYNC_CONFLICT);
                }
                return Ok(json!({
                    "version": prior.version,
                    "grant": prior.grant,
                }));
            }

            if expected != prev_version {
                return Err(SYNC_CONFLICT);
            }
            let needs_active = matches!(action.as_str(), "update" | "pause");
            if needs_active != (prev_grant != 0) || (action == "clear" && prev_value.is_none()) {
                return Err(SYNC_CONFLICT);
            }

            let version = expected + 1;
            let grant = match action.as_str() {
                "start" => version,
                "update" => prev_grant,
                _ => 0,
            };
            let stored = if action == "pause" { prev_value } else { text };
            let fingerprint = stored.as_deref().map(|s| sha256_hex(s.as_bytes()));

            let mut next_receipts = Vec::with_capacity(8);
            next_receipts.push(SyncReceipt {
                request_id,
                hash,
                version,
                grant,
            });
            if action != "clear" {
                next_receipts.extend(receipts.into_iter().take(7));
            }
            let history = serde_json::to_string(&next_receipts).map_err(|_| INTERNAL_ERROR)?;

            let overhead = if stored.is_none() {
                history.len() + 32
            } else {
                2048
            };
            let target_json = serde_json::to_string(&[owner.as_str(), id.as_str(), part.as_str()])
                .map_err(|_| INTERNAL_ERROR)?;
            let bytes =
                (target_json.len() + stored.as_deref().map_or(0, str::len) + overhead) as i64;
            let delta = bytes - prev_bytes;

            if delta > 0 {
                let (_, account_used) = share_usage_bytes(tx, owner)?;
                let (_, instance_used) = share_usage_bytes(tx, "")?;
                if account_used.saturating_add(delta) > PROJECT_DATA_BYTES_MAX as i64
                    || instance_used.saturating_add(delta) > INSTANCE_BYTES_MAX
                {
                    return Err(QUOTA_EXCEEDED);
                }
            }

            let now = now_ms()?;
            tx.prepare_cached(
                "INSERT INTO light_project_sync(ownerId, projectId, part, version, grant, updatedAt, value, digest, receipts, bytes)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(ownerId, projectId, part) DO UPDATE SET
                    version = excluded.version,
                    grant = excluded.grant,
                    updatedAt = excluded.updatedAt,
                    value = excluded.value,
                    digest = excluded.digest,
                    receipts = excluded.receipts,
                    bytes = excluded.bytes",
            )?
            .execute(params![
                owner,
                id,
                part,
                version,
                grant,
                now,
                stored,
                fingerprint,
                history,
                bytes,
            ])?;

            Ok(json!({
                "version": version,
                "grant": grant,
            }))
        })
        .await?;

    Ok(Json(result))
}

async fn delete_sync_part(
    caller: LegacyCaller,
    Path((id, part)): Path<(String, String)>,
    RawQuery(raw_query): RawQuery,
) -> Result<StatusCode, ApiError> {
    check_sync_access(&caller, raw_query.as_deref(), true)?;
    if !valid_project_id(&id) || !valid_part(&part) {
        return Err(INVALID_SYNC_KEY);
    }
    let expected_version = match query_param(raw_query.as_deref(), "version") {
        Some(v) => Some(v.parse::<i64>().map_err(|_| SYNC_CONFLICT)?),
        None => None,
    };

    caller
        .write(move |tx, session| {
            let owner = &session.user_id;
            let row: Option<(i64, Option<String>)> = tx
                .prepare_cached(
                    "SELECT version, value FROM light_project_sync
                     WHERE ownerId = ?1 AND projectId = ?2 AND part = ?3",
                )?
                .query_row(params![owner, id, part], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .optional()?;

            let Some((cur_version, Some(_))) = row else {
                return Err(SYNC_NOT_FOUND);
            };
            if let Some(expected) = expected_version
                && expected != cur_version
            {
                return Err(SYNC_CONFLICT);
            }

            let next_version = cur_version + 1;
            let history = "[]";
            let target_json = serde_json::to_string(&[owner.as_str(), id.as_str(), part.as_str()])
                .map_err(|_| INTERNAL_ERROR)?;
            let bytes = (target_json.len() + history.len() + 32) as i64;
            let now = now_ms()?;

            tx.prepare_cached(
                "UPDATE light_project_sync
                 SET version = ?1, grant = 0, updatedAt = ?2, value = NULL, digest = NULL,
                     receipts = ?3, bytes = ?4
                 WHERE ownerId = ?5 AND projectId = ?6 AND part = ?7",
            )?
            .execute(params![next_version, now, history, bytes, owner, id, part,])?;
            Ok(())
        })
        .await?;

    Ok(StatusCode::NO_CONTENT)
}

// --- Legacy /api/light-apps/functions/* compatibility routes (from function-routes.ts) ---

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LegacyFunctionRunRequest {
    project_id: String,
    name: String,
    source: String,
    input: Value,
    request_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyFunctionReceipt {
    request_id: String,
    digest: String,
    result: Value,
}

fn legacy_inventory(
    tx: &Connection,
    owner: &str,
    project_id: &str,
) -> Result<(String, Value), ApiError> {
    let now = now_ms()?;
    let pending: Option<i64> = tx
        .prepare_cached(
            "SELECT expiresAt FROM light_project_function_job WHERE ownerId = ?1 AND projectId = ?2",
        )?
        .query_row(params![owner, project_id], |row| row.get(0))
        .optional()?;
    if let Some(expires_at) = pending {
        if expires_at > now {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "旧版函数仍在执行，请稍后核对回执",
            ));
        }
        tx.prepare_cached(
            "DELETE FROM light_project_function_job WHERE ownerId = ?1 AND projectId = ?2",
        )?
        .execute(params![owner, project_id])?;
    }

    let mut stmt = tx.prepare_cached(
        "SELECT name, revision, state, receipts FROM light_project_functions
         WHERE ownerId = ?1 AND projectId = ?2 ORDER BY name",
    )?;
    let mut raw_rows = Vec::new();
    let mut functions = Vec::new();
    let mut rows = stmt.query(params![owner, project_id])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(0)?;
        let revision: String = row.get(1)?;
        let state_raw: String = row.get(2)?;
        let receipts_raw: String = row.get(3)?;
        raw_rows.push(json!({
            "name": name,
            "revision": revision,
            "state": state_raw,
            "receipts": receipts_raw,
        }));
        let state: Value = serde_json::from_str(&state_raw).unwrap_or(Value::Null);
        let receipts: Value = serde_json::from_str(&receipts_raw).unwrap_or_else(|_| json!([]));
        functions.push(json!({
            "name": name,
            "state": state,
            "receipts": receipts,
        }));
    }
    let version = sha256_hex(
        serde_json::to_string(&raw_rows)
            .map_err(|_| INTERNAL_ERROR)?
            .as_bytes(),
    );
    Ok((version, Value::Array(functions)))
}

async fn run_legacy_function(
    caller: LegacyCaller,
    RawQuery(raw_query): RawQuery,
    FunctionBody(bytes): FunctionBody,
) -> Result<Json<Value>, ApiError> {
    check_sync_access(&caller, raw_query.as_deref(), true)?;
    let raw: Value = serde_json::from_slice(&bytes).map_err(|_| FN_INVALID)?;
    let Some(obj) = raw.as_object() else {
        return Err(FN_INVALID);
    };
    if !obj.contains_key("input") {
        return Err(FN_INVALID);
    }
    let req: LegacyFunctionRunRequest = serde_json::from_value(raw).map_err(|_| FN_INVALID)?;
    if !valid_project_id(&req.project_id)
        || req.name.is_empty()
        || req.name.encode_utf16().count() > 128
        || req
            .name
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
        || !valid_uuid(&req.request_id)
    {
        return Err(FN_INVALID);
    }
    let request_id = req.request_id.to_ascii_lowercase();
    if req.source.len() > PROJECT_FILE_BYTES_MAX {
        return Err(ApiError(
            StatusCode::PAYLOAD_TOO_LARGE,
            "函数源码超过 128 KiB",
        ));
    }
    if req.source.trim().is_empty() || req.source.contains('\0') {
        return Err(ApiError(StatusCode::BAD_REQUEST, "函数源码无效"));
    }

    let input_envelope = json!({ "input": req.input });
    fn check_input_depth(v: &Value, depth: usize) -> Result<(), ApiError> {
        if depth > MAX_DEPTH {
            return Err(ApiError(StatusCode::BAD_REQUEST, "应用数据层级过深"));
        }
        match v {
            Value::Object(map) => {
                for (k, val) in map {
                    if matches!(k.as_str(), "__proto__" | "constructor" | "prototype") {
                        return Err(ApiError(StatusCode::BAD_REQUEST, "不支持这个字段名"));
                    }
                    check_input_depth(val, depth + 1)?;
                }
            }
            Value::Array(arr) => {
                for item in arr {
                    check_input_depth(item, depth + 1)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    check_input_depth(&input_envelope, 0)?;
    let input_text = serde_json::to_string(&input_envelope).map_err(|_| INTERNAL_ERROR)?;
    if input_text.len() > WIDGET_STATE_MAX {
        return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "应用数据过大"));
    }
    let digest = sha256_hex(
        serde_json::to_string(&json!([req.source, input_text]))
            .map_err(|_| INTERNAL_ERROR)?
            .as_bytes(),
    );

    let project_id = req.project_id;
    let name = req.name;
    let result = caller
        .write(move |tx, session| {
            let receipts_raw: Option<String> = tx
                .prepare_cached(
                    "SELECT receipts FROM light_project_functions
                     WHERE ownerId = ?1 AND projectId = ?2 AND name = ?3",
                )?
                .query_row(params![session.user_id, project_id, name], |row| row.get(0))
                .optional()?;
            let receipts: Vec<LegacyFunctionReceipt> = receipts_raw
                .as_deref()
                .and_then(|raw| serde_json::from_str(raw).ok())
                .unwrap_or_default();
            let Some(prior) = receipts.into_iter().find(|r| r.request_id == request_id) else {
                return Err(ApiError(
                    StatusCode::GONE,
                    "服务器函数已停用，请升级客户端并在管理应用中核对旧数据",
                ));
            };
            if prior.digest != digest {
                return Err(FN_CONFLICT);
            }
            Ok(json!({ "result": prior.result }))
        })
        .await?;

    Ok(Json(result))
}

async fn get_legacy_functions(
    caller: LegacyCaller,
    Path(project_id): Path<String>,
    RawQuery(raw_query): RawQuery,
) -> Result<Json<Value>, ApiError> {
    check_sync_access(&caller, raw_query.as_deref(), false)?;
    if !valid_project_id(&project_id) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "工程编号无效"));
    }
    let result = caller
        .write(move |tx, session| {
            let (version, functions) = legacy_inventory(tx, &session.user_id, &project_id)?;
            Ok(json!({ "version": version, "functions": functions }))
        })
        .await?;
    Ok(Json(result))
}

async fn delete_legacy_functions(
    caller: LegacyCaller,
    Path(project_id): Path<String>,
    RawQuery(raw_query): RawQuery,
) -> Result<StatusCode, ApiError> {
    check_sync_access(&caller, raw_query.as_deref(), true)?;
    if !valid_project_id(&project_id) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "工程编号无效"));
    }
    let expected = query_param(raw_query.as_deref(), "version");
    let has_instance = query_param(raw_query.as_deref(), "instance").is_some();

    caller
        .write(move |tx, session| {
            let (version, functions) = legacy_inventory(tx, &session.user_id, &project_id)?;
            let has_rows = functions.as_array().is_some_and(|arr| !arr.is_empty());
            if (expected.is_some() || has_instance)
                && has_rows
                && expected.as_deref() != Some(version.as_str())
            {
                return Err(FN_CONFLICT);
            }
            tx.prepare_cached(
                "DELETE FROM light_project_functions WHERE ownerId = ?1 AND projectId = ?2",
            )?
            .execute(params![session.user_id, project_id])?;
            Ok(())
        })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
