//! New API gateway adapter, 2-phase `new_api_operations` & `new_api_channel_operations` sagas,
//! shadow account management, 7 `/api/admin/new-api*` routes, and 60s background catalog poller.
//! Exact parity with `packages/new-api/{index,client,channels,pricing,panel,secrets}.ts`
//! and `packages/model-gateway/discovery.ts`.
use std::{
    collections::{HashMap, HashSet},
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, RawQuery, State},
    http::{HeaderValue, StatusCode, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Url, redirect::Policy as RedirectPolicy};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    sync::{Mutex as AsyncMutex, watch},
    task::{JoinHandle, spawn_blocking},
};
use uuid::Uuid;

use crate::{
    AuthSession, Snapshot, UNAUTHORIZED, User,
    models::{
        metering::{
            BillingSubject, Catalog, LiveCatalogProvider, MemberFunding, ModelCost, ModelEnvConfig,
            ModelError, is_chat_model_id, load_catalog, minimum_quota, notify_change, now_ms,
            sha256_hex,
        },
        vault::{
            KEY_LEN, NewApiSecrets, open_new_api_secrets, parse_hex_key, seal_new_api_secrets,
        },
    },
};

pub const DEFAULT_SYNC_INTERVAL_SECONDS: u64 = 60;
const MAX_PRICING_BYTES: usize = 8 * 1024 * 1024;
const PANEL_BODY_LIMIT: usize = 64 * 1024;

// ============================================================================
// URL / SSRF Validation (parity with `packages/files/network.ts` & `new-api/channels.ts`)
// ============================================================================

pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, d] = ip.octets();
    // 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8
    if a == 0 || a == 10 || (a == 100 && (64..=127).contains(&b)) || a == 127 {
        return false;
    }
    // 169.254.0.0/16, 168.63.129.16 (Azure)
    if (a == 169 && b == 254) || (a == 168 && b == 63 && c == 129 && d == 16) {
        return false;
    }
    // 172.16.0.0/12
    if a == 172 && (16..=31).contains(&b) {
        return false;
    }
    // 192.0.0.0/24, 192.0.2.0/24, 192.31.196.0/24, 192.52.193.0/24, 192.88.99.0/24, 192.168.0.0/16, 192.175.48.0/24
    if a == 192
        && (matches!(
            (b, c),
            (0, 0) | (0, 2) | (31, 196) | (52, 193) | (88, 99) | (175, 48)
        ) || b == 168)
    {
        return false;
    }
    // 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4
    if (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224
    {
        return false;
    }
    true
}

fn is_public_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_ipv4(v4);
    }
    let segs = ip.segments();
    // Global unicast 2000::/3
    if (segs[0] & 0xe000) != 0x2000 {
        return false;
    }
    // Exclude 2001::/23, 2001:db8::/32, 2002::/16, 3ffe::/16, 3fff::/20
    if segs[0] == 0x2001 && ((segs[1] & 0xfe00) == 0 || segs[1] == 0x0db8) {
        return false;
    }
    if matches!(segs[0], 0x2002 | 0x3ffe) || (segs[0] == 0x3fff && (segs[1] & 0xf000) == 0) {
        return false;
    }
    true
}

pub fn contains_secret_pattern(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    if lower.contains("bearer ") {
        return true;
    }
    // Detect sk-<12+ chars> token pattern
    for part in lower.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-') {
        if let Some(rest) = part.strip_prefix("sk-")
            && rest.len() >= 12
        {
            return true;
        }
    }
    for kw in ["api_key", "apikey", "api-key", "token", "password"] {
        if let Some(idx) = lower.find(kw) {
            let after = lower[idx + kw.len()..].trim_start();
            if after.starts_with(':') || after.starts_with('=') {
                return true;
            }
        }
    }
    false
}

pub fn validate_public_url(input: &str) -> Result<Url, ModelError> {
    let blocked = || ModelError::forbidden("仅支持公开网站的标准地址。");
    if input.len() > 4096 {
        return Err(blocked());
    }
    let url = Url::parse(input).map_err(|_| blocked())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(blocked());
    }
    let host = url
        .host_str()
        .ok_or_else(blocked)?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    if let Ok(ip) = host.parse::<IpAddr>() {
        if !is_public_ip(ip) {
            return Err(blocked());
        }
    } else {
        let lower = host.to_ascii_lowercase();
        if !lower.contains('.')
            || [
                ".localhost",
                ".internal",
                ".local",
                ".lan",
                ".home",
                ".onion",
                ".test",
                ".invalid",
                ".arpa",
            ]
            .iter()
            .any(|suffix| lower.ends_with(suffix))
        {
            return Err(blocked());
        }
    }
    Ok(url)
}

fn is_safe_channel_address(value: &str, allow_local: bool) -> bool {
    if contains_secret_pattern(value)
        || value.contains("/./")
        || value.contains("/../")
        || value.ends_with("/.")
        || value.ends_with("/..")
    {
        return false;
    }
    let Ok(url) = Url::parse(value) else {
        return false;
    };
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    if allow_local
        && matches!(url.scheme(), "http" | "https")
        && matches!(
            url.host_str(),
            Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
        )
    {
        return true;
    }
    if url.scheme() != "https" {
        return false;
    }
    if let Some(port) = url.port()
        && port != 443
    {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.ends_with('.') || host.ends_with(".svc") || host.ends_with(".corp") {
        return false;
    }
    validate_public_url(&value.replace(":443", "")).is_ok()
}

fn is_valid_request_id_header(id: &str) -> bool {
    id.len() == 39
        && id.as_bytes()[..23].iter().all(u8::is_ascii_digit)
        && id.as_bytes()[23..].iter().all(u8::is_ascii_alphanumeric)
}

// ============================================================================
// Discovery & Catalog Sync (`packages/model-gateway/discovery.ts`)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayModel {
    pub id: String,
    pub api: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<ModelCost>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewApiChannel {
    pub id: i64,
    pub name: String,
    pub provider: String,
    pub base_url: String,
    pub models: Vec<String>,
    pub enabled: bool,
    pub editable: bool,
    pub revision: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewApiStatus {
    pub console_url: Option<String>,
    pub channels: Vec<NewApiChannel>,
    pub can_manage: bool,
    pub can_price: bool,
    pub auto_sync: bool,
    pub interval_seconds: u64,
    pub last_sync_at: Option<i64>,
    pub error: Option<String>,
    pub models: Vec<String>,
    pub default_model: Option<String>,
}

#[derive(Deserialize)]
struct RawPricingResponse {
    success: bool,
    group_ratio: Option<HashMap<String, Value>>,
    data: Vec<RawPricingRow>,
}

#[derive(Deserialize)]
struct RawPricingRow {
    model_name: String,
    enable_groups: Vec<String>,
    supported_endpoint_types: Option<Vec<String>>,
    quota_type: Option<Value>,
    model_ratio: Option<Value>,
    completion_ratio: Option<Value>,
    cache_ratio: Option<Value>,
    create_cache_ratio: Option<Value>,
    model_price: Option<Value>,
}

fn nonneg_f64(val: Option<&Value>) -> Option<f64> {
    val.and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0)
}

fn compute_rates(row: &RawPricingRow, group: Option<f64>, unit: Option<i64>) -> Option<ModelCost> {
    let group = group?;
    let unit = unit.filter(|&u| u > 0)?;
    let quota_type = nonneg_f64(row.quota_type.as_ref())?;
    if quota_type == 1.0 {
        let model_price = nonneg_f64(row.model_price.as_ref())?;
        return Some(ModelCost {
            input: 0.0,
            output: 0.0,
            cache_read: None,
            cache_write: None,
            request_usd: Some(model_price * group),
            quota_per_unit: Some(unit),
        });
    }
    if quota_type != 0.0 {
        return None;
    }
    let model_ratio = nonneg_f64(row.model_ratio.as_ref())?;
    let completion_ratio = nonneg_f64(row.completion_ratio.as_ref())?;
    let input = model_ratio * group * 1_000_000.0 / (unit as f64);
    let cache_ratio = nonneg_f64(row.cache_ratio.as_ref()).unwrap_or(1.0);
    let create_cache_ratio = nonneg_f64(row.create_cache_ratio.as_ref()).unwrap_or(1.0);
    Some(ModelCost {
        input,
        output: input * completion_ratio,
        cache_read: Some(input * cache_ratio),
        cache_write: Some(input * create_cache_ratio),
        request_usd: None,
        quota_per_unit: Some(unit),
    })
}

pub fn discover_models(
    pricing_raw: &Value,
    channels: Option<&[NewApiChannel]>,
    unit: Option<i64>,
) -> Result<Vec<GatewayModel>, ModelError> {
    let parsed: RawPricingResponse =
        serde_json::from_value(pricing_raw.clone()).map_err(|_| ModelError::unavailable())?;
    if !parsed.success || parsed.data.len() > 10_000 {
        return Err(ModelError::unavailable());
    }
    let group_default = parsed
        .group_ratio
        .as_ref()
        .and_then(|g| nonneg_f64(g.get("default")));
    let active: Option<HashSet<&str>> = channels.map(|chs| {
        chs.iter()
            .filter(|c| c.enabled)
            .flat_map(|c| c.models.iter().map(String::as_str))
            .collect()
    });

    let mut models: HashMap<String, String> = HashMap::new();
    let mut priced: HashMap<String, Option<ModelCost>> = HashMap::new();

    for row in &parsed.data {
        priced.insert(
            row.model_name.clone(),
            compute_rates(row, group_default, unit),
        );
        let id = &row.model_name;
        if !is_chat_model_id(id) {
            continue;
        }
        if let Some(ref act) = active
            && !act.contains(id.as_str())
        {
            continue;
        }
        if !row
            .enable_groups
            .iter()
            .any(|g| g == "default" || g == "all")
        {
            continue;
        }
        let formats = row.supported_endpoint_types.as_deref().unwrap_or(&[]);
        if formats.iter().any(|f| f == "openai") {
            models.insert(id.clone(), "openai-completions".into());
        } else if formats.iter().any(|f| f == "anthropic") {
            models.insert(id.clone(), "anthropic-messages".into());
        } else if formats.iter().any(|f| f == "openai-response") {
            models.insert(id.clone(), "openai-responses".into());
        }
    }

    // Reconcile freshly saved, single-group editable channels immediately even while /pricing is cached.
    if let Some(chs) = channels {
        for ch in chs {
            if !ch.enabled || !ch.editable || ch.provider == "other" {
                continue;
            }
            for id in &ch.models {
                if !is_chat_model_id(id) || priced.contains_key(id) {
                    continue;
                }
                let api = if ch.provider == "anthropic" {
                    "anthropic-messages"
                } else {
                    "openai-completions"
                };
                models.insert(id.clone(), api.into());
            }
        }
    }

    let mut keys: Vec<String> = models.keys().cloned().collect();
    keys.sort();
    Ok(keys
        .into_iter()
        .map(|id| {
            let api = models.remove(&id).unwrap();
            let cost = priced.get(&id).cloned().flatten();
            GatewayModel { id, api, cost }
        })
        .collect())
}

pub fn build_gateway_catalog(
    models: &[GatewayModel],
    preferred: Option<&str>,
    env: &ModelEnvConfig,
) -> Result<Catalog, ModelError> {
    let configured: Vec<Value> = if let Some(raw) = env
        .model_catalog
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        serde_json::from_str(raw).map_err(|_| ModelError::unavailable())?
    } else {
        Vec::new()
    };
    let mut overrides: HashMap<String, Value> = HashMap::new();
    for item in configured {
        if let Some(id) = item.get("id").and_then(Value::as_str) {
            overrides.insert(id.to_owned(), item);
        }
    }

    let mut entries = Vec::with_capacity(models.len());
    for m in models {
        let mut obj = serde_json::to_value(m).map_err(|_| ModelError::unavailable())?;
        if let (Some(map), Some(Value::Object(ov))) = (obj.as_object_mut(), overrides.get(&m.id)) {
            for (k, v) in ov {
                map.insert(k.clone(), v.clone());
            }
        }
        entries.push(obj);
    }

    let default_id = [
        preferred,
        env.model_id.as_deref().filter(|s| !s.is_empty()),
        models.first().map(|m| m.id.as_str()),
    ]
    .into_iter()
    .flatten()
    .find(|id| models.iter().any(|m| m.id == *id))
    .map(str::to_owned);

    let mut merged_env = env.clone();
    merged_env.model_gateway = Some("new-api".into());
    merged_env.model_catalog =
        Some(serde_json::to_string(&entries).map_err(|_| ModelError::unavailable())?);
    merged_env.model_id = default_id;

    let catalog = load_catalog(&merged_env)?;
    if catalog.models.len() != entries.len() {
        return Err(ModelError::unavailable());
    }
    Ok(catalog)
}

// ============================================================================
// HTTP Client for New API (`packages/new-api/client.ts`)
// ============================================================================

#[derive(Debug)]
enum NewApiRpcError {
    Rejected(StatusCode),
    Unavailable,
}

impl From<NewApiRpcError> for ModelError {
    fn from(err: NewApiRpcError) -> Self {
        match err {
            NewApiRpcError::Rejected(StatusCode::TOO_MANY_REQUESTS) => ModelError::new(
                "rate_limited",
                "模型网关繁忙，请稍后重试。",
                StatusCode::TOO_MANY_REQUESTS,
            ),
            NewApiRpcError::Rejected(_) => ModelError::new(
                "gateway_rejected",
                "模型网关拒绝了操作，请联系管理员。",
                StatusCode::SERVICE_UNAVAILABLE,
            ),
            NewApiRpcError::Unavailable => ModelError::unavailable(),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
struct ApiUser {
    id: i64,
    username: String,
    role: i64,
    status: i64,
    quota: i64,
}

#[derive(Clone, Debug, Deserialize)]
struct ApiSession {
    access_token: String,
    user: ApiUser,
}

#[derive(Clone, Debug, Deserialize)]
struct ApiToken {
    id: i64,
    user_id: i64,
    name: String,
    status: i64,
    model_limits: String,
    model_limits_enabled: bool,
    unlimited_quota: bool,
    expired_time: i64,
}

#[derive(Clone)]
struct NewApiHttpClient {
    origin: String,
    admin_token: String,
    http: Client,
}

impl NewApiHttpClient {
    fn new(origin: String, admin_token: String) -> Result<Self, ModelError> {
        let http = Client::builder()
            .redirect(RedirectPolicy::none())
            .timeout(Duration::from_secs(8))
            .build()
            .map_err(|_| ModelError::unavailable())?;
        Ok(Self {
            origin,
            admin_token,
            http,
        })
    }

    async fn request(
        &self,
        path: &str,
        auth: &str,
        method: reqwest::Method,
        body: Option<Value>,
        mut on_receipt: Option<&mut (dyn FnMut(&str) + Send)>,
    ) -> Result<Value, NewApiRpcError> {
        let url = format!("{}/api{}", self.origin, path);
        let mut req = self
            .http
            .request(method, &url)
            .header("Content-Type", "application/json");
        if !auth.is_empty() {
            req = req.header("Authorization", format!("Bearer {auth}"));
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.map_err(|_| NewApiRpcError::Unavailable)?;
        if let Some(req_id) = resp
            .headers()
            .get("x-oneapi-request-id")
            .and_then(|v| v.to_str().ok())
            && is_valid_request_id_header(req_id)
            && let Some(ref mut cb) = on_receipt
        {
            cb(req_id);
        }
        let status = resp.status();
        if matches!(
            status,
            StatusCode::BAD_REQUEST
                | StatusCode::UNAUTHORIZED
                | StatusCode::FORBIDDEN
                | StatusCode::TOO_MANY_REQUESTS
        ) {
            return Err(NewApiRpcError::Rejected(status));
        }
        if !status.is_success() {
            return Err(NewApiRpcError::Unavailable);
        }
        let val: Value = resp.json().await.map_err(|_| NewApiRpcError::Unavailable)?;
        let success = val
            .get("success")
            .and_then(Value::as_bool)
            .ok_or(NewApiRpcError::Unavailable)?;
        if !success {
            return Err(NewApiRpcError::Rejected(status));
        }
        Ok(val.get("data").cloned().unwrap_or(Value::Null))
    }

    async fn quota_per_unit(&self) -> Result<i64, NewApiRpcError> {
        let data = self
            .request("/status", "", reqwest::Method::GET, None, None)
            .await?;
        let unit = data
            .get("quota_per_unit")
            .and_then(Value::as_i64)
            .filter(|&n| n > 0)
            .ok_or(NewApiRpcError::Unavailable)?;
        Ok(unit)
    }

    async fn account(&self, id: i64, username: &str) -> Result<ApiUser, NewApiRpcError> {
        let data = self
            .request(
                &format!("/user/{id}"),
                &self.admin_token,
                reqwest::Method::GET,
                None,
                None,
            )
            .await?;
        let user: ApiUser =
            serde_json::from_value(data).map_err(|_| NewApiRpcError::Unavailable)?;
        if user.id != id || user.username != username || user.role != 1 || user.status != 1 {
            return Err(NewApiRpcError::Unavailable);
        }
        Ok(user)
    }

    async fn login(
        &self,
        username: &str,
        password: &str,
        user_id: Option<i64>,
    ) -> Result<ApiSession, NewApiRpcError> {
        if user_id.is_none() {
            let encoded: String = form_urlencoded::byte_serialize(username.as_bytes()).collect();
            let search = self
                .request(
                    &format!("/user/search?keyword={encoded}"),
                    &self.admin_token,
                    reqwest::Method::GET,
                    None,
                    None,
                )
                .await?;
            let total = search
                .get("total")
                .and_then(Value::as_i64)
                .filter(|&n| n >= 0)
                .ok_or(NewApiRpcError::Unavailable)?;
            if total == 0 {
                self.request(
                    "/user/",
                    &self.admin_token,
                    reqwest::Method::POST,
                    Some(json!({ "username": username, "password": password, "role": 1 })),
                    None,
                )
                .await?;
            }
        }
        let login = self
            .request(
                "/user/login",
                "",
                reqwest::Method::POST,
                Some(json!({ "username": username, "password": password })),
                None,
            )
            .await?;
        let session: ApiSession =
            serde_json::from_value(login).map_err(|_| NewApiRpcError::Unavailable)?;
        if session.access_token.is_empty()
            || session.user.username != username
            || session.user.role != 1
            || session.user.status != 1
            || user_id.is_some_and(|uid| session.user.id != uid)
        {
            return Err(NewApiRpcError::Unavailable);
        }
        Ok(session)
    }

    async fn token(&self, auth: &str, user_id: i64) -> Result<Option<ApiToken>, NewApiRpcError> {
        let data = self
            .request("/token/", auth, reqwest::Method::GET, None, None)
            .await?;
        let total = data
            .get("total")
            .and_then(Value::as_i64)
            .filter(|&n| n == 0 || n == 1)
            .ok_or(NewApiRpcError::Unavailable)?;
        let items: Vec<ApiToken> = serde_json::from_value(
            data.get("items")
                .cloned()
                .ok_or(NewApiRpcError::Unavailable)?,
        )
        .map_err(|_| NewApiRpcError::Unavailable)?;
        if items.len() as i64 != total {
            return Err(NewApiRpcError::Unavailable);
        }
        if let Some(tok) = items.into_iter().next() {
            if tok.user_id != user_id || tok.name != "value-brand" || tok.id <= 0 {
                return Err(NewApiRpcError::Unavailable);
            }
            return Ok(Some(tok));
        }
        Ok(None)
    }

    async fn save_token(
        &self,
        auth: &str,
        models: &str,
        id: Option<i64>,
    ) -> Result<(), NewApiRpcError> {
        let method = if id.is_some() {
            reqwest::Method::PUT
        } else {
            reqwest::Method::POST
        };
        let mut body = json!({
            "name": "value-brand",
            "expired_time": -1,
            "unlimited_quota": true,
            "allow_user_quota_query": false,
            "model_limits_enabled": true,
            "model_limits": models,
        });
        if let Some(tid) = id {
            body["id"] = json!(tid);
        }
        self.request("/token/", auth, method, Some(body), None)
            .await?;
        Ok(())
    }

    async fn revoke(&self, auth: &str, id: i64) -> Result<(), NewApiRpcError> {
        self.request(
            &format!("/token/{id}"),
            auth,
            reqwest::Method::DELETE,
            None,
            None,
        )
        .await?;
        Ok(())
    }

    async fn api_key(&self, auth: &str, id: i64) -> Result<String, NewApiRpcError> {
        let data = self
            .request(
                &format!("/token/{id}/key"),
                auth,
                reqwest::Method::POST,
                None,
                None,
            )
            .await?;
        let key = data
            .get("key")
            .and_then(Value::as_str)
            .filter(|k| k.len() == 48 && k.bytes().all(|b| b.is_ascii_alphanumeric()))
            .ok_or(NewApiRpcError::Unavailable)?;
        Ok(format!("sk-{key}"))
    }

    async fn adjust(
        &self,
        id: i64,
        delta: i64,
        mut on_receipt: impl FnMut(&str) + Send,
    ) -> Result<(), NewApiRpcError> {
        let mode = if delta > 0 { "add" } else { "subtract" };
        self.request(
            "/user/manage",
            &self.admin_token,
            reqwest::Method::POST,
            Some(json!({
                "id": id,
                "action": "add_quota",
                "mode": mode,
                "value": delta.abs(),
            })),
            Some(&mut on_receipt),
        )
        .await?;
        Ok(())
    }

    async fn confirm_adjustment(
        &self,
        auth: &str,
        user_id: i64,
        request_id: &str,
        delta: i64,
    ) -> Result<(), NewApiRpcError> {
        let encoded: String = form_urlencoded::byte_serialize(request_id.as_bytes()).collect();
        let data = self
            .request(
                &format!("/log/self?type=1&request_id={encoded}"),
                auth,
                reqwest::Method::GET,
                None,
                None,
            )
            .await?;
        let total = data.get("total").and_then(Value::as_i64);
        let items = data.get("items").and_then(Value::as_array);
        if total != Some(1) || items.map(Vec::len) != Some(1) {
            return Err(NewApiRpcError::Unavailable);
        }
        let item = &items.unwrap()[0];
        if item.get("request_id").and_then(Value::as_str) != Some(request_id)
            || item.get("type").and_then(Value::as_i64) != Some(1)
            || item.get("user_id").and_then(Value::as_i64) != Some(user_id)
        {
            return Err(NewApiRpcError::Unavailable);
        }
        let other_raw = item
            .get("other")
            .and_then(Value::as_str)
            .ok_or(NewApiRpcError::Unavailable)?;
        let other: Value =
            serde_json::from_str(other_raw).map_err(|_| NewApiRpcError::Unavailable)?;
        let expected_action = if delta > 0 {
            "user.quota_add"
        } else {
            "user.quota_subtract"
        };
        if other.pointer("/op/action").and_then(Value::as_str) != Some(expected_action)
            || other
                .pointer("/op/params/target_user_id")
                .and_then(Value::as_i64)
                != Some(user_id)
            || other.pointer("/op/params/quota").and_then(Value::as_i64) != Some(delta.abs())
        {
            return Err(NewApiRpcError::Unavailable);
        }
        Ok(())
    }
}

// ============================================================================
// New API Shadow Account & 2-Phase Operation Saga (`packages/new-api/index.ts`)
// ============================================================================

#[derive(Clone, Debug)]
pub struct GatewayCredentials {
    pub api_key: String,
    pub base_url: String,
}

#[derive(Clone)]
pub struct NewApiGateway {
    origin: String,
    keys: Vec<[u8; KEY_LEN]>,
    floor: i64,
    api: NewApiHttpClient,
    active_subjects: Arc<AsyncMutex<HashMap<String, (String, String)>>>,
}

struct ShadowAccountRow {
    username: String,
    user_id: Option<i64>,
    token_id: Option<i64>,
    secrets: Vec<u8>,
    models: String,
    current_operation: Option<String>,
    phase: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct MemberCredit {
    day: i64,
    target: i64,
    coverage: i64,
    increase: i64,
}

fn unknown_receipt_err() -> ModelError {
    ModelError::conflict("模型网关操作结果待核对，请联系管理员。")
}

impl NewApiGateway {
    pub fn from_env_config(env: &ModelEnvConfig) -> Option<Self> {
        let origin = env.new_api_origin()?;
        let admin = env
            .new_api_admin_token
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())?
            .to_owned();
        let primary_raw = env.new_api_encryption_key.as_deref()?.trim();
        let mut keys = vec![parse_hex_key(primary_raw).ok()?];
        if let Some(prev_raw) = env
            .new_api_previous_encryption_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            keys.push(parse_hex_key(prev_raw).ok()?);
        }
        let floor = minimum_quota(env).ok()?;
        let api = NewApiHttpClient::new(origin.clone(), admin).ok()?;
        Some(Self {
            origin,
            keys,
            floor,
            api,
            active_subjects: Arc::new(AsyncMutex::new(HashMap::new())),
        })
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub async fn quota_per_unit(&self) -> Option<i64> {
        self.api.quota_per_unit().await.ok()
    }

    fn load_account(db: &Connection, key: &str) -> Result<Option<ShadowAccountRow>, ModelError> {
        Ok(db
            .query_row(
                "SELECT a.username, a.user_id, a.token_id, a.secrets, a.models,
                        a.current_operation, o.phase
                 FROM new_api_accounts a
                 LEFT JOIN new_api_operations o ON a.current_operation=o.operation_id
                 WHERE a.subject=?1",
                [key],
                |row| {
                    Ok(ShadowAccountRow {
                        username: row.get(0)?,
                        user_id: row.get(1)?,
                        token_id: row.get(2)?,
                        secrets: row.get(3)?,
                        models: row.get(4)?,
                        current_operation: row.get(5)?,
                        phase: row.get(6)?,
                    })
                },
            )
            .optional()?)
    }

    pub fn has_adjustment(
        db: &Connection,
        subject: &BillingSubject,
        operation_id: &str,
    ) -> Result<bool, ModelError> {
        let key = subject.new_api_key();
        Ok(db
            .prepare_cached(
                "SELECT 1 FROM new_api_operations
                 WHERE subject=?1 AND operation_id=?2
                   AND phase IN ('adjusting','done') AND quota_before IS NOT NULL",
            )?
            .exists([&key, operation_id])?)
    }

    #[allow(private_interfaces)]
    pub async fn balance(&self, state: &Snapshot, subject: &BillingSubject) -> Option<i64> {
        let key = subject.new_api_key();
        let row = {
            let db = state.read_connection().ok()?;
            Self::load_account(&db, &key).ok()?
        }?;
        let user_id = row.user_id?;
        self.api
            .account(user_id, &row.username)
            .await
            .ok()
            .map(|u| u.quota)
    }

    async fn set_token(
        &self,
        state: &Snapshot,
        op_id: &str,
        auth: &str,
        user_id: i64,
        models: &str,
        recovering: bool,
    ) -> Result<Option<i64>, ModelError> {
        let mut token = self
            .api
            .token(auth, user_id)
            .await
            .map_err(ModelError::from)?;
        if recovering {
            if token.is_none() {
                return Err(unknown_receipt_err());
            }
            let db = state.write_connection()?;
            db.execute(
                "UPDATE new_api_operations SET phase='pending' WHERE operation_id=?1",
                [op_id],
            )?;
        }
        if models.is_empty() {
            if let Some(tok) = token {
                self.api
                    .revoke(auth, tok.id)
                    .await
                    .map_err(ModelError::from)?;
                if self
                    .api
                    .token(auth, user_id)
                    .await
                    .map_err(ModelError::from)?
                    .is_some()
                {
                    return Err(ModelError::unavailable());
                }
            }
            return Ok(None);
        }
        let needs_update = match &token {
            None => true,
            Some(tok) => tok.model_limits != models || !tok.model_limits_enabled,
        };
        if needs_update {
            if token.is_none() {
                let db = state.write_connection()?;
                let changed = db.execute(
                    "UPDATE new_api_operations SET phase='issuing'
                     WHERE operation_id=?1 AND phase='pending'",
                    [op_id],
                )?;
                if changed == 0 {
                    return Err(unknown_receipt_err());
                }
            }
            match self
                .api
                .save_token(auth, models, token.as_ref().map(|t| t.id))
                .await
            {
                Ok(()) => {}
                Err(NewApiRpcError::Rejected(status)) => {
                    let db = state.write_connection()?;
                    db.execute(
                        "UPDATE new_api_operations SET phase='pending' WHERE operation_id=?1",
                        [op_id],
                    )?;
                    return Err(ModelError::from(NewApiRpcError::Rejected(status)));
                }
                Err(err) => return Err(ModelError::from(err)),
            }
            token = self
                .api
                .token(auth, user_id)
                .await
                .map_err(ModelError::from)?;
            if token.is_some() {
                let db = state.write_connection()?;
                db.execute(
                    "UPDATE new_api_operations SET phase='pending' WHERE operation_id=?1",
                    [op_id],
                )?;
            }
        }
        let Some(tok) = token else {
            return Err(ModelError::unavailable());
        };
        if tok.status != 1
            || !tok.unlimited_quota
            || tok.expired_time != -1
            || !tok.model_limits_enabled
            || tok.model_limits != models
        {
            return Err(ModelError::unavailable());
        }
        Ok(Some(tok.id))
    }

    async fn change_quota(
        &self,
        state: &Snapshot,
        op_id: &str,
        user_id: i64,
        before: i64,
        delta: i64,
    ) -> Result<(), ModelError> {
        {
            let db = state.write_connection()?;
            let changed = db.execute(
                "UPDATE new_api_operations SET phase='adjusting', quota_before=?1, request_id=NULL
                 WHERE operation_id=?2 AND phase='pending'
                   AND EXISTS (SELECT 1 FROM new_api_accounts WHERE current_operation=?2)",
                params![before, op_id],
            )?;
            if changed == 0 {
                return Err(unknown_receipt_err());
            }
        }
        let state_ref = state.clone();
        let op_owned = op_id.to_owned();
        match self
            .api
            .adjust(user_id, delta, move |req_id| {
                if let Ok(db) = state_ref.write_connection() {
                    let _ = db.execute(
                        "UPDATE new_api_operations SET request_id=?1 WHERE operation_id=?2",
                        params![req_id, &op_owned],
                    );
                }
            })
            .await
        {
            Ok(()) => Ok(()),
            Err(NewApiRpcError::Rejected(status)) => {
                let db = state.write_connection()?;
                db.execute(
                    "UPDATE new_api_operations SET phase='pending' WHERE operation_id=?1",
                    [op_id],
                )?;
                Err(ModelError::from(NewApiRpcError::Rejected(status)))
            }
            Err(_) => Err(unknown_receipt_err()),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn apply_operation(
        &self,
        state: &Snapshot,
        subject_key: &str,
        op_id: &str,
        policy: &str,
        models: &str,
        delta: i64,
        credit: Option<&MemberCredit>,
    ) -> Result<(), ModelError> {
        let prev: Option<(String, String, String, Option<String>)> = {
            let db = state.read_connection()?;
            db.query_row(
                "SELECT subject, policy, phase, request_id FROM new_api_operations WHERE operation_id=?1",
                [op_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?
        };
        if let Some((ref p_subj, ref p_pol, ref p_phase, ref p_req_id)) = prev {
            if p_subj != subject_key || p_pol != policy {
                return Err(ModelError::conflict("操作编号已用于其他模型配置。"));
            }
            if p_phase == "done" {
                return Ok(());
            }
            if p_phase == "adjusting" {
                let row = {
                    let db = state.read_connection()?;
                    Self::load_account(&db, subject_key)?
                };
                let (Some(row), Some(req_id)) = (row, p_req_id.as_deref()) else {
                    return Err(unknown_receipt_err());
                };
                let Some(user_id) = row.user_id else {
                    return Err(unknown_receipt_err());
                };
                let secrets = open_new_api_secrets(
                    &self.keys,
                    &self.origin,
                    subject_key,
                    &row.username,
                    &row.secrets,
                )
                .map_err(|_| unknown_receipt_err())?;
                let auth = self
                    .api
                    .login(&row.username, &secrets.password, Some(user_id))
                    .await
                    .map_err(|_| unknown_receipt_err())?;
                self.api
                    .confirm_adjustment(&auth.access_token, user_id, req_id, delta)
                    .await
                    .map_err(|_| unknown_receipt_err())?;
                let db = state.write_connection()?;
                db.execute(
                    "UPDATE new_api_operations SET phase='done', completed_at=?1 WHERE operation_id=?2",
                    params![now_ms(), op_id],
                )?;
                return Ok(());
            }
        }

        let row = {
            let mut db = state.write_connection()?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let uncertain: Option<(String, String)> = tx
                .query_row(
                    "SELECT phase, operation_id FROM new_api_operations
                     WHERE subject=?1 AND phase IN ('issuing','adjusting') LIMIT 1",
                    [subject_key],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((u_phase, u_op)) = uncertain {
                if u_phase == "adjusting" && (!models.is_empty() || delta != 0) {
                    return Err(unknown_receipt_err());
                }
                if u_phase == "issuing" && u_op != op_id {
                    return Err(unknown_receipt_err());
                }
            }
            let existing = Self::load_account(&tx, subject_key)?;
            if prev.is_some()
                && existing
                    .as_ref()
                    .and_then(|r| r.current_operation.as_deref())
                    != Some(op_id)
            {
                return Err(ModelError::conflict("此模型配置已被替换。"));
            }
            let acct = match existing {
                Some(r) => r,
                None => {
                    let mut raw_u = [0u8; 9];
                    getrandom::fill(&mut raw_u).map_err(|_| ModelError::unavailable())?;
                    let username = format!("vb{}", hex::encode(raw_u));
                    let mut raw_p = [0u8; 32];
                    getrandom::fill(&mut raw_p).map_err(|_| ModelError::unavailable())?;
                    let password = URL_SAFE_NO_PAD.encode(raw_p);
                    let secrets = seal_new_api_secrets(
                        &self.keys,
                        &self.origin,
                        subject_key,
                        &username,
                        &NewApiSecrets {
                            password,
                            api_key: None,
                        },
                    )
                    .map_err(|_| ModelError::unavailable())?;
                    tx.execute(
                        "INSERT INTO new_api_accounts(subject,username,secrets) VALUES(?1,?2,?3)",
                        params![subject_key, &username, &secrets],
                    )?;
                    Self::load_account(&tx, subject_key)?.ok_or_else(ModelError::unavailable)?
                }
            };
            if prev.is_none() {
                tx.execute(
                    "INSERT INTO new_api_operations(operation_id,subject,policy,started_at)
                     VALUES(?1,?2,?3,?4)",
                    params![op_id, subject_key, policy, now_ms()],
                )?;
                tx.execute(
                    "UPDATE new_api_accounts SET current_operation=?1 WHERE subject=?2",
                    params![op_id, subject_key],
                )?;
            }
            tx.commit()?;
            acct
        };

        let secrets = open_new_api_secrets(
            &self.keys,
            &self.origin,
            subject_key,
            &row.username,
            &row.secrets,
        )
        .map_err(|_| ModelError::unavailable())?;

        // Fast-path daily member refills when token/models already match
        if let (Some(uid), Some(cr)) = (row.user_id, credit) {
            let user = self
                .api
                .account(uid, &row.username)
                .await
                .map_err(ModelError::from)?;
            if row.models == models && row.token_id.is_some() && secrets.api_key.is_some() {
                if user.quota < 0 {
                    return Err(ModelError::unavailable());
                }
                let amount = cr.increase.min((cr.target - user.quota).max(0));
                if amount != 0 {
                    self.change_quota(state, op_id, user.id, user.quota, amount)
                        .await?;
                }
                let db = state.write_connection()?;
                db.execute(
                    "UPDATE new_api_operations SET phase='done', completed_at=?1 WHERE operation_id=?2",
                    params![now_ms(), op_id],
                )?;
                return Ok(());
            }
        }

        let auth = self
            .api
            .login(&row.username, &secrets.password, row.user_id)
            .await
            .map_err(ModelError::from)?;
        {
            let db = state.write_connection()?;
            db.execute(
                "UPDATE new_api_accounts SET user_id=?1 WHERE subject=?2",
                params![auth.user.id, subject_key],
            )?;
        }
        let recovering = prev.as_ref().is_some_and(|(_, _, ph, _)| ph == "issuing");
        let token_id = self
            .set_token(
                state,
                op_id,
                &auth.access_token,
                auth.user.id,
                models,
                recovering,
            )
            .await?;

        let api_key = match token_id {
            Some(tid) if row.token_id == Some(tid) => secrets.api_key.clone(),
            Some(tid) => Some(
                self.api
                    .api_key(&auth.access_token, tid)
                    .await
                    .map_err(ModelError::from)?,
            ),
            None => None,
        };
        if !models.is_empty() && api_key.is_none() {
            return Err(ModelError::unavailable());
        }
        let sealed = seal_new_api_secrets(
            &self.keys,
            &self.origin,
            subject_key,
            &row.username,
            &NewApiSecrets {
                password: secrets.password,
                api_key,
            },
        )
        .map_err(|_| ModelError::unavailable())?;
        {
            let db = state.write_connection()?;
            db.execute(
                "UPDATE new_api_accounts SET models=?1, token_id=?2, secrets=?3 WHERE subject=?4",
                params![models, token_id, &sealed, subject_key],
            )?;
        }

        let amount = match credit {
            Some(cr) => {
                if auth.user.quota < 0 {
                    return Err(ModelError::unavailable());
                }
                cr.increase.min((cr.target - auth.user.quota).max(0))
            }
            None => delta,
        };
        if amount != 0 {
            self.change_quota(state, op_id, auth.user.id, auth.user.quota, amount)
                .await?;
        }
        let db = state.write_connection()?;
        db.execute(
            "UPDATE new_api_operations SET phase='done', completed_at=?1 WHERE operation_id=?2",
            params![now_ms(), op_id],
        )?;
        Ok(())
    }

    async fn recover_member(
        &self,
        state: &Snapshot,
        subject_key: &str,
        revoking: bool,
    ) -> Result<(), ModelError> {
        let prior: Option<(String, String, String, Option<i64>)> = {
            let db = state.read_connection()?;
            db.query_row(
                "SELECT operation_id, policy, phase, quota_before FROM new_api_operations
                 WHERE subject=?1 AND operation_id LIKE 'member/%'
                   AND phase IN ('issuing','adjusting') LIMIT 1",
                [subject_key],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?
        };
        let Some((op_id, policy, phase, quota_before)) = prior else {
            return Ok(());
        };
        if phase == "adjusting" {
            if revoking {
                return Ok(());
            }
            let credit: MemberCredit =
                serde_json::from_str(&policy).map_err(|_| unknown_receipt_err())?;
            let before = quota_before.ok_or_else(unknown_receipt_err)?;
            let delta = credit.increase.min((credit.target - before).max(0));
            return self
                .apply_operation(state, subject_key, &op_id, &policy, "", delta, None)
                .await;
        }
        let row = {
            let db = state.read_connection()?;
            Self::load_account(&db, subject_key)?
        };
        let Some(row) = row else {
            return Err(unknown_receipt_err());
        };
        let Some(uid) = row.user_id else {
            return Err(unknown_receipt_err());
        };
        let secrets = open_new_api_secrets(
            &self.keys,
            &self.origin,
            subject_key,
            &row.username,
            &row.secrets,
        )
        .map_err(|_| unknown_receipt_err())?;
        let auth = self
            .api
            .login(&row.username, &secrets.password, Some(uid))
            .await
            .map_err(|_| unknown_receipt_err())?;
        if self
            .api
            .token(&auth.access_token, uid)
            .await
            .map_err(|_| unknown_receipt_err())?
            .is_none()
        {
            return Err(unknown_receipt_err());
        }
        let db = state.write_connection()?;
        db.execute(
            "UPDATE new_api_operations SET phase='pending' WHERE operation_id=?1",
            [&op_id],
        )?;
        Ok(())
    }

    #[allow(private_interfaces)]
    pub async fn configure(
        &self,
        state: &Snapshot,
        subject: &BillingSubject,
        operation_id: &str,
        enabled: bool,
        allowed_models: &[String],
        quota_delta: i64,
    ) -> Result<(), ModelError> {
        if operation_id.trim().is_empty()
            || allowed_models
                .iter()
                .any(|m| m.is_empty() || m.trim() != m || m.contains(','))
        {
            return Err(ModelError::bad_request("模型配置或额度无效。"));
        }
        let mut sorted: Vec<String> = allowed_models
            .iter()
            .cloned()
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        sorted.sort();
        let list = sorted.join(",");
        let policy = serde_json::to_string(&json!({
            "enabled": enabled,
            "models": list,
            "delta": quota_delta,
        }))
        .map_err(|_| ModelError::internal())?;
        let key = subject.new_api_key();

        {
            let mut active = self.active_subjects.lock().await;
            if let Some((cur_id, cur_pol)) = active.get(&key)
                && (cur_id != operation_id || cur_pol != &policy)
            {
                return Err(ModelError::conflict("该账号的模型配置正在更新。"));
            }
            active.insert(key.clone(), (operation_id.to_owned(), policy.clone()));
        }

        let revoking = (!enabled || list.is_empty()) && quota_delta == 0;
        let res = async {
            self.recover_member(state, &key, revoking).await?;
            let models_str = if enabled { list.as_str() } else { "" };
            self.apply_operation(
                state,
                &key,
                operation_id,
                &policy,
                models_str,
                quota_delta,
                None,
            )
            .await
        }
        .await;

        let mut active = self.active_subjects.lock().await;
        active.remove(&key);
        res
    }

    #[allow(private_interfaces)]
    pub async fn prepare_call(
        &self,
        state: &Snapshot,
        subject: &BillingSubject,
        model: &str,
        min_quota: i64,
        funding: Option<&MemberFunding>,
    ) -> Result<Option<GatewayCredentials>, ModelError> {
        if min_quota <= 0 {
            return Err(ModelError::unavailable());
        }
        let key = subject.new_api_key();
        if let Some(fund) = funding {
            if subject.kind != crate::models::metering::SubjectKind::User
                || !fund.allowed_models.iter().any(|m| m == model)
            {
                return Err(ModelError::unavailable());
            }
            self.recover_member(state, &key, false).await?;
            let min_needed = self.floor.max(min_quota);
            let target = min_needed.max(fund.target_micros * fund.unit / 1_000_000);
            let coverage = target + (fund.spent_micros * fund.unit / 1_000_000);
            if coverage < target {
                return Err(ModelError::unavailable());
            }
            let mut sorted: Vec<String> = fund
                .allowed_models
                .iter()
                .cloned()
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            sorted.sort();
            let models_str = sorted.join(",");
            let (row, prior_covered) = {
                let db = state.read_connection()?;
                let r = Self::load_account(&db, &key)?;
                let cov: Option<i64> = db
                    .query_row(
                        "SELECT max(json_extract(policy,'$.coverage')) FROM new_api_operations
                         WHERE subject=?1 AND json_extract(policy,'$.day')=?2
                           AND phase='done' AND operation_id LIKE 'member/%'",
                        params![&key, fund.day],
                        |r| r.get(0),
                    )
                    .optional()?
                    .flatten();
                (r, cov.unwrap_or(0))
            };
            if let Some(ref r) = row
                && let Some(ref cur_op) = r.current_operation
                && r.phase.as_deref() != Some("done")
                && !cur_op.starts_with("member/")
            {
                return Err(unknown_receipt_err());
            }
            let increase = (coverage - prior_covered).max(0);
            let needs_provision = !(row
                .as_ref()
                .is_some_and(|r| r.phase.as_deref() == Some("done") && r.models == models_str)
                && increase == 0);
            if needs_provision {
                let credit = MemberCredit {
                    day: fund.day,
                    target,
                    coverage,
                    increase,
                };
                let policy = serde_json::to_string(&json!({
                    "enabled": true,
                    "models": models_str,
                    "day": credit.day,
                    "target": credit.target,
                    "coverage": credit.coverage,
                    "increase": credit.increase,
                }))
                .map_err(|_| ModelError::internal())?;
                let retry_id: Option<String> = {
                    let db = state.read_connection()?;
                    let cur_op = row.as_ref().and_then(|r| r.current_operation.as_deref());
                    match cur_op {
                        Some(op) => db
                            .query_row(
                                "SELECT operation_id FROM new_api_operations
                                 WHERE operation_id=?1 AND phase='pending' AND policy=?2",
                                params![op, &policy],
                                |r| r.get(0),
                            )
                            .optional()?,
                        None => None,
                    }
                };
                let op_id = retry_id.unwrap_or_else(|| format!("member/{}", Uuid::new_v4()));
                self.apply_operation(state, &key, &op_id, &policy, &models_str, 0, Some(&credit))
                    .await?;
            }
        }

        let row = {
            let db = state.read_connection()?;
            Self::load_account(&db, &key)?
        };
        let Some(row) = row else {
            return Err(ModelError::forbidden("模型账号尚未就绪，请联系管理员。"));
        };
        let Some(user_id) = row.user_id else {
            return Err(ModelError::forbidden("模型账号尚未就绪，请联系管理员。"));
        };
        if row.phase.as_deref() != Some("done") {
            return Err(ModelError::forbidden("模型账号尚未就绪，请联系管理员。"));
        }
        if row.token_id.is_none() || !row.models.split(',').any(|m| m == model) {
            return Err(ModelError::forbidden("没有该模型的使用权限。"));
        }
        let acct = self
            .api
            .account(user_id, &row.username)
            .await
            .map_err(ModelError::from)?;
        let fresh = {
            let db = state.read_connection()?;
            Self::load_account(&db, &key)?
        };
        if fresh.and_then(|r| r.current_operation) != row.current_operation {
            return Err(unknown_receipt_err());
        }
        if acct.quota < self.floor.max(min_quota) {
            return Ok(None);
        }
        let secrets =
            open_new_api_secrets(&self.keys, &self.origin, &key, &row.username, &row.secrets)
                .map_err(|_| ModelError::unavailable())?;
        let Some(api_key) = secrets.api_key.filter(|k| !k.trim().is_empty()) else {
            return Err(ModelError::unavailable());
        };
        Ok(Some(GatewayCredentials {
            api_key,
            base_url: format!("{}/v1", self.origin),
        }))
    }
}

// ============================================================================
// New API Channel Manager & 2-Phase Channel Operations (`packages/new-api/channels.ts`)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChannelEditInput {
    pub operation_id: String,
    #[serde(default)]
    pub id: Option<i64>,
    #[serde(default)]
    pub revision: Option<String>,
    pub name: String,
    pub provider: String,
    pub base_url: String,
    pub models: Vec<String>,
    pub enabled: bool,
    #[serde(default)]
    pub api_key: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum UpstreamQueryInput {
    ById {
        id: i64,
        revision: String,
    },
    #[serde(rename_all = "camelCase")]
    ByDestination {
        provider: String,
        base_url: String,
        api_key: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct RemoteChannelRow {
    id: i64,
    #[serde(rename = "type")]
    ch_type: i64,
    status: i64,
    name: String,
    models: String,
    base_url: Option<String>,
    group: String,
    channel_info: RemoteChannelInfo,
    created_time: i64,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    remark: Option<String>,
    #[serde(default)]
    priority: Option<i64>,
    #[serde(default)]
    weight: Option<i64>,
    #[serde(default)]
    auto_ban: Option<i64>,
    #[serde(default)]
    model_mapping: Option<String>,
    #[serde(default)]
    status_code_mapping: Option<String>,
    #[serde(default)]
    test_model: Option<String>,
    #[serde(default)]
    openai_organization: Option<String>,
    #[serde(default)]
    setting: Option<String>,
    #[serde(default)]
    settings: Option<String>,
    #[serde(default)]
    header_override: Option<String>,
    #[serde(default)]
    param_override: Option<String>,
    #[serde(default)]
    other: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct RemoteChannelInfo {
    is_multi_key: bool,
}

#[derive(Clone)]
pub struct NewApiChannelManager {
    origin: String,
    token: String,
    http: Client,
    allow_local_upstream: bool,
}

fn valid_channel_name(name: &str) -> bool {
    let t = name.trim();
    !t.is_empty()
        && t.len() <= 255
        && !t.chars().any(char::is_control)
        && !contains_secret_pattern(t)
}

fn valid_channel_model(m: &str) -> bool {
    !m.is_empty()
        && m.len() <= 255
        && !m.contains("://")
        && !m
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, ',' | '?' | '#' | '\\'))
        && !contains_secret_pattern(m)
}

fn valid_api_key_chars(k: &str) -> bool {
    !k.is_empty() && k.len() <= 4096 && k.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

impl NewApiChannelManager {
    pub fn new(
        origin: String,
        token: String,
        allow_local_upstream: bool,
    ) -> Result<Self, ModelError> {
        let http = Client::builder()
            .redirect(RedirectPolicy::none())
            .timeout(Duration::from_secs(8))
            .build()
            .map_err(|_| ModelError::unavailable())?;
        Ok(Self {
            origin,
            token,
            http,
            allow_local_upstream,
        })
    }

    async fn request(
        &self,
        path: &str,
        method: reqwest::Method,
        body: Option<Value>,
    ) -> Result<Value, NewApiRpcError> {
        if self.token.trim().is_empty() {
            return Err(NewApiRpcError::Unavailable);
        }
        let url = format!("{}/api/channel/{}", self.origin, path);
        let mut req = self
            .http
            .request(method, &url)
            .header("Authorization", format!("Bearer {}", self.token))
            .header("Content-Type", "application/json");
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.map_err(|_| NewApiRpcError::Unavailable)?;
        let status = resp.status();
        if matches!(
            status,
            StatusCode::BAD_REQUEST
                | StatusCode::UNAUTHORIZED
                | StatusCode::FORBIDDEN
                | StatusCode::TOO_MANY_REQUESTS
        ) {
            return Err(NewApiRpcError::Rejected(status));
        }
        if !status.is_success() {
            return Err(NewApiRpcError::Unavailable);
        }
        let val: Value = resp.json().await.map_err(|_| NewApiRpcError::Unavailable)?;
        if val.get("success").and_then(Value::as_bool) != Some(true) {
            return Err(NewApiRpcError::Rejected(status));
        }
        Ok(val.get("data").cloned().unwrap_or(Value::Null))
    }

    async fn rows(&self) -> Result<Vec<RemoteChannelRow>, ModelError> {
        let mut seen = HashSet::new();
        let mut all = Vec::new();
        let mut expected_total: Option<usize> = None;
        for p in 1..=100 {
            let data = self
                .request(
                    &format!("?p={p}&page_size=100&id_sort=true"),
                    reqwest::Method::GET,
                    None,
                )
                .await
                .map_err(ModelError::from)?;
            let page = data.get("page").and_then(Value::as_i64);
            let total = data
                .get("total")
                .and_then(Value::as_u64)
                .map(|n| n as usize);
            let items: Vec<RemoteChannelRow> = serde_json::from_value(
                data.get("items")
                    .cloned()
                    .ok_or_else(ModelError::unavailable)?,
            )
            .map_err(|_| ModelError::unavailable())?;
            let Some(total) = total else {
                return Err(ModelError::unavailable());
            };
            let target = *expected_total.get_or_insert(total);
            if page != Some(p) || total != target {
                return Err(ModelError::unavailable());
            }
            let count = items.len();
            for row in items {
                if !seen.insert(row.id) {
                    return Err(ModelError::unavailable());
                }
                all.push(row);
            }
            if all.len() == target {
                return Ok(all);
            }
            if count == 0 || all.len() > target {
                return Err(ModelError::unavailable());
            }
        }
        Err(ModelError::unavailable())
    }

    async fn detail(&self, id: i64) -> Result<RemoteChannelRow, ModelError> {
        let data = self
            .request(&id.to_string(), reqwest::Method::GET, None)
            .await
            .map_err(ModelError::from)?;
        let row: RemoteChannelRow =
            serde_json::from_value(data).map_err(|_| ModelError::unavailable())?;
        if row.id != id {
            return Err(ModelError::unavailable());
        }
        Ok(row)
    }

    fn present(
        &self,
        db: &Connection,
        row: &RemoteChannelRow,
    ) -> Result<NewApiChannel, ModelError> {
        let provider = match row.ch_type {
            1 => "openai",
            14 => "anthropic",
            _ => "other",
        };
        let raw_base = match (row.base_url.as_deref(), provider) {
            (Some(""), "openai") => Some("https://api.openai.com"),
            (Some(""), "anthropic") => Some("https://api.anthropic.com"),
            (other, _) => other,
        };
        let base_url = raw_base
            .filter(|b| {
                is_safe_channel_address(b, self.allow_local_upstream) && !b.contains(&self.token)
            })
            .map(|b| b.trim_end_matches('/').to_owned())
            .unwrap_or_default();
        let configured: Vec<&str> = row
            .models
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        let models: Vec<String> = configured
            .iter()
            .filter(|m| valid_channel_model(m) && !m.contains(&self.token))
            .map(|m| (*m).to_owned())
            .collect();
        let safe_name = valid_channel_name(&row.name) && !row.name.contains(&self.token);
        let editable = provider != "other"
            && row.group == "default"
            && !row.channel_info.is_multi_key
            && matches!(row.status, 1 | 2)
            && !base_url.is_empty()
            && safe_name
            && models.len() == configured.len();
        let latest_op: Option<String> = db
            .query_row(
                "SELECT operation FROM new_api_channel_operations
                 WHERE channel_id=?1 ORDER BY rowid DESC LIMIT 1",
                [row.id],
                |r| r.get(0),
            )
            .optional()?;
        let revision = sha256_hex(
            serde_json::to_string(&json!([row, latest_op]))
                .unwrap_or_default()
                .as_bytes(),
        );
        Ok(NewApiChannel {
            id: row.id,
            name: if safe_name {
                row.name.clone()
            } else {
                format!("渠道 #{}", row.id)
            },
            provider: provider.to_owned(),
            base_url,
            models,
            enabled: row.status == 1,
            editable,
            revision,
        })
    }

    #[allow(private_interfaces)]
    pub async fn list(&self, state: &Snapshot) -> Result<Vec<NewApiChannel>, ModelError> {
        let rows = self.rows().await?;
        let db = state.read_connection()?;
        rows.iter().map(|r| self.present(&db, r)).collect()
    }

    #[allow(private_interfaces)]
    pub async fn upstream_models(
        &self,
        state: &Snapshot,
        input: &UpstreamQueryInput,
    ) -> Result<Vec<String>, ModelError> {
        let (data, secret_key) = match input {
            UpstreamQueryInput::ById { id, revision } => {
                if *id <= 0 || revision.is_empty() || revision.len() > 128 {
                    return Err(ModelError::bad_request("请核对渠道地址和密钥。"));
                }
                let row = self.detail(*id).await?;
                let presented = {
                    let db = state.read_connection()?;
                    self.present(&db, &row)?
                };
                if !presented.editable || presented.revision != *revision {
                    return Err(ModelError::conflict("渠道已变更，请刷新后再编辑。"));
                }
                let data = self
                    .request(&format!("fetch_models/{id}"), reqwest::Method::GET, None)
                    .await
                    .map_err(ModelError::from)?;
                (data, None)
            }
            UpstreamQueryInput::ByDestination {
                provider,
                base_url,
                api_key,
            } => {
                if !matches!(provider.as_str(), "openai" | "anthropic")
                    || !is_safe_channel_address(base_url.trim(), self.allow_local_upstream)
                    || !valid_api_key_chars(api_key)
                    || base_url.contains(api_key.as_str())
                {
                    return Err(ModelError::bad_request("请核对渠道地址和密钥。"));
                }
                let ch_type = if provider == "anthropic" { 14 } else { 1 };
                let clean_base = base_url.trim().trim_end_matches('/');
                let data = self
                    .request(
                        "fetch_models",
                        reqwest::Method::POST,
                        Some(json!({
                            "type": ch_type,
                            "base_url": clean_base,
                            "key": api_key,
                        })),
                    )
                    .await
                    .map_err(ModelError::from)?;
                (data, Some(api_key.as_str()))
            }
        };

        let raw_ids: Vec<String> =
            serde_json::from_value(data).map_err(|_| ModelError::unavailable())?;
        if raw_ids.len() > 10_000 {
            return Err(ModelError::unavailable());
        }
        let mut filtered: Vec<String> = raw_ids
            .into_iter()
            .filter(|id| {
                is_chat_model_id(id)
                    && valid_channel_model(id)
                    && !id.contains(&self.token)
                    && secret_key.is_none_or(|k| !id.contains(k))
            })
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        filtered.sort();
        filtered.truncate(1024);
        Ok(filtered)
    }

    /// 2-phase channel write saga backed by `new_api_channel_operations`.
    #[allow(private_interfaces)]
    pub async fn save(
        &self,
        state: &Snapshot,
        mut input: ChannelEditInput,
    ) -> Result<(), ModelError> {
        let invalid = || ModelError::bad_request("请核对渠道名称、地址、模型和密钥。");
        input.operation_id = input.operation_id.trim().to_owned();
        input.name = input.name.trim().to_owned();
        input.base_url = input.base_url.trim().trim_end_matches('/').to_owned();

        if input.operation_id.is_empty()
            || input.operation_id.len() > 128
            || input.operation_id.chars().any(char::is_control)
            || !valid_channel_name(&input.name)
            || !matches!(input.provider.as_str(), "openai" | "anthropic")
            || !is_safe_channel_address(&input.base_url, self.allow_local_upstream)
            || input.models.is_empty()
            || input.models.len() > 1024
            || input.models.iter().any(|m| !valid_channel_model(m))
            || input.models.iter().collect::<HashSet<_>>().len() != input.models.len()
        {
            return Err(invalid());
        }
        if let Some(ref key) = input.api_key
            && (!valid_api_key_chars(key)
                || input.name.contains(key.as_str())
                || input.base_url.contains(key.as_str())
                || input.models.iter().any(|m| m.contains(key.as_str())))
        {
            return Err(invalid());
        }
        match input.id {
            Some(id) if id > 0 => {
                if input
                    .revision
                    .as_deref()
                    .is_none_or(|r| r.is_empty() || r.len() > 128)
                {
                    return Err(invalid());
                }
            }
            Some(_) => return Err(invalid()),
            None => {
                if input.revision.is_some() || input.api_key.is_none() {
                    return Err(invalid());
                }
            }
        }

        let operation = sha256_hex(
            serde_json::to_string(&json!([&self.origin, &input.operation_id]))
                .unwrap_or_default()
                .as_bytes(),
        );
        let fingerprint = sha256_hex(serde_json::to_string(&input).unwrap_or_default().as_bytes());
        let uncertain =
            || ModelError::conflict("渠道写入结果待核对，请刷新并在 New API 控制台确认。");

        let mut previous: Option<(String, String, String)> = {
            let db = state.read_connection()?;
            db.query_row(
                "SELECT fingerprint, phase, expected FROM new_api_channel_operations WHERE operation=?1",
                [&operation],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
        };
        if let Some((ref fp, ref phase, _)) = previous {
            if fp != &fingerprint {
                return Err(ModelError::conflict("操作编号已用于其他渠道配置。"));
            }
            if phase == "done" {
                return Ok(());
            }
            if phase == "unknown" {
                return Err(uncertain());
            }
        }

        let record_op = |channel_id: Option<i64>,
                         phase: &str,
                         expected: &str|
         -> Result<(), ModelError> {
            let db = state.write_connection()?;
            db.execute(
                "INSERT INTO new_api_channel_operations(operation, fingerprint, channel_id, phase, expected)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(operation) DO UPDATE SET
                   channel_id=excluded.channel_id, phase=excluded.phase, expected=excluded.expected",
                params![&operation, &fingerprint, channel_id, phase, expected],
            )?;
            Ok(())
        };

        let ch_type = if input.provider == "anthropic" { 14 } else { 1 };
        let models_csv = input.models.join(",");

        // Create flow
        let Some(id) = input.id else {
            if let Some((_, _, marker)) = previous {
                let matches: Vec<RemoteChannelRow> = self
                    .rows()
                    .await?
                    .into_iter()
                    .filter(|r| r.remark.as_deref() == Some(marker.as_str()))
                    .collect();
                if matches.len() != 1 {
                    return Err(uncertain());
                }
                record_op(Some(matches[0].id), "done", "")?;
                return Ok(());
            }
            let remark = format!("Value Brand {}", Uuid::new_v4());
            record_op(None, "creating", &remark)?;
            let body = json!({
                "mode": "single",
                "channel": {
                    "name": &input.name,
                    "models": &models_csv,
                    "type": ch_type,
                    "base_url": &input.base_url,
                    "key": input.api_key.as_deref().unwrap_or_default(),
                    "status": if input.enabled { 1 } else { 2 },
                    "group": "default",
                    "remark": &remark,
                }
            });
            match self.request("", reqwest::Method::POST, Some(body)).await {
                Ok(data) => {
                    let created_id = data
                        .get("id")
                        .and_then(Value::as_i64)
                        .filter(|&n| n > 0)
                        .ok_or_else(uncertain)?;
                    record_op(Some(created_id), "done", "")?;
                    return Ok(());
                }
                Err(NewApiRpcError::Rejected(status)) => {
                    let db = state.write_connection()?;
                    db.execute(
                        "DELETE FROM new_api_channel_operations WHERE operation=?1",
                        [&operation],
                    )?;
                    return Err(ModelError::from(NewApiRpcError::Rejected(status)));
                }
                Err(_) => return Err(uncertain()),
            }
        };

        // Update flow
        let mut row = self.detail(id).await?;
        let (current, latest_op) = {
            let db = state.read_connection()?;
            let c = self.present(&db, &row)?;
            let op: Option<String> = db
                .query_row(
                    "SELECT operation FROM new_api_channel_operations
                     WHERE channel_id=?1 ORDER BY rowid DESC LIMIT 1",
                    [id],
                    |r| r.get(0),
                )
                .optional()?;
            (c, op)
        };
        if !current.editable {
            return Err(ModelError::conflict("此渠道须在 New API 控制台编辑。"));
        }
        let row_digest = |r: &RemoteChannelRow| {
            sha256_hex(serde_json::to_string(r).unwrap_or_default().as_bytes())
        };
        if let Some((_, _, ref exp)) = previous {
            if latest_op.as_deref() != Some(operation.as_str()) || &row_digest(&row) != exp {
                return Err(ModelError::conflict("渠道已变更，请刷新后再编辑。"));
            }
        } else if Some(current.revision.as_str()) != input.revision.as_deref() {
            return Err(ModelError::conflict("渠道已变更，请刷新后再编辑。"));
        }

        let moved = current.provider != input.provider || current.base_url != input.base_url;
        if moved && input.api_key.is_none() {
            return Err(ModelError::bad_request(
                "更改渠道地址或协议时须重新输入上游密钥。",
            ));
        }
        if moved
            && [
                row.header_override.as_deref(),
                row.param_override.as_deref(),
            ]
            .iter()
            .flatten()
            .any(|v| !v.is_empty() && *v != "{}")
        {
            return Err(ModelError::bad_request(
                "此渠道有自定义请求参数或请求头，请在 New API 控制台更改地址或协议。",
            ));
        }

        let write_step = |prev: &Option<(String, String, String)>,
                          phase: &str,
                          expected: &str|
         -> Result<(), ModelError> {
            let _ = prev;
            record_op(Some(id), phase, expected)
        };

        // Pause before move or disable
        if current.enabled && (!input.enabled || moved) {
            let mut next_row = row.clone();
            next_row.status = 2;
            let expected = row_digest(&next_row);
            write_step(&previous, "paused", &expected)?;
            match self
                .request(
                    &format!("{id}/status"),
                    reqwest::Method::POST,
                    Some(json!({ "status": 2 })),
                )
                .await
            {
                Ok(_) => {
                    previous = Some((fingerprint.clone(), "paused".into(), expected.clone()));
                }
                Err(NewApiRpcError::Rejected(st)) => {
                    if let Some((_, ref ph, ref ex)) = previous {
                        record_op(Some(id), ph, ex)?;
                    } else {
                        let db = state.write_connection()?;
                        db.execute(
                            "DELETE FROM new_api_channel_operations WHERE operation=?1",
                            [&operation],
                        )?;
                    }
                    return Err(ModelError::from(NewApiRpcError::Rejected(st)));
                }
                Err(_) => return Err(uncertain()),
            }
            row = self.detail(id).await?;
            if row_digest(&row) != expected {
                return Err(uncertain());
            }
        }

        let prev_phase = previous.as_ref().map(|(_, p, _)| p.as_str());
        if prev_phase != Some("updated")
            && prev_phase != Some("enabled")
            && (input.api_key.is_some()
                || moved
                || input.name != row.name
                || models_csv != row.models)
        {
            let mut next_row = row.clone();
            next_row.name = input.name.clone();
            next_row.models = models_csv.clone();
            if moved {
                next_row.ch_type = ch_type;
                next_row.base_url = Some(input.base_url.clone());
            }
            let expected = row_digest(&next_row);
            let phase = if expected == row_digest(&row) {
                "unknown"
            } else {
                "updated"
            };
            write_step(&previous, phase, &expected)?;
            let mut body = json!({
                "id": id,
                "name": &input.name,
                "models": &models_csv,
            });
            if moved {
                body["type"] = json!(ch_type);
                body["base_url"] = json!(&input.base_url);
            }
            if let Some(ref k) = input.api_key {
                body["key"] = json!(k);
            }
            match self.request("", reqwest::Method::PUT, Some(body)).await {
                Ok(_) => {
                    if phase == "unknown" {
                        record_op(Some(id), "updated", &expected)?;
                    }
                    previous = Some((fingerprint.clone(), "updated".into(), expected.clone()));
                }
                Err(NewApiRpcError::Rejected(st)) => {
                    if let Some((_, ref ph, ref ex)) = previous {
                        record_op(Some(id), ph, ex)?;
                    } else {
                        let db = state.write_connection()?;
                        db.execute(
                            "DELETE FROM new_api_channel_operations WHERE operation=?1",
                            [&operation],
                        )?;
                    }
                    return Err(ModelError::from(NewApiRpcError::Rejected(st)));
                }
                Err(_) => return Err(uncertain()),
            }
            row = self.detail(id).await?;
            if row_digest(&row) != expected {
                return Err(uncertain());
            }
        }

        if input.enabled && row.status != 1 {
            let mut next_row = row.clone();
            next_row.status = 1;
            let expected = row_digest(&next_row);
            write_step(&previous, "enabled", &expected)?;
            match self
                .request(
                    &format!("{id}/status"),
                    reqwest::Method::POST,
                    Some(json!({ "status": 1 })),
                )
                .await
            {
                Ok(_) => {}
                Err(NewApiRpcError::Rejected(st)) => {
                    if let Some((_, ref ph, ref ex)) = previous {
                        record_op(Some(id), ph, ex)?;
                    }
                    return Err(ModelError::from(NewApiRpcError::Rejected(st)));
                }
                Err(_) => return Err(uncertain()),
            }
            row = self.detail(id).await?;
            if row_digest(&row) != expected {
                return Err(uncertain());
            }
        }

        record_op(Some(id), "done", "")?;
        Ok(())
    }
}

// ============================================================================
// New API Model Pricing (`packages/new-api/pricing.ts`)
// ============================================================================

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PriceChangeInput {
    pub model: String,
    pub previous: Option<f64>,
    pub price_usd: Option<f64>,
}

#[derive(Clone)]
pub struct NewApiPrices {
    origin: String,
    token: String,
    http: Client,
}

impl NewApiPrices {
    pub fn new(origin: String, token: String) -> Result<Self, ModelError> {
        let http = Client::builder()
            .redirect(RedirectPolicy::none())
            .timeout(Duration::from_secs(8))
            .build()
            .map_err(|_| ModelError::unavailable())?;
        Ok(Self {
            origin,
            token,
            http,
        })
    }

    async fn read_map(&self) -> Result<HashMap<String, f64>, ModelError> {
        let resp = self
            .http
            .get(format!("{}/api/option/", self.origin))
            .header("Authorization", format!("Bearer {}", self.token))
            .header("Content-Type", "application/json")
            .send()
            .await
            .map_err(|_| ModelError::unavailable())?;
        if !resp.status().is_success() {
            return Err(ModelError::unavailable());
        }
        let val: Value = resp.json().await.map_err(|_| ModelError::unavailable())?;
        if val.get("success").and_then(Value::as_bool) != Some(true) {
            return Err(ModelError::unavailable());
        }
        let arr = val
            .get("data")
            .and_then(Value::as_array)
            .ok_or_else(ModelError::unavailable)?;
        let option = arr
            .iter()
            .find(|o| o.get("key").and_then(Value::as_str) == Some("ModelPrice"))
            .and_then(|o| o.get("value"))
            .and_then(Value::as_str)
            .ok_or_else(ModelError::unavailable)?;
        let map: HashMap<String, f64> =
            serde_json::from_str(option).map_err(|_| ModelError::unavailable())?;
        if map.values().any(|v| !v.is_finite() || *v < 0.0) {
            return Err(ModelError::unavailable());
        }
        Ok(map)
    }

    pub async fn current(&self, model: &str) -> Result<Option<f64>, ModelError> {
        let map = self.read_map().await?;
        Ok(map.get(model).copied())
    }

    pub async fn save(&self, input: &PriceChangeInput) -> Result<(), ModelError> {
        if input.model.is_empty()
            || input.model.len() > 256
            || input.previous.is_some_and(|v| !v.is_finite() || v < 0.0)
            || input
                .price_usd
                .is_some_and(|v| !v.is_finite() || v <= 0.0 || v > 1_000_000.0)
        {
            return Err(ModelError::bad_request("请核对模型和单次价格。"));
        }
        let mut map = self.read_map().await?;
        let current = map.get(&input.model).copied();
        if current == input.price_usd {
            return Ok(());
        }
        if current != input.previous {
            return Err(ModelError::conflict("模型定价已变更，请刷新后重试。"));
        }
        match input.price_usd {
            Some(v) => {
                map.insert(input.model.clone(), v);
            }
            None => {
                map.remove(&input.model);
            }
        }
        let encoded = serde_json::to_string(&map).map_err(|_| ModelError::unavailable())?;
        let resp = self
            .http
            .put(format!("{}/api/option/", self.origin))
            .header("Authorization", format!("Bearer {}", self.token))
            .header("Content-Type", "application/json")
            .json(&json!({ "key": "ModelPrice", "value": encoded }))
            .send()
            .await
            .map_err(|_| ModelError::unavailable())?;
        if !resp.status().is_success() {
            return Err(ModelError::unavailable());
        }
        let val: Value = resp.json().await.map_err(|_| ModelError::unavailable())?;
        if val.get("success").and_then(Value::as_bool) != Some(true) {
            return Err(ModelError::unavailable());
        }
        Ok(())
    }
}

// ============================================================================
// New API Panel State, Poller & All 7 Routes (`packages/new-api/panel.ts`)
// ============================================================================

struct PanelInner {
    auto_sync: bool,
    preferred: Option<String>,
    last_sync_at: Option<i64>,
    discovered: Option<Vec<GatewayModel>>,
    channels: Option<Vec<NewApiChannel>>,
    error: Option<String>,
}

pub struct NewApiPanel {
    origin: String,
    console_url: Option<String>,
    env: ModelEnvConfig,
    catalog: LiveCatalogProvider,
    gateway: Option<NewApiGateway>,
    channels: Option<NewApiChannelManager>,
    prices: Option<NewApiPrices>,
    http: Client,
    inner: StdMutex<PanelInner>,
    sync_lock: AsyncMutex<()>,
}

fn parse_console_url(raw: Option<&str>) -> Option<String> {
    let mut url = Url::parse(raw?.trim()).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    if url.path() == "/" {
        url.set_path("/console/channel");
    }
    Some(url.to_string())
}

impl NewApiPanel {
    #[allow(private_interfaces)]
    pub fn open(
        state: &Snapshot,
        env: &ModelEnvConfig,
        catalog: LiveCatalogProvider,
        gateway: Option<NewApiGateway>,
        allow_local_upstream: bool,
    ) -> Result<Option<Arc<Self>>, ModelError> {
        let Some(origin) = env.new_api_origin() else {
            return Ok(None);
        };
        let channel_token = env
            .new_api_channel_token
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let channels_mgr = match channel_token {
            Some(tok) => Some(NewApiChannelManager::new(
                origin.clone(),
                tok.to_owned(),
                allow_local_upstream,
            )?),
            None => None,
        };
        let price_token = env
            .new_api_pricing_token
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let prices_mgr = match (&channels_mgr, price_token) {
            (Some(_), Some(tok)) => Some(NewApiPrices::new(origin.clone(), tok.to_owned())?),
            _ => None,
        };

        let initial_auto = env
            .new_api_auto_sync
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|v| v == "1")
            .unwrap_or(channels_mgr.is_some());

        let (auto_sync, preferred, models_raw, synced_at) = {
            let db = state.write_connection()?;
            db.execute(
                "INSERT OR IGNORE INTO new_api_catalog(origin, autoSync) VALUES (?1, ?2)",
                params![&origin, i64::from(initial_auto)],
            )?;
            db.query_row(
                "SELECT autoSync, preferred, models, syncedAt FROM new_api_catalog WHERE origin=?1",
                [&origin],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)? != 0,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<i64>>(3)?,
                    ))
                },
            )?
        };

        let mut discovered = None;
        let mut init_error = None;
        if let Some(raw) = models_raw {
            match serde_json::from_str::<Vec<GatewayModel>>(&raw)
                .ok()
                .and_then(|ms| {
                    let cat = build_gateway_catalog(&ms, preferred.as_deref(), env).ok()?;
                    catalog.replace(cat).ok()?;
                    Some(ms)
                }) {
                Some(ms) => discovered = Some(ms),
                None => init_error = Some("上次保存的模型目录不可用，请重新同步。".into()),
            }
        }

        let http = Client::builder()
            .redirect(RedirectPolicy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| ModelError::unavailable())?;

        Ok(Some(Arc::new(Self {
            origin,
            console_url: parse_console_url(env.new_api_console_url.as_deref()),
            env: env.clone(),
            catalog,
            gateway,
            channels: channels_mgr,
            prices: prices_mgr,
            http,
            inner: StdMutex::new(PanelInner {
                auto_sync,
                preferred,
                last_sync_at: synced_at,
                discovered,
                channels: None,
                error: init_error,
            }),
            sync_lock: AsyncMutex::new(()),
        })))
    }

    pub fn auto_sync_enabled(&self) -> bool {
        self.inner.lock().map(|g| g.auto_sync).unwrap_or(false)
    }

    pub fn status(&self) -> Result<NewApiStatus, ModelError> {
        let models: Vec<String> = self
            .catalog
            .snapshot()?
            .models
            .into_iter()
            .map(|m| m.id)
            .collect();
        let default_model = models.first().cloned();
        let guard = self.inner.lock().map_err(|_| ModelError::internal())?;
        Ok(NewApiStatus {
            console_url: self.console_url.clone(),
            channels: guard.channels.clone().unwrap_or_default(),
            can_manage: self.channels.is_some(),
            can_price: self.prices.is_some(),
            auto_sync: guard.auto_sync,
            interval_seconds: DEFAULT_SYNC_INTERVAL_SECONDS,
            last_sync_at: guard.last_sync_at,
            error: guard.error.clone(),
            models,
            default_model,
        })
    }

    async fn fetch_pricing(&self) -> Result<Value, ModelError> {
        let mut resp = self
            .http
            .get(format!("{}/api/pricing", self.origin))
            .send()
            .await
            .map_err(|_| ModelError::unavailable())?;
        if !resp.status().is_success() {
            return Err(ModelError::unavailable());
        }
        let mut buf = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|_| ModelError::unavailable())? {
            if buf.len() + chunk.len() > MAX_PRICING_BYTES {
                return Err(ModelError::unavailable());
            }
            buf.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&buf).map_err(|_| ModelError::unavailable())
    }

    fn commit_catalog(
        &self,
        state: &Snapshot,
        models: Vec<GatewayModel>,
        selected: Option<String>,
        enabled: bool,
        time: Option<i64>,
        refresh_admin: bool,
    ) -> Result<(), ModelError> {
        let next_cat = build_gateway_catalog(&models, selected.as_deref(), &self.env)?;
        let prev_cat = self.catalog.snapshot()?;
        let changed = serde_json::to_string(&prev_cat.models).ok()
            != serde_json::to_string(&next_cat.models).ok();
        let models_json = serde_json::to_string(&models).map_err(|_| ModelError::internal())?;
        let report = {
            let guard = self.inner.lock().map_err(|_| ModelError::internal())?;
            enabled != guard.auto_sync
                || guard.error.is_some()
                || refresh_admin
                || guard.discovered.as_ref() != Some(&models)
        };
        {
            let mut db = state.write_connection()?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "UPDATE new_api_catalog SET autoSync=?1, preferred=?2, models=?3, syncedAt=?4
                 WHERE origin=?5",
                params![
                    i64::from(enabled),
                    selected,
                    &models_json,
                    time,
                    &self.origin
                ],
            )?;
            if changed || report {
                let mut stmt = tx.prepare(
                    "SELECT id, CASE WHEN role='admin' THEN 'admin' ELSE 'user' END FROM auth_user",
                )?;
                let users: Vec<(String, String)> = stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                for (uid, role) in users {
                    if changed || role == "admin" {
                        notify_change(&tx, &uid, "agent", "settings")?;
                    }
                }
            }
            tx.commit()?;
        }
        self.catalog.replace(next_cat)?;
        let mut guard = self.inner.lock().map_err(|_| ModelError::internal())?;
        guard.preferred = selected;
        guard.auto_sync = enabled;
        guard.last_sync_at = time;
        guard.discovered = Some(models);
        Ok(())
    }

    #[allow(private_interfaces)]
    pub async fn sync(&self, state: &Snapshot) -> Result<(), ModelError> {
        let _guard = self.sync_lock.lock().await;
        self.refresh_locked(state).await
    }

    async fn refresh_locked(&self, state: &Snapshot) -> Result<(), ModelError> {
        let listed = match &self.channels {
            Some(mgr) => match mgr.list(state).await {
                Ok(l) => Some(l),
                Err(_) => {
                    self.record_sync_failure(state);
                    return Ok(());
                }
            },
            None => None,
        };
        let pricing = match self.fetch_pricing().await {
            Ok(p) => p,
            Err(_) => {
                self.record_sync_failure(state);
                return Ok(());
            }
        };
        let unit = match &self.gateway {
            Some(gw) => gw.quota_per_unit().await,
            None => None,
        };
        let models = match discover_models(&pricing, listed.as_deref(), unit) {
            Ok(m) => m,
            Err(_) => {
                self.record_sync_failure(state);
                return Ok(());
            }
        };
        let (preferred, auto_sync, ch_changed) = {
            let guard = self.inner.lock().map_err(|_| ModelError::internal())?;
            (
                guard.preferred.clone(),
                guard.auto_sync,
                guard.channels != listed,
            )
        };
        if self
            .commit_catalog(
                state,
                models,
                preferred,
                auto_sync,
                Some(now_ms()),
                ch_changed,
            )
            .is_err()
        {
            self.record_sync_failure(state);
            return Ok(());
        }
        let mut guard = self.inner.lock().map_err(|_| ModelError::internal())?;
        guard.channels = listed;
        guard.error = None;
        Ok(())
    }

    fn record_sync_failure(&self, state: &Snapshot) {
        let first = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            let first = guard.error.is_none();
            guard.error = Some("同步失败，请检查 New API、渠道权限和模型配置。".into());
            first
        };
        if first
            && let Ok(db) = state.write_connection()
            && let Ok(mut stmt) = db.prepare("SELECT id FROM auth_user WHERE role='admin'")
            && let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0))
        {
            for admin_id in rows.flatten() {
                let _ = notify_change(&db, &admin_id, "agent", "new-api");
            }
        }
    }
}

/// Spawn the 60s background New API catalog poller (clean shutdown via `watch::Receiver<bool>`).
#[allow(private_interfaces)]
pub fn spawn_catalog_poller(
    panel: Arc<NewApiPanel>,
    state: Snapshot,
    interval: Duration,
    mut shutdown: watch::Receiver<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        if panel.auto_sync_enabled() {
            let _ = panel.sync(&state).await;
        }
        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        return;
                    }
                }
                _ = tokio::time::sleep(interval) => {
                    if *shutdown.borrow() {
                        return;
                    }
                    if panel.auto_sync_enabled() {
                        let _ = panel.sync(&state).await;
                    }
                }
            }
        }
    })
}

// ============================================================================
// Axum Routes for `/api/admin/new-api*` (all 7 routes)
// ============================================================================

async fn verify_admin_session(
    state: &Snapshot,
    user: &User,
    session: &AuthSession,
) -> Result<(), ModelError> {
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(ModelError::from(UNAUTHORIZED));
    }
    if user.role != "admin" {
        return Err(ModelError::forbidden("仅管理员可管理模型账号。"));
    }
    let st = state.clone();
    let sid = session.session_id.clone();
    let uid = user.id.clone();
    spawn_blocking(move || {
        let db = st.read_connection()?;
        let live: Option<String> = db
            .query_row(
                "SELECT u.role FROM auth_session s JOIN auth_user u ON u.id=s.userId
                 WHERE s.id=?1 AND s.userId=?2 AND julianday(s.expiresAt)>julianday('now')",
                params![sid, uid],
                |r| r.get(0),
            )
            .optional()?;
        match live.as_deref() {
            None => Err(ModelError::from(UNAUTHORIZED)),
            Some("admin") => Ok(()),
            Some(_) => Err(ModelError::forbidden("仅管理员可管理模型账号。")),
        }
    })
    .await
    .map_err(|_| ModelError::internal())?
}

fn require_panel(
    panel: Option<Extension<Arc<NewApiPanel>>>,
) -> Result<Arc<NewApiPanel>, ModelError> {
    panel
        .map(|Extension(p)| p)
        .ok_or_else(|| ModelError::not_found("请求的接口不存在"))
}

fn no_store_json(val: Value) -> Response {
    let mut resp = Json(val).into_response();
    resp.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

async fn get_status(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    panel: Option<Extension<Arc<NewApiPanel>>>,
) -> Result<Json<NewApiStatus>, ModelError> {
    let panel = require_panel(panel)?;
    verify_admin_session(&state, &user, &session).await?;
    let needs_load = panel
        .inner
        .lock()
        .map(|g| g.channels.is_none())
        .unwrap_or(false)
        && panel.channels.is_some();
    if needs_load {
        if panel.auto_sync_enabled() {
            panel.sync(&state).await?;
        } else {
            let _lock = panel.sync_lock.lock().await;
            verify_admin_session(&state, &user, &session).await?;
            if let Some(ref mgr) = panel.channels {
                match mgr.list(&state).await {
                    Ok(chs) => {
                        if let Ok(mut g) = panel.inner.lock() {
                            g.channels = Some(chs);
                        }
                    }
                    Err(_) => {
                        if let Ok(mut g) = panel.inner.lock() {
                            g.error = Some("渠道列表暂不可用，请检查网关。".into());
                        }
                    }
                }
            }
        }
    }
    verify_admin_session(&state, &user, &session).await?;
    Ok(Json(panel.status()?))
}

async fn post_sync(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    panel: Option<Extension<Arc<NewApiPanel>>>,
) -> Result<Json<NewApiStatus>, ModelError> {
    let panel = require_panel(panel)?;
    verify_admin_session(&state, &user, &session).await?;
    panel.sync(&state).await?;
    verify_admin_session(&state, &user, &session).await?;
    Ok(Json(panel.status()?))
}

async fn post_upstream_models(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    panel: Option<Extension<Arc<NewApiPanel>>>,
    body: Bytes,
) -> Result<Response, ModelError> {
    let panel = require_panel(panel)?;
    verify_admin_session(&state, &user, &session).await?;
    let Some(ref mgr) = panel.channels else {
        return Err(ModelError::forbidden("尚未配置渠道管理权限。"));
    };
    let input: UpstreamQueryInput = serde_json::from_slice(&body)
        .map_err(|_| ModelError::bad_request("请核对渠道地址和密钥。"))?;
    let models = mgr.upstream_models(&state, &input).await?;
    verify_admin_session(&state, &user, &session).await?;
    Ok(no_store_json(json!({ "models": models })))
}

fn check_catalog_model(panel: &NewApiPanel, model: &str) -> Result<(), ModelError> {
    if matches!(model, "__proto__" | "constructor" | "prototype" | "")
        || !panel
            .catalog
            .snapshot()?
            .models
            .iter()
            .any(|m| m.id == model)
    {
        return Err(ModelError::conflict("模型已不可用，请刷新列表。"));
    }
    Ok(())
}

async fn get_price(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    panel: Option<Extension<Arc<NewApiPanel>>>,
    RawQuery(query): RawQuery,
) -> Result<Response, ModelError> {
    let panel = require_panel(panel)?;
    verify_admin_session(&state, &user, &session).await?;
    let Some(ref prices) = panel.prices else {
        return Err(ModelError::forbidden("尚未配置网关定价权限。"));
    };
    let model = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "model")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default();
    check_catalog_model(&panel, &model)?;
    let price_usd = prices.current(&model).await?;
    verify_admin_session(&state, &user, &session).await?;
    Ok(no_store_json(json!({ "priceUsd": price_usd })))
}

async fn post_price(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    panel: Option<Extension<Arc<NewApiPanel>>>,
    body: Bytes,
) -> Result<Json<NewApiStatus>, ModelError> {
    let panel = require_panel(panel)?;
    verify_admin_session(&state, &user, &session).await?;
    let Some(ref prices) = panel.prices else {
        return Err(ModelError::forbidden("尚未配置网关定价权限。"));
    };
    let input: PriceChangeInput = serde_json::from_slice(&body)
        .map_err(|_| ModelError::bad_request("请核对模型和单次价格。"))?;
    {
        let _lock = panel.sync_lock.lock().await;
        verify_admin_session(&state, &user, &session).await?;
        check_catalog_model(&panel, &input.model)?;
        prices.save(&input).await?;
        panel.refresh_locked(&state).await?;
    }
    verify_admin_session(&state, &user, &session).await?;
    Ok(Json(panel.status()?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NewApiSettingsInput {
    auto_sync: Option<bool>,
    default_model: Option<String>,
}

async fn post_settings(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    panel: Option<Extension<Arc<NewApiPanel>>>,
    body: Bytes,
) -> Result<Json<NewApiStatus>, ModelError> {
    let panel = require_panel(panel)?;
    verify_admin_session(&state, &user, &session).await?;
    let input: NewApiSettingsInput =
        serde_json::from_slice(&body).map_err(|_| ModelError::bad_request("请核对同步设置。"))?;
    if let Some(ref def) = input.default_model
        && (def.is_empty() || def.len() > 256)
    {
        return Err(ModelError::bad_request("请核对同步设置。"));
    }
    {
        let _lock = panel.sync_lock.lock().await;
        verify_admin_session(&state, &user, &session).await?;
        let (models, prev_auto, prev_pref, last_sync) = {
            let guard = panel.inner.lock().map_err(|_| ModelError::internal())?;
            let models = guard.discovered.clone().unwrap_or_else(|| {
                panel
                    .catalog
                    .snapshot()
                    .map(|c| {
                        c.models
                            .into_iter()
                            .map(|m| GatewayModel {
                                id: m.id,
                                api: m.api,
                                cost: m.cost,
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            });
            (
                models,
                guard.auto_sync,
                guard.preferred.clone(),
                guard.last_sync_at,
            )
        };
        if let Some(ref def) = input.default_model
            && !models.iter().any(|m| m.id == *def)
        {
            return Err(ModelError::conflict("模型已不可用，请刷新列表。"));
        }
        let next_auto = input.auto_sync.unwrap_or(prev_auto);
        let run_now = next_auto && !prev_auto;
        let next_pref = input.default_model.or(prev_pref);
        panel.commit_catalog(&state, models, next_pref, next_auto, last_sync, false)?;
        if run_now {
            panel.refresh_locked(&state).await?;
        }
    }
    verify_admin_session(&state, &user, &session).await?;
    Ok(Json(panel.status()?))
}

async fn post_channels(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    panel: Option<Extension<Arc<NewApiPanel>>>,
    body: Bytes,
) -> Result<Json<NewApiStatus>, ModelError> {
    let panel = require_panel(panel)?;
    verify_admin_session(&state, &user, &session).await?;
    let Some(ref mgr) = panel.channels else {
        return Err(ModelError::forbidden("尚未配置渠道管理权限。"));
    };
    let input: ChannelEditInput = serde_json::from_slice(&body)
        .map_err(|_| ModelError::bad_request("请核对渠道名称、地址、模型和密钥。"))?;
    {
        let _lock = panel.sync_lock.lock().await;
        verify_admin_session(&state, &user, &session).await?;
        mgr.save(&state, input).await?;
        panel.refresh_locked(&state).await?;
    }
    verify_admin_session(&state, &user, &session).await?;
    Ok(Json(panel.status()?))
}

pub(crate) fn routes() -> Router<Snapshot> {
    Router::new()
        .route("/api/admin/new-api", get(get_status))
        .route("/api/admin/new-api/sync", post(post_sync))
        .route(
            "/api/admin/new-api/upstream-models",
            post(post_upstream_models),
        )
        .route("/api/admin/new-api/price", get(get_price).post(post_price))
        .route("/api/admin/new-api/settings", post(post_settings))
        .route("/api/admin/new-api/channels", post(post_channels))
        .layer(DefaultBodyLimit::max(PANEL_BODY_LIMIT))
}
