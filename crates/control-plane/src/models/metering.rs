//! Model catalog loading, admission reservation, usage settlement, unknown-cost reconciliation,
//! Beijing UTC+8 daily & UTC monthly limits, micro-USD arithmetic, and `LiveCatalogProvider`.
//! Exact parity with `packages/model-gateway/{catalog,accounts,meter,settlement,discovery}.ts`.
use std::{
    collections::{HashMap, HashSet},
    env,
    sync::{Arc, RwLock},
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::DateTime;
use reqwest::Url;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    ApiError, INTERNAL_ERROR,
    membership::{
        self, CatalogModel as MembershipCatalogModel, CatalogProvider, DailyUsage,
        ModelCatalog as MembershipModelCatalog, Plan, day_start,
    },
};

pub const REASONING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
pub const MODEL_APIS: [&str; 3] = [
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
];
pub const MODEL_INPUT_MODALITIES: [&str; 2] = ["text", "image"];
const DAY_MS: i64 = 86_400_000;
const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

pub fn default_input_modalities() -> Vec<String> {
    vec!["text".into()]
}

pub fn normalize_input_modalities(raw: Option<&[String]>) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(items) = raw {
        for item in items {
            let lower = item.trim().to_ascii_lowercase();
            if MODEL_INPUT_MODALITIES.contains(&lower.as_str()) && !out.contains(&lower) {
                out.push(lower);
            }
        }
    }
    if out.is_empty() {
        default_input_modalities()
    } else {
        out
    }
}

fn default_vision_for_model(short_lower: &str) -> bool {
    if matches!(
        short_lower,
        "glm-5.3-flash" | "glm-5.4" | "glm-4.6v" | "glm-4.5v" | "glm-4v"
    ) {
        return true;
    }
    if short_lower == "glm-5.3" {
        return false;
    }
    short_lower.starts_with("gpt-4o")
        || short_lower.starts_with("gpt-4.1")
        || short_lower.starts_with("gpt-4.5")
        || short_lower.starts_with("gpt-5")
        || short_lower.starts_with("gpt-4-vision")
        || short_lower.starts_with("gpt-4-turbo")
        || short_lower.starts_with("o3")
        || short_lower.starts_with("o4-")
        || short_lower.starts_with("claude-3")
        || short_lower.starts_with("claude-4")
        || short_lower.starts_with("claude-sonnet-4")
        || short_lower.starts_with("claude-opus-4")
        || short_lower.starts_with("claude-haiku-4")
        || short_lower.starts_with("gemini-")
        || short_lower.contains("-vl")
        || short_lower.contains("vision")
        || short_lower.contains("pixtral")
        || short_lower.contains("internvl")
        || short_lower.contains("minicpm-v")
}

// ============================================================================
// Errors
// ============================================================================

#[derive(Clone, Debug)]
pub struct ModelError {
    pub code: &'static str,
    pub message: String,
    pub status: StatusCode,
}

impl ModelError {
    pub fn new(code: &'static str, message: impl Into<String>, status: StatusCode) -> Self {
        Self {
            code,
            message: message.into(),
            status,
        }
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new("bad_request", message, StatusCode::BAD_REQUEST)
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new("forbidden", message, StatusCode::FORBIDDEN)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("not_found", message, StatusCode::NOT_FOUND)
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new("conflict", message, StatusCode::CONFLICT)
    }

    pub fn unavailable() -> Self {
        Self::new(
            "gateway_unavailable",
            "模型网关暂不可用，请联系管理员。",
            StatusCode::SERVICE_UNAVAILABLE,
        )
    }

    pub fn denied() -> Self {
        Self::new(
            "model_not_allowed",
            "当前账号无权使用该模型或思考强度。",
            StatusCode::FORBIDDEN,
        )
    }

    pub fn pending_charge() -> Self {
        Self::new(
            "settlement_unknown",
            "费用待核对，请联系管理员核实上游回执。",
            StatusCode::CONFLICT,
        )
    }

    pub fn missing_result() -> Self {
        Self::new(
            "model_error",
            "模型调用已计费，结果缺失，投递状态待核对。",
            StatusCode::CONFLICT,
        )
    }

    pub fn insufficient(daily: bool) -> Self {
        if daily {
            Self::new(
                "quota_exhausted",
                "今日剩余额度不足，请缩小请求或在北京时间零点重置后重试。",
                StatusCode::TOO_MANY_REQUESTS,
            )
        } else {
            Self::new(
                "quota_exhausted",
                "本月剩余额度不足，请缩小请求或联系管理员补充额度。",
                StatusCode::TOO_MANY_REQUESTS,
            )
        }
    }

    pub fn internal() -> Self {
        Self::new("internal_error", INTERNAL_ERROR.1, INTERNAL_ERROR.0)
    }
}

impl From<ApiError> for ModelError {
    fn from(err: ApiError) -> Self {
        let code = match err.0 {
            StatusCode::UNAUTHORIZED => "unauthorized",
            StatusCode::FORBIDDEN => "forbidden",
            StatusCode::NOT_FOUND => "not_found",
            StatusCode::CONFLICT => "conflict",
            StatusCode::TOO_MANY_REQUESTS => "rate_limited",
            StatusCode::BAD_REQUEST => "bad_request",
            StatusCode::SERVICE_UNAVAILABLE => "unavailable",
            _ => "internal_error",
        };
        Self::new(code, err.1, err.0)
    }
}

impl From<rusqlite::Error> for ModelError {
    fn from(_: rusqlite::Error) -> Self {
        Self::internal()
    }
}

impl IntoResponse for ModelError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

impl std::fmt::Display for ModelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} ({}): {}",
            self.code,
            self.status.as_u16(),
            self.message
        )
    }
}

impl std::error::Error for ModelError {}

// ============================================================================
// Catalog Types & Env Configuration
// ============================================================================

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCost {
    pub input: f64,
    pub output: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_per_unit: Option<i64>,
}

impl ModelCost {
    /// USD per million tokens == microdollars per token. Reserve for the most expensive input class.
    pub fn max_input_price(&self) -> f64 {
        self.input
            .max(self.cache_read.unwrap_or(0.0))
            .max(self.cache_write.unwrap_or(0.0))
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCompat {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_reasoning_effort: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force_adaptive_thinking: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens_field: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicModelOption {
    pub id: String,
    pub label: String,
    pub context_window: u64,
    pub levels: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub id: String,
    pub label: String,
    pub context_window: u64,
    pub levels: Vec<String>,
    pub api: String,
    #[serde(default = "default_input_modalities", alias = "inputModalities")]
    pub input: Vec<String>,
    pub max_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uses_default_max_tokens: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_quota: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level_map: Option<HashMap<String, Option<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compat: Option<ModelCompat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<ModelCost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_version: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
}

impl CatalogModel {
    pub fn supports_image(&self) -> bool {
        self.input.iter().any(|m| m.eq_ignore_ascii_case("image"))
    }

    pub fn public_option(&self) -> PublicModelOption {
        PublicModelOption {
            id: self.id.clone(),
            label: self.label.clone(),
            context_window: self.context_window,
            levels: self.levels.clone(),
        }
    }

    pub fn to_membership_model(&self) -> MembershipCatalogModel {
        MembershipCatalogModel {
            id: self.id.clone(),
            label: self.label.clone(),
            context_window: self.context_window,
            levels: self.levels.clone(),
            priced: self.cost.is_some(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct Catalog {
    pub mode: String,
    pub models: Vec<CatalogModel>,
    pub api_key: Option<String>,
    pub channel_keys: HashMap<String, String>,
    pub disable_thinking: Option<String>,
}

impl Catalog {
    pub fn direct_key(&self, model: &CatalogModel) -> Option<&str> {
        if let Some(ref cid) = model.channel_id {
            self.channel_keys.get(cid).map(String::as_str)
        } else {
            self.api_key.as_deref()
        }
    }

    pub fn find_model(&self, id: &str) -> Option<&CatalogModel> {
        self.models.iter().find(|m| m.id == id)
    }

    pub fn to_membership_catalog(&self) -> MembershipModelCatalog {
        MembershipModelCatalog {
            mode: self.mode.clone(),
            models: self
                .models
                .iter()
                .map(CatalogModel::to_membership_model)
                .collect(),
        }
    }

    pub fn plan_model_ids(&self) -> Vec<String> {
        self.models
            .iter()
            .filter(|m| self.mode != "new-api" || m.cost.is_some())
            .map(|m| m.id.clone())
            .collect()
    }
}

/// Environment snapshot for catalog & gateway configuration (deterministic in tests, zero global mutation).
#[derive(Clone, Debug, Default)]
pub struct ModelEnvConfig {
    pub model_gateway: Option<String>,
    pub model_provider: Option<String>,
    pub model_id: Option<String>,
    pub model_catalog: Option<String>,
    pub model_base_url: Option<String>,
    pub model_api_key: Option<String>,
    pub model_disable_thinking: Option<String>,
    pub node_env: Option<String>,
    pub new_api_url: Option<String>,
    pub new_api_admin_token: Option<String>,
    pub new_api_channel_token: Option<String>,
    pub new_api_pricing_token: Option<String>,
    pub new_api_encryption_key: Option<String>,
    pub new_api_previous_encryption_key: Option<String>,
    pub new_api_min_quota: Option<String>,
    pub new_api_auto_sync: Option<String>,
    pub new_api_console_url: Option<String>,
}

impl ModelEnvConfig {
    pub fn from_env() -> Self {
        let get = |k: &str| env::var(k).ok();
        Self {
            model_gateway: get("MODEL_GATEWAY"),
            model_provider: get("MODEL_PROVIDER"),
            model_id: get("MODEL_ID"),
            model_catalog: get("MODEL_CATALOG"),
            model_base_url: get("MODEL_BASE_URL"),
            model_api_key: get("MODEL_API_KEY"),
            model_disable_thinking: get("MODEL_DISABLE_THINKING"),
            node_env: get("NODE_ENV"),
            new_api_url: get("NEW_API_URL"),
            new_api_admin_token: get("NEW_API_ADMIN_TOKEN"),
            new_api_channel_token: get("NEW_API_CHANNEL_TOKEN"),
            new_api_pricing_token: get("NEW_API_PRICING_TOKEN"),
            new_api_encryption_key: get("NEW_API_ENCRYPTION_KEY"),
            new_api_previous_encryption_key: get("NEW_API_PREVIOUS_ENCRYPTION_KEY"),
            new_api_min_quota: get("NEW_API_MIN_QUOTA"),
            new_api_auto_sync: get("NEW_API_AUTO_SYNC"),
            new_api_console_url: get("NEW_API_CONSOLE_URL"),
        }
    }

    pub fn mock_default() -> Self {
        Self {
            model_gateway: Some("mock".into()),
            ..Default::default()
        }
    }

    pub fn new_api_origin(&self) -> Option<String> {
        if self.model_gateway.as_deref().map(str::trim) != Some("new-api") {
            return None;
        }
        let raw = self
            .new_api_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("http://new-api:3000");
        let url = Url::parse(raw).ok()?;
        let host = url.host_str()?;
        let local = matches!(
            host,
            "new-api" | "127.0.0.1" | "[::1]" | "::1" | "localhost"
        );
        if url.scheme() != "https" && !(url.scheme() == "http" && local) {
            return None;
        }
        if !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return None;
        }
        let origin = url.origin().ascii_serialization();
        let trimmed = url.path().trim_end_matches('/');
        let prefix = trimmed.strip_suffix("/v1").unwrap_or(trimmed);
        if !prefix.is_empty()
            && !prefix.split('/').skip(1).all(|seg| {
                !seg.is_empty()
                    && seg.bytes().all(|b| {
                        b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'-')
                    })
            })
        {
            return None;
        }
        Some(format!("{origin}{prefix}"))
    }
}

pub fn endpoint(anthropic: bool, configured: &str) -> Result<String, ModelError> {
    let invalid = || {
        ModelError::new(
            "invalid_endpoint",
            "模型服务地址配置有误，请联系管理员。",
            StatusCode::SERVICE_UNAVAILABLE,
        )
    };
    let mut url = Url::parse(configured).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    if !anthropic && url.path() == "/" {
        url.set_path("/v1");
    }
    let base = url.as_str().trim_end_matches('/');
    let final_url = if anthropic {
        base.strip_suffix("/v1").unwrap_or(base)
    } else {
        base
    };
    Ok(final_url.to_owned())
}

pub fn minimum_quota(env: &ModelEnvConfig) -> Result<i64, ModelError> {
    let value = env
        .new_api_min_quota
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("1");
    if !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ModelError::new(
            "invalid_config",
            "模型网关最低额度配置有误。",
            StatusCode::SERVICE_UNAVAILABLE,
        ));
    }
    let quota: i64 = value.parse().map_err(|_| {
        ModelError::new(
            "invalid_config",
            "模型网关最低额度配置有误。",
            StatusCode::SERVICE_UNAVAILABLE,
        )
    })?;
    if quota <= 0 || quota > MAX_SAFE_INT {
        return Err(ModelError::new(
            "invalid_config",
            "模型网关最低额度配置有误。",
            StatusCode::SERVICE_UNAVAILABLE,
        ));
    }
    Ok(quota)
}

fn is_valid_catalog_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && !id.contains("://")
        && !id
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '?' | '#' | '\\'))
}

fn zai_default_thinking_map(short_lower: &str) -> Option<HashMap<String, Option<String>>> {
    // Built-in ZAI GLM models supported by pi-ai (glm-5.3, glm-5.3-flash, glm-5.4, glm-4.5/4.6/4.7)
    if matches!(
        short_lower,
        "glm-5.3"
            | "glm-5.3-flash"
            | "glm-5.4"
            | "glm-4.7"
            | "glm-4.6"
            | "glm-4.5"
            | "glm-4.5-air"
            | "glm-4.5-flash"
    ) {
        let mut map = HashMap::new();
        map.insert("low".into(), Some("low".into()));
        map.insert("medium".into(), Some("medium".into()));
        map.insert("high".into(), Some("high".into()));
        if short_lower == "glm-5.3-flash" {
            map.insert("off".into(), Some("none".into()));
        }
        Some(map)
    } else {
        None
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCatalogEntry {
    id: String,
    label: Option<String>,
    name: Option<String>,
    context_window: Option<u64>,
    max_tokens: Option<u64>,
    uses_default_max_tokens: Option<bool>,
    min_quota: Option<i64>,
    cost: Option<ModelCost>,
    levels: Option<Vec<String>>,
    reasoning: Option<bool>,
    thinking_level_map: Option<HashMap<String, Option<String>>>,
    api: Option<String>,
    #[serde(default, alias = "inputModalities")]
    input: Option<Vec<String>>,
    vision: Option<bool>,
    base_url: Option<String>,
    compat: Option<ModelCompat>,
}

/// Load & normalize model catalog from `ModelEnvConfig` (matches `packages/model-gateway/catalog.ts`).
pub fn load_catalog(env: &ModelEnvConfig) -> Result<Catalog, ModelError> {
    let invalid = || {
        ModelError::new(
            "invalid_catalog",
            "模型目录配置有误，请联系管理员。",
            StatusCode::SERVICE_UNAVAILABLE,
        )
    };

    let provider = env
        .model_provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("openai");
    let default_id = env
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let raw_catalog = env
        .model_catalog
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mode = env
        .model_gateway
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if (provider == "development" || (default_id.is_none() && raw_catalog.is_none()))
                && env.node_env.as_deref() != Some("production")
            {
                "mock".into()
            } else {
                "direct".into()
            }
        });

    if mode == "mock" {
        return Ok(Catalog {
            mode,
            models: vec![CatalogModel {
                id: "faux-1".into(),
                label: "开发回显".into(),
                levels: vec!["off".into()],
                api: "openai-completions".into(),
                input: vec!["text".into(), "image".into()],
                context_window: 128_000,
                max_tokens: 16_384,
                uses_default_max_tokens: Some(false),
                min_quota: None,
                base_url: None,
                thinking_level_map: None,
                compat: None,
                cost: None,
                channel_id: None,
                channel_name: None,
                channel_version: None,
                upstream: None,
            }],
            api_key: None,
            channel_keys: HashMap::new(),
            disable_thinking: env.model_disable_thinking.clone(),
        });
    }

    if mode != "direct" && mode != "new-api" {
        return Err(invalid());
    }
    if provider != "openai" && provider != "anthropic" {
        return Err(invalid());
    }

    let floor = if mode == "new-api" {
        minimum_quota(env)?
    } else {
        1
    };

    let entries: Vec<Value> = if let Some(raw) = raw_catalog {
        let val: Value = serde_json::from_str(raw).map_err(|_| invalid())?;
        val.as_array().cloned().ok_or_else(invalid)?
    } else if let Some(id) = default_id {
        vec![json!({ "id": id })]
    } else {
        Vec::new()
    };

    let api_key = if mode == "direct" {
        env.model_api_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    } else {
        None
    };

    let mut models = Vec::with_capacity(entries.len());
    let mut ids = HashSet::new();

    for value in entries {
        let mut item: RawCatalogEntry = serde_json::from_value(value).map_err(|_| invalid())?;
        if !is_valid_catalog_id(&item.id) {
            return Err(invalid());
        }
        if mode == "new-api" && item.id.contains(',') {
            return Err(invalid());
        }
        if !ids.insert(item.id.clone()) {
            return Err(invalid());
        }
        if api_key.as_deref() == Some(item.id.as_str()) {
            return Err(invalid());
        }
        if let Some(ref c) = item.cost
            && (c.input < 0.0
                || c.output < 0.0
                || c.cache_read.is_some_and(|v| v < 0.0)
                || c.cache_write.is_some_and(|v| v < 0.0)
                || c.request_usd.is_some_and(|v| v < 0.0)
                || c.quota_per_unit.is_some_and(|v| v <= 0))
        {
            return Err(invalid());
        }
        if let Some(ref lvls) = item.levels
            && (lvls.is_empty() || lvls.iter().any(|l| !REASONING_LEVELS.contains(&l.as_str())))
        {
            return Err(invalid());
        }
        if let Some(cw) = item.context_window
            && cw == 0
        {
            return Err(invalid());
        }
        if let Some(mt) = item.max_tokens
            && mt == 0
        {
            return Err(invalid());
        }

        let api = item.api.unwrap_or_else(|| {
            if provider == "anthropic" {
                "anthropic-messages".into()
            } else {
                "openai-completions".into()
            }
        });
        if !MODEL_APIS.contains(&api.as_str()) {
            return Err(invalid());
        }

        let short_lower = item
            .id
            .rsplit('/')
            .next()
            .unwrap_or(&item.id)
            .to_lowercase();
        if api == "openai-completions"
            && item.levels.is_none()
            && item.reasoning != Some(false)
            && item
                .compat
                .as_ref()
                .and_then(|c| c.supports_reasoning_effort)
                != Some(false)
            && let Some(mut glm_map) = zai_default_thinking_map(&short_lower)
        {
            item.reasoning = Some(true);
            if let Some(explicit) = item.thinking_level_map.take() {
                for (k, v) in explicit {
                    glm_map.insert(k, v);
                }
            }
            item.thinking_level_map = Some(glm_map);
        }

        let anthropic = api == "anthropic-messages";
        let url_str = item
            .base_url
            .as_deref()
            .filter(|s| !s.is_empty())
            .or_else(|| {
                env.model_base_url
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or(if anthropic {
                "https://api.anthropic.com"
            } else {
                "https://api.openai.com/v1"
            });
        let base_url = if mode == "direct" {
            Some(endpoint(anthropic, url_str)?)
        } else {
            None
        };

        let mut supported: Vec<String> = Vec::new();
        for &level in &REASONING_LEVELS {
            if let Some(ref lvls) = item.levels
                && !lvls.iter().any(|l| l == level)
            {
                continue;
            }
            if let Some(ref map) = item.thinking_level_map
                && matches!(map.get(level), Some(None))
            {
                continue;
            }
            if level == "off" {
                supported.push(level.into());
                continue;
            }
            if item.reasoning == Some(false)
                || (item.reasoning != Some(true) && item.levels.is_none())
            {
                continue;
            }
            if item.levels.is_none()
                && matches!(level, "minimal" | "xhigh" | "max")
                && !item
                    .thinking_level_map
                    .as_ref()
                    .and_then(|m| m.get(level))
                    .is_some_and(Option::is_some)
            {
                continue;
            }
            if api == "openai-completions"
                && item
                    .compat
                    .as_ref()
                    .and_then(|c| c.supports_reasoning_effort)
                    == Some(false)
            {
                continue;
            }
            supported.push(level.into());
        }
        if supported.is_empty() {
            continue;
        }

        for ext in ["xhigh", "max"] {
            if supported.iter().any(|l| l == ext) {
                let map = item.thinking_level_map.get_or_insert_with(HashMap::new);
                map.entry(ext.into()).or_insert_with(|| Some(ext.into()));
            }
        }

        let raw_label = item
            .label
            .filter(|s| !s.is_empty())
            .or_else(|| item.name.filter(|s| !s.is_empty()))
            .unwrap_or_else(|| item.id.clone());
        let label = if raw_label.contains("://") || api_key.as_deref() == Some(raw_label.as_str()) {
            item.id.clone()
        } else {
            raw_label
        };

        let default_max_tokens: u64 = if supported.iter().any(|l| l != "off") {
            32_768
        } else {
            2_048
        };
        let max_tokens = item.max_tokens.unwrap_or(default_max_tokens);
        let uses_default_max_tokens = item.max_tokens.is_none()
            || (item.uses_default_max_tokens == Some(true) && max_tokens == default_max_tokens);

        let input = if let Some(ref raw_input) = item.input {
            normalize_input_modalities(Some(raw_input))
        } else if item.vision == Some(true) {
            vec!["text".into(), "image".into()]
        } else if item.vision == Some(false) {
            default_input_modalities()
        } else if default_vision_for_model(&short_lower) {
            vec!["text".into(), "image".into()]
        } else {
            default_input_modalities()
        };

        let model = CatalogModel {
            id: item.id.clone(),
            label,
            api,
            input,
            base_url,
            levels: supported,
            context_window: item.context_window.unwrap_or(32_768),
            min_quota: (mode == "new-api").then(|| floor.max(item.min_quota.unwrap_or(1))),
            max_tokens,
            uses_default_max_tokens: Some(uses_default_max_tokens),
            thinking_level_map: item.thinking_level_map,
            compat: item.compat,
            cost: item.cost,
            channel_id: None,
            channel_name: None,
            channel_version: None,
            upstream: None,
        };
        if default_id == Some(item.id.as_str()) {
            models.insert(0, model);
        } else {
            models.push(model);
        }
    }

    if let Some(def) = default_id
        && !models.iter().any(|m| m.id == def)
    {
        return Err(invalid());
    }

    Ok(Catalog {
        mode,
        models,
        api_key,
        channel_keys: HashMap::new(),
        disable_thinking: env.model_disable_thinking.clone(),
    })
}

/// Filters out non-chat specialized model IDs matching `packages/model-gateway/discovery.ts`.
pub fn is_chat_model_id(id: &str) -> bool {
    if id.is_empty()
        || id.len() > 256
        || id.contains("://")
        || id
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, ',' | '?' | '#' | '\\'))
    {
        return false;
    }
    let lower = id.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(['-', '.', '_', '/'])
        .filter(|t| !t.is_empty())
        .collect();
    for (idx, &tok) in tokens.iter().enumerate() {
        if matches!(
            tok,
            "embedding"
                | "embeddings"
                | "rerank"
                | "reranker"
                | "whisper"
                | "tts"
                | "image"
                | "images"
                | "moderation"
                | "transcribe"
                | "sora"
                | "realtime"
        ) {
            return false;
        }
        if tok == "dall" && tokens.get(idx + 1) == Some(&"e") {
            return false;
        }
    }
    true
}

// ============================================================================
// Settlement & Micro-USD Math
// ============================================================================

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// UTC `YYYY-MM` period string matching `new Date(at).toISOString().slice(0, 7)`.
pub fn period_utc(at_ms: i64) -> String {
    let dt = DateTime::from_timestamp_millis(at_ms).unwrap_or_default();
    dt.format("%Y-%m").to_string()
}

pub fn sha256_base64url(data: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(data))
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// Matches `logicalRun(runId)` in `packages/model-gateway/settlement.ts`.
pub fn logical_run(run_id: &str) -> &str {
    if !run_id.starts_with("plan:") {
        return run_id;
    }
    let Some((prefix, digits)) = run_id.rsplit_once(':') else {
        return run_id;
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return run_id;
    }
    if let Some(base) = prefix
        .strip_suffix(":retry")
        .or_else(|| prefix.strip_suffix(":refresh"))
    {
        base
    } else {
        run_id
    }
}

/// Matches `logicalCall(runId, subject, turn)` in `packages/model-gateway/settlement.ts`.
pub fn logical_call(run_id: &str, subject: &str, turn: &str) -> String {
    let payload = serde_json::to_vec(&[subject, logical_run(run_id), turn])
        .expect("serializing string slice never fails");
    sha256_base64url(&payload)
}

/// Matches `billedMicros(amount, unit)` in `packages/model-gateway/settlement.ts`.
pub fn billed_micros(amount: f64, unit: Option<i64>) -> i64 {
    let Some(unit) = unit.filter(|&u| u > 0) else {
        return amount.ceil() as i64;
    };
    if amount == 0.0 {
        return 0;
    }
    let raw = amount * (unit as f64) / 1_000_000.0;
    // JS Math.round(x) == floor(x + 0.5)
    let quota = ((raw + 0.5).floor() as i64).max(1);
    ((quota as f64) * 1_000_000.0 / (unit as f64)).ceil() as i64
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawUsage {
    pub input: i64,
    pub output: i64,
    #[serde(default)]
    pub cache_read: i64,
    #[serde(default)]
    pub cache_write: i64,
    #[serde(default)]
    pub total_tokens: i64,
    #[serde(default)]
    pub provider_cost_usd: Option<f64>,
    #[serde(default)]
    pub cost_from_provider: bool,
}

/// Matches `charge(pricing, usage)` in `packages/model-gateway/settlement.ts`.
pub fn charge_micros(pricing_json: Option<&str>, usage: &RawUsage) -> Option<i64> {
    if usage.cost_from_provider
        && let Some(total_usd) = usage.provider_cost_usd
    {
        let actual = (total_usd * 1_000_000.0).ceil() as i64;
        if (0..=MAX_SAFE_INT).contains(&actual) {
            return Some(actual);
        }
    }
    let pricing = pricing_json?;
    let cost: ModelCost = serde_json::from_str(pricing).ok()?;
    let amount = cost.request_usd.unwrap_or(0.0) * 1_000_000.0
        + cost.input * (usage.input as f64)
        + cost.output * (usage.output as f64)
        + cost.cache_read.unwrap_or(cost.input) * (usage.cache_read as f64)
        + cost.cache_write.unwrap_or(cost.input) * (usage.cache_write as f64);
    Some(billed_micros(amount, cost.quota_per_unit))
}

// ============================================================================
// Account Policies, Totals, Reservations & Reconciliation
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubjectKind {
    User,
    Community,
    Operations,
}

impl SubjectKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Community => "community",
            Self::Operations => "operations",
        }
    }
}

#[derive(Clone, Debug)]
pub struct BillingSubject {
    pub id: String,
    pub kind: SubjectKind,
    pub role: Option<String>,
}

impl BillingSubject {
    pub fn user(id: impl Into<String>, role: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            kind: SubjectKind::User,
            role: Some(role.into()),
        }
    }

    pub fn community() -> Self {
        Self {
            id: "community".into(),
            kind: SubjectKind::Community,
            role: None,
        }
    }

    pub fn operations() -> Self {
        Self {
            id: "operations".into(),
            kind: SubjectKind::Operations,
            role: None,
        }
    }

    pub fn new_api_key(&self) -> String {
        serde_json::to_string(&[self.kind.as_str(), self.id.as_str()])
            .expect("subject serialization never fails")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountPolicyData {
    pub enabled: bool,
    pub allowed_models: Vec<String>,
    pub monthly_tokens: Option<i64>,
    #[serde(default)]
    pub monthly_budget_micros: Option<i64>,
    pub version: i64,
}

#[derive(Clone, Debug)]
pub struct EffectivePolicy {
    pub policy: AccountPolicyData,
    pub plan: Option<Plan>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowTotals {
    pub used_tokens: i64,
    pub reserved_tokens: i64,
    pub used_micros: i64,
    pub reserved_micros: i64,
    pub unpriced_calls: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingModelCall {
    pub attempt_id: String,
    pub call_id: String,
    pub subject: String,
    pub started_at: i64,
    pub mode: Option<String>,
    pub channel: Option<String>,
    pub upstream: Option<String>,
    pub api: Option<String>,
    pub reserved: i64,
    pub reserved_micros: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<ModelCost>,
    pub has_result: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reservation {
    pub id: i64,
    pub attempt_id: String,
    pub max_tokens: u64,
    pub funding: Option<MemberFunding>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberFunding {
    pub day: i64,
    pub target_micros: i64,
    pub spent_micros: i64,
    pub unit: i64,
    pub allowed_models: Vec<String>,
    pub policy_snapshot: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTotals {
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub total_tokens: Option<i64>,
    pub cost_micros: Option<i64>,
    pub unknown: i64,
    pub attachments: i64,
}

/// Read effective account policy including active membership tier ceiling (`packages/model-gateway/accounts.ts`).
pub fn read_policy(
    db: &Connection,
    catalog: &Catalog,
    subject: &BillingSubject,
    at_ms: i64,
    editing: bool,
) -> Result<EffectivePolicy, ModelError> {
    let by_id: HashSet<&str> = catalog.models.iter().map(|m| m.id.as_str()).collect();
    let role = if subject.kind == SubjectKind::User {
        match subject.role.as_deref() {
            Some(r) => Some(r.to_owned()),
            None => db
                .query_row(
                    "SELECT CASE WHEN role='admin' THEN 'admin' ELSE 'user' END FROM auth_user WHERE id=?1",
                    [&subject.id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .or_else(|| Some("user".into())),
        }
    } else {
        None
    };

    let row: Option<String> = db
        .query_row(
            "SELECT policy FROM agent_policies WHERE subject=?1",
            [&subject.id],
            |row| row.get(0),
        )
        .optional()?;
    let has_row = row.is_some();
    let mut current: AccountPolicyData = match row {
        Some(raw) => serde_json::from_str(&raw).map_err(|_| ModelError::internal())?,
        None => {
            let allowed: Vec<String> = if role.as_deref() == Some("admin") {
                catalog.models.iter().map(|m| m.id.clone()).collect()
            } else {
                catalog
                    .models
                    .iter()
                    .take(1)
                    .map(|m| m.id.clone())
                    .collect()
            };
            AccountPolicyData {
                enabled: true,
                allowed_models: allowed,
                monthly_tokens: None,
                monthly_budget_micros: None,
                version: 0,
            }
        }
    };

    let plan = if role.as_deref() == Some("user") && !(editing && has_row) {
        let model_ids = catalog.plan_model_ids();
        membership::active_plan(db, &subject.id, &model_ids, at_ms)?
    } else {
        None
    };

    if let Some(ref p) = plan {
        let ceiling_set: Option<HashSet<&str>> =
            has_row.then(|| current.allowed_models.iter().map(String::as_str).collect());
        let allowed_models: Vec<String> = p
            .allowed_models
            .iter()
            .filter(|id| {
                by_id.contains(id.as_str())
                    && ceiling_set
                        .as_ref()
                        .is_none_or(|set| set.contains(id.as_str()))
            })
            .cloned()
            .collect();
        current.allowed_models = allowed_models;
        return Ok(EffectivePolicy {
            policy: current,
            plan: Some(p.clone()),
        });
    }

    current
        .allowed_models
        .retain(|id| by_id.contains(id.as_str()));
    Ok(EffectivePolicy {
        policy: current,
        plan: None,
    })
}

pub fn check_model_access(
    db: &Connection,
    catalog: &Catalog,
    subject: &BillingSubject,
    model_id: &str,
    at_ms: i64,
) -> Result<EffectivePolicy, ModelError> {
    let eff = read_policy(db, catalog, subject, at_ms, false)?;
    if !eff.policy.enabled || !eff.policy.allowed_models.iter().any(|m| m == model_id) {
        return Err(ModelError::denied());
    }
    let pending_change: bool = db
        .prepare_cached("SELECT 1 FROM agent_policy_changes WHERE subject=?1 AND result IS NULL")?
        .exists([&subject.id])?;
    if pending_change {
        return Err(ModelError::new(
            "account_not_ready",
            "模型账号变更待核对，请联系管理员。",
            StatusCode::SERVICE_UNAVAILABLE,
        ));
    }
    if let Some(ref plan) = eff.plan {
        let limit = plan.daily_tokens.or(plan.daily_budget_micros);
        if limit.is_none()
            || (plan.daily_tokens.is_some() && plan.daily_budget_micros.is_some())
            || limit.is_some_and(|n| !(0..=MAX_SAFE_INT).contains(&n))
        {
            return Err(ModelError::new(
                "account_not_ready",
                "会员每日额度配置有误，请联系管理员。",
                StatusCode::SERVICE_UNAVAILABLE,
            ));
        }
        if limit == Some(0) {
            return Err(ModelError::new(
                "quota_exhausted",
                "当前会员等级的每日模型额度为零，请联系管理员。",
                StatusCode::TOO_MANY_REQUESTS,
            ));
        }
    }
    Ok(eff)
}

pub struct ModelSelection {
    pub model: Option<CatalogModel>,
    pub reasoning: String,
    pub models: Vec<CatalogModel>,
    pub current: EffectivePolicy,
}

pub fn select_model(
    db: &Connection,
    catalog: &Catalog,
    subject: &BillingSubject,
    direct_settings_version: i64,
    at_ms: i64,
) -> Result<ModelSelection, ModelError> {
    let current = read_policy(db, catalog, subject, at_ms, false)?;
    let models: Vec<CatalogModel> = current
        .policy
        .allowed_models
        .iter()
        .filter_map(|id| catalog.find_model(id).cloned())
        .collect();
    let saved: Option<(String, String)> = if subject.kind == SubjectKind::User {
        db.query_row(
            "SELECT model, reasoning FROM agent_preferences WHERE userId=?1",
            [&subject.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
    } else {
        None
    };

    let model = saved
        .as_ref()
        .and_then(|(mid, _)| models.iter().find(|m| m.id == *mid).cloned())
        .or_else(|| {
            if catalog.mode == "new-api" || direct_settings_version > 0 {
                catalog
                    .models
                    .first()
                    .and_then(|first| models.iter().find(|m| m.id == first.id).cloned())
            } else {
                None
            }
        })
        .or_else(|| models.first().cloned());

    let reasoning = match (&model, &saved) {
        (Some(m), Some((saved_model, saved_r)))
            if m.id == *saved_model && m.levels.iter().any(|l| l == saved_r) =>
        {
            saved_r.clone()
        }
        (Some(m), _) => m
            .levels
            .first()
            .cloned()
            .unwrap_or_else(|| "off".to_owned()),
        (None, _) => "off".to_owned(),
    };

    Ok(ModelSelection {
        model,
        reasoning,
        models,
        current,
    })
}

pub fn window_totals_monthly(
    db: &Connection,
    subject_id: &str,
    month: &str,
) -> Result<WindowTotals, ModelError> {
    let row = db.query_row(
        "SELECT coalesce(sum(totalTokens),0), coalesce(sum(reserved),0),
                coalesce(sum(costMicros),0), coalesce(sum(reservedMicros),0),
                count(*) FILTER (WHERE (state='settled' AND costMicros IS NULL)
                    OR (state IN ('reserved','unknown') AND pricing IS NULL))
         FROM agent_model_calls WHERE subject=?1 AND period=?2",
        params![subject_id, month],
        |row| {
            Ok(WindowTotals {
                used_tokens: row.get(0)?,
                reserved_tokens: row.get(1)?,
                used_micros: row.get(2)?,
                reserved_micros: row.get(3)?,
                unpriced_calls: row.get(4)?,
            })
        },
    )?;
    Ok(row)
}

pub fn window_totals_daily(
    db: &Connection,
    subject_id: &str,
    day_start_ms: i64,
) -> Result<WindowTotals, ModelError> {
    let row = db.query_row(
        "SELECT coalesce(sum(totalTokens),0), coalesce(sum(reserved),0),
                coalesce(sum(costMicros),0), coalesce(sum(reservedMicros),0),
                count(*) FILTER (WHERE (state='settled' AND costMicros IS NULL)
                    OR (state IN ('reserved','unknown') AND pricing IS NULL))
         FROM agent_model_calls WHERE subject=?1 AND startedAt>=?2 AND startedAt<?3",
        params![subject_id, day_start_ms, day_start_ms + DAY_MS],
        |row| {
            Ok(WindowTotals {
                used_tokens: row.get(0)?,
                reserved_tokens: row.get(1)?,
                used_micros: row.get(2)?,
                reserved_micros: row.get(3)?,
                unpriced_calls: row.get(4)?,
            })
        },
    )?;
    Ok(row)
}

pub fn daily_usage(db: &Connection, user_id: &str, at_ms: i64) -> Result<DailyUsage, ModelError> {
    let start = day_start(at_ms);
    let t = window_totals_daily(db, user_id, start)?;
    Ok(DailyUsage {
        used_tokens: t.used_tokens,
        reserved_tokens: t.reserved_tokens,
        used_micros: t.used_micros,
        reserved_micros: t.reserved_micros,
        resets_at: start + DAY_MS,
    })
}

/// Admission reservation matching `meter().reserve()` in `packages/model-gateway/meter.ts`.
#[allow(clippy::too_many_arguments)]
pub fn reserve_call(
    db: &mut Connection,
    catalog: &Catalog,
    run_id: &str,
    subject: &BillingSubject,
    model_id: &str,
    turn: &str,
    input_bound: i64,
    output_limit: u64,
    min_output: u64,
    at_ms: i64,
) -> Result<Reservation, ModelError> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let month = period_utc(at_ms);
    let day = day_start(at_ms);
    let eff = check_model_access(&tx, catalog, subject, model_id, at_ms)?;
    let gateway = catalog.mode == "new-api";
    let selected = catalog
        .find_model(model_id)
        .ok_or_else(ModelError::denied)?;
    let cost = selected.cost.as_ref();
    let call_id = logical_call(run_id, &subject.id, turn);

    let previous_state: Option<String> = tx
        .query_row(
            "SELECT state FROM agent_model_calls WHERE callId=?1 AND state<>'rejected'
             ORDER BY id DESC LIMIT 1",
            [&call_id],
            |row| row.get(0),
        )
        .optional()?;
    match previous_state.as_deref() {
        Some("unknown" | "reserved") => return Err(ModelError::pending_charge()),
        Some(_) => return Err(ModelError::missing_result()),
        None => {}
    }

    if run_id.starts_with("widget:") {
        type PriorWidgetRow = (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        );
        let prior: Option<PriorWidgetRow> = tx
            .query_row(
                "SELECT turn, mode, model, api, upstream FROM agent_model_calls
                 WHERE runId=?1 AND subject=?2 ORDER BY id LIMIT 1",
                params![run_id, &subject.id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()?;
        if let Some((p_turn, p_mode, p_model, p_api, p_upstream)) = prior {
            if p_turn != turn {
                return Err(ModelError::new(
                    "model_error",
                    "调用编号已用于其他轻应用请求。",
                    StatusCode::CONFLICT,
                ));
            }
            let expected_upstream = selected.upstream.as_deref().unwrap_or(model_id);
            if p_mode.as_deref() != Some(catalog.mode.as_str())
                || p_model.as_deref() != Some(model_id)
                || p_api.as_deref() != Some(selected.api.as_str())
                || p_upstream.as_deref() != Some(expected_upstream)
            {
                return Err(ModelError::new(
                    "model_error",
                    "模型接收方已变更，请核对后重新发送。",
                    StatusCode::CONFLICT,
                ));
            }
        }
    }

    if run_id.starts_with("plan:") {
        let blocked: bool = tx
            .prepare_cached(
                "SELECT 1 FROM agent_model_calls
                 WHERE logicalRun=?1 AND subject=?2 AND runId<>?3 AND state IN ('unknown','reserved')",
            )?
            .exists(params![logical_run(run_id), &subject.id, run_id])?;
        if blocked {
            return Err(ModelError::pending_charge());
        }
    }

    if gateway {
        let has_active: bool = tx
            .prepare_cached(
                "SELECT 1 FROM agent_model_calls WHERE subject=?1 AND state='reserved'",
            )?
            .exists([&subject.id])?;
        if has_active {
            return Err(ModelError::new(
                "rate_limited",
                "此账号已有模型请求在执行，请稍后重试。",
                StatusCode::TOO_MANY_REQUESTS,
            ));
        }
    }

    let mut max_tokens: i64 = output_limit as i64;
    let base: f64 = cost
        .map(|c| {
            c.request_usd.unwrap_or(0.0) * 1_000_000.0 + (input_bound as f64) * c.max_input_price()
        })
        .unwrap_or(0.0);
    let mut tokens_left: Option<i64> = None;
    let mut money_left: Option<i64> = None;

    let mut apply_limit = |daily: bool,
                           totals: &WindowTotals,
                           tokens: Option<i64>,
                           budget: Option<i64>|
     -> Result<(), ModelError> {
        if let Some(tok_limit) = tokens {
            let rem = tok_limit - totals.used_tokens - totals.reserved_tokens;
            tokens_left = Some(tokens_left.map_or(rem, |prev| prev.min(rem)));
            max_tokens = max_tokens.min(tokens_left.unwrap() - input_bound);
        }
        if let Some(budget_limit) = budget {
            let rem = budget_limit - totals.used_micros - totals.reserved_micros;
            money_left = Some(money_left.map_or(rem, |prev| prev.min(rem)));
            let ml = money_left.unwrap();
            let min_base_bill = billed_micros(base, cost.and_then(|c| c.quota_per_unit));
            if ml <= 0 || ml < min_base_bill {
                return Err(ModelError::insufficient(daily));
            }
            let Some(c) = cost else {
                return Err(ModelError::new(
                    "account_not_ready",
                    "该模型缺少计价信息，请联系管理员。",
                    StatusCode::SERVICE_UNAVAILABLE,
                ));
            };
            if totals.unpriced_calls > 0 {
                let interval = if daily { "今日" } else { "本月" };
                return Err(ModelError::new(
                    "account_not_ready",
                    format!("{interval}有调用缺少计价记录，请联系管理员核对费用。"),
                    StatusCode::SERVICE_UNAVAILABLE,
                ));
            }
            let available: f64 = if let Some(unit) = c.quota_per_unit.filter(|&u| u > 0) {
                (((ml as f64) * (unit as f64) / 1_000_000.0).floor()) * 1_000_000.0 / (unit as f64)
            } else {
                ml as f64
            };
            if c.output > 0.0 {
                let by_money = ((available - base) / c.output).floor() as i64;
                max_tokens = max_tokens.min(by_money);
            }
        }
        if max_tokens < min_output as i64 {
            return Err(ModelError::insufficient(daily));
        }
        Ok(())
    };

    if eff.policy.monthly_tokens.is_some() || eff.policy.monthly_budget_micros.is_some() {
        let monthly = window_totals_monthly(&tx, &subject.id, &month)?;
        apply_limit(
            false,
            &monthly,
            eff.policy.monthly_tokens,
            eff.policy.monthly_budget_micros,
        )?;
    }

    let today = if let Some(ref plan) = eff.plan {
        let daily_t = window_totals_daily(&tx, &subject.id, day)?;
        apply_limit(true, &daily_t, plan.daily_tokens, plan.daily_budget_micros)?;
        Some(daily_t)
    } else {
        None
    };

    if max_tokens < min_output as i64 {
        return Err(ModelError::insufficient(false));
    }

    let hold = billed_micros(
        base + (max_tokens as f64) * cost.map_or(0.0, |c| c.output),
        cost.and_then(|c| c.quota_per_unit),
    );
    if !(0..=MAX_SAFE_INT).contains(&hold) || money_left.is_some_and(|ml| hold > ml) {
        return Err(ModelError::insufficient(
            eff.plan
                .as_ref()
                .is_some_and(|p| p.daily_budget_micros.is_some()),
        ));
    }
    if gateway && eff.plan.is_some() && cost.and_then(|c| c.quota_per_unit).is_none() {
        return Err(ModelError::new(
            "account_not_ready",
            "模型缺少网关价格，请管理员同步 New API 定价。",
            StatusCode::SERVICE_UNAVAILABLE,
        ));
    }

    let attempt_id = Uuid::new_v4().to_string();
    let pricing_json = cost
        .map(|c| serde_json::to_string(c).map_err(|_| ModelError::internal()))
        .transpose()?;
    let price_version = pricing_json
        .as_deref()
        .map(|p| sha256_base64url(p.as_bytes()));
    let channel_name = selected
        .channel_name
        .as_deref()
        .unwrap_or(catalog.mode.as_str());
    let upstream = selected.upstream.as_deref().unwrap_or(model_id);

    tx.execute(
        "INSERT INTO agent_model_calls(
            runId, subject, period, version, startedAt, turn, state, reserved, reservedMicros,
            pricing, logicalRun, callId, attemptId, mode, model, channelId, channel, upstream,
            api, priceVersion
         ) VALUES (?1,?2,?3,?4,?5,?6,'reserved',?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)",
        params![
            run_id,
            &subject.id,
            &month,
            eff.policy.version,
            at_ms,
            turn,
            input_bound + max_tokens,
            hold,
            pricing_json,
            logical_run(run_id),
            &call_id,
            &attempt_id,
            &catalog.mode,
            model_id,
            selected.channel_id,
            channel_name,
            upstream,
            &selected.api,
            price_version,
        ],
    )?;
    let id = tx.last_insert_rowid();

    let funding = if gateway
        && let (Some(today_totals), Some(c)) = (today, cost)
        && let Some(unit) = c.quota_per_unit
    {
        let rate = c.max_input_price().max(c.output);
        let token_cost: f64 = match tokens_left {
            Some(tl) => c.request_usd.unwrap_or(0.0) * 1_000_000.0 + (tl as f64) * rate,
            None => f64::INFINITY,
        };
        let ml_f = money_left.map_or(f64::INFINITY, |m| m as f64);
        let target_micros = (hold as f64).max(token_cost.min(ml_f)) as i64;
        let priced: HashSet<&str> = catalog
            .models
            .iter()
            .filter(|m| m.cost.is_some())
            .map(|m| m.id.as_str())
            .collect();
        let allowed_models: Vec<String> = eff
            .policy
            .allowed_models
            .iter()
            .filter(|id| priced.contains(id.as_str()))
            .cloned()
            .collect();
        let policy_snapshot = serde_json::to_string(&(&eff.policy, c)).unwrap_or_default();
        Some(MemberFunding {
            day,
            target_micros,
            spent_micros: today_totals.used_micros + today_totals.reserved_micros,
            unit,
            allowed_models,
            policy_snapshot,
        })
    } else {
        None
    };

    tx.commit()?;
    Ok(Reservation {
        id,
        attempt_id,
        max_tokens: max_tokens as u64,
        funding,
    })
}

pub fn reject_call(db: &Connection, id: i64, run_id: &str) -> Result<(), ModelError> {
    db.execute(
        "UPDATE agent_model_calls SET state='rejected', reserved=0, reservedMicros=0
         WHERE id=?1 AND runId=?2 AND state='reserved'",
        params![id, run_id],
    )?;
    Ok(())
}

fn record_usage_row(
    db: &Connection,
    id: i64,
    run_id: &str,
    usage: &RawUsage,
    expected_state: &str,
    has_result: bool,
) -> Result<(), ModelError> {
    let pricing: Option<Option<String>> = db
        .query_row(
            "SELECT pricing FROM agent_model_calls WHERE id=?1 AND runId=?2 AND state=?3",
            params![id, run_id, expected_state],
            |row| row.get(0),
        )
        .optional()?;
    let Some(pricing) = pricing else {
        return Ok(());
    };
    let input = usage.input + usage.cache_read + usage.cache_write;
    let total = if usage.total_tokens > 0 {
        usage.total_tokens
    } else {
        input + usage.output
    };
    let micros = charge_micros(pricing.as_deref(), usage);
    db.execute(
        "UPDATE agent_model_calls
         SET state='settled', reserved=0, reservedMicros=0, costMicros=?1,
             inputTokens=?2, outputTokens=?3, totalTokens=?4, hasResult=max(hasResult, ?5)
         WHERE id=?6 AND state=?7",
        params![
            micros,
            input,
            usage.output,
            total,
            i64::from(has_result),
            id,
            expected_state,
        ],
    )?;
    Ok(())
}

/// Settle a reserved call. Returns `Some("unknown")` if marked unknown (`费用待核对`).
pub fn settle_call(
    db: &Connection,
    id: i64,
    run_id: &str,
    usage: Option<&RawUsage>,
    http_status: Option<u16>,
    has_result: bool,
) -> Result<Option<&'static str>, ModelError> {
    if let Some(u) = usage {
        let input = u
            .input
            .saturating_add(u.cache_read)
            .saturating_add(u.cache_write);
        let output = u.output;
        let total = if u.total_tokens > 0 {
            u.total_tokens
        } else {
            input.saturating_add(output)
        };
        let valid = [u.input, u.cache_read, u.cache_write, input, output, total]
            .iter()
            .all(|&n| (0..=MAX_SAFE_INT).contains(&n))
            && total > 0;
        if valid {
            record_usage_row(db, id, run_id, u, "reserved", has_result)?;
            return Ok(None);
        }
    }
    if let Some(status) = http_status
        && matches!(status, 400 | 401 | 403 | 404 | 422 | 429)
    {
        reject_call(db, id, run_id)?;
        return Ok(None);
    }
    db.execute(
        "UPDATE agent_model_calls SET state='unknown', hasResult=?1
         WHERE id=?2 AND runId=?3 AND state='reserved'",
        params![i64::from(has_result), id, run_id],
    )?;
    Ok(Some("unknown"))
}

pub fn run_totals(db: &Connection, run_id: &str, pi_only: bool) -> Result<RunTotals, ModelError> {
    let row = db.query_row(
        "SELECT sum(inputTokens), sum(outputTokens),
                CASE WHEN count(*) FILTER(WHERE state<>'rejected')=count(costMicros) THEN sum(costMicros) END,
                sum(totalTokens),
                count(*) FILTER(WHERE state IN ('unknown','reserved')),
                count(*) FILTER(WHERE turn LIKE 'attachment:%')
         FROM agent_model_calls WHERE runId=?1 AND (?2=0 OR turn NOT LIKE 'attachment:%')",
        params![run_id, i64::from(pi_only)],
        |row| {
            Ok(RunTotals {
                input_tokens: row.get(0)?,
                output_tokens: row.get(1)?,
                cost_micros: row.get(2)?,
                total_tokens: row.get(3)?,
                unknown: row.get(4)?,
                attachments: row.get(5)?,
            })
        },
    )?;
    Ok(row)
}

/// Reconcile a single `unknown` call from cumulative measured Pi token totals.
pub fn reconcile_run_usage(
    db: &Connection,
    run_id: &str,
    measured_input: Option<i64>,
    measured_output: Option<i64>,
    measured_total: Option<i64>,
) -> Result<(), ModelError> {
    let (Some(m_in), Some(m_out), Some(m_tot)) = (measured_input, measured_output, measured_total)
    else {
        return Ok(());
    };
    let known = run_totals(db, run_id, true)?;
    if known.unknown != 1 {
        return Ok(());
    }
    let input = m_in - known.input_tokens.unwrap_or(0);
    let output = m_out - known.output_tokens.unwrap_or(0);
    let total = m_tot - known.total_tokens.unwrap_or(0);
    if input <= 0 || output < 0 || input + output != total {
        return Ok(());
    }
    let row_id: Option<i64> = db
        .query_row(
            "SELECT id FROM agent_model_calls WHERE runId=?1 AND state='unknown'
             AND turn NOT LIKE 'attachment:%' LIMIT 1",
            [run_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = row_id {
        record_usage_row(
            db,
            id,
            run_id,
            &RawUsage {
                input,
                output,
                cache_read: 0,
                cache_write: 0,
                total_tokens: total,
                provider_cost_usd: None,
                cost_from_provider: false,
            },
            "unknown",
            false,
        )?;
    }
    Ok(())
}

/// List all unresolved `unknown` calls for admin review (`packages/model-gateway/settlement.ts`).
pub fn pending_calls(db: &Connection) -> Result<Vec<PendingModelCall>, ModelError> {
    let mut stmt = db.prepare(
        "SELECT attemptId, callId, subject, startedAt, mode, channel, upstream, api,
                reserved, reservedMicros, pricing, hasResult
         FROM agent_model_calls WHERE state='unknown' ORDER BY startedAt, id",
    )?;
    let rows = stmt
        .query_map([], |row| {
            let pricing_raw: Option<String> = row.get(10)?;
            let cost = pricing_raw
                .as_deref()
                .and_then(|s| serde_json::from_str::<ModelCost>(s).ok());
            Ok(PendingModelCall {
                attempt_id: row.get(0)?,
                call_id: row.get(1)?,
                subject: row.get(2)?,
                started_at: row.get(3)?,
                mode: row.get(4)?,
                channel: row.get(5)?,
                upstream: row.get(6)?,
                api: row.get(7)?,
                reserved: row.get(8)?,
                reserved_micros: row.get(9)?,
                cost,
                has_result: row.get::<_, i64>(11)? != 0,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "kebab-case", deny_unknown_fields)]
pub enum ModelReceiptInput {
    #[serde(rename_all = "camelCase")]
    NotCharged {
        attempt_id: String,
        receipt_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Charged {
        attempt_id: String,
        receipt_id: String,
        input: i64,
        output: i64,
        #[serde(default)]
        cache_read: i64,
        #[serde(default)]
        cache_write: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost_micros: Option<i64>,
    },
}

fn valid_receipt_id(id: &str) -> bool {
    let trimmed = id.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 128
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// Admin reconciliation of an unknown call (`POST /api/admin/model-receipts`).
pub fn review_call(
    db: &mut Connection,
    actor_id: &str,
    raw_input: &Value,
) -> Result<Value, ModelError> {
    let parsed: ModelReceiptInput = serde_json::from_value(raw_input.clone())
        .map_err(|_| ModelError::bad_request("请核对回执编号和实际用量。"))?;

    let (
        attempt_id,
        receipt_id_raw,
        charged,
        input,
        output,
        cache_read,
        cache_write,
        explicit_micros,
    ) = match parsed {
        ModelReceiptInput::NotCharged {
            attempt_id,
            receipt_id,
        } => (attempt_id, receipt_id, false, 0, 0, 0, 0, None),
        ModelReceiptInput::Charged {
            attempt_id,
            receipt_id,
            input,
            output,
            cache_read,
            cache_write,
            cost_micros,
        } => (
            attempt_id,
            receipt_id,
            true,
            input,
            output,
            cache_read,
            cache_write,
            cost_micros,
        ),
    };

    let receipt_id = receipt_id_raw.trim().to_owned();
    if Uuid::parse_str(&attempt_id).is_err() || !valid_receipt_id(&receipt_id) {
        return Err(ModelError::bad_request("请核对回执编号和实际用量。"));
    }
    if charged
        && (input < 0
            || output < 0
            || cache_read < 0
            || cache_write < 0
            || explicit_micros.is_some_and(|m| !(0..=MAX_SAFE_INT).contains(&m)))
    {
        return Err(ModelError::bad_request("请核对回执编号和实际用量。"));
    }

    let normalized_review = if charged {
        let mut obj = serde_json::Map::new();
        obj.insert("attemptId".into(), json!(attempt_id));
        obj.insert("receiptId".into(), json!(receipt_id));
        obj.insert("outcome".into(), json!("charged"));
        obj.insert("input".into(), json!(input));
        obj.insert("output".into(), json!(output));
        obj.insert("cacheRead".into(), json!(cache_read));
        obj.insert("cacheWrite".into(), json!(cache_write));
        if let Some(cm) = explicit_micros {
            obj.insert("costMicros".into(), json!(cm));
        }
        serde_json::to_string(&Value::Object(obj)).map_err(|_| ModelError::internal())?
    } else {
        serde_json::to_string(&json!({
            "attemptId": attempt_id,
            "receiptId": receipt_id,
            "outcome": "not-charged",
        }))
        .map_err(|_| ModelError::internal())?
    };

    let conflict = || ModelError::conflict("回执已使用或此次调用已核对，请刷新后查看。");

    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    type ReviewCallRow = (String, String, Option<String>, Option<String>, i64);
    let row: Option<ReviewCallRow> = tx
        .query_row(
            "SELECT subject, state, pricing, review, hasResult FROM agent_model_calls WHERE attemptId=?1",
            [&attempt_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((subject, state_now, pricing, saved_review, has_result)) = row else {
        return Err(ModelError::not_found("模型调用不存在。"));
    };

    let target_state = if charged { "settled" } else { "rejected" };
    if saved_review.as_deref() != Some(normalized_review.as_str()) {
        let receipt_used: bool = tx
            .prepare_cached("SELECT 1 FROM agent_model_calls WHERE receiptId=?1")?
            .exists([&receipt_id])?;
        if state_now != "unknown" || receipt_used {
            return Err(conflict());
        }
        let tokens = if charged {
            input
                .checked_add(cache_read)
                .and_then(|v| v.checked_add(cache_write))
                .ok_or_else(|| ModelError::bad_request("请核对实际用量与费用。"))?
        } else {
            0
        };
        let total = if charged {
            tokens
                .checked_add(output)
                .ok_or_else(|| ModelError::bad_request("请核对实际用量与费用。"))?
        } else {
            0
        };
        let micros = if charged {
            explicit_micros.or_else(|| {
                charge_micros(
                    pricing.as_deref(),
                    &RawUsage {
                        input,
                        output,
                        cache_read,
                        cache_write,
                        total_tokens: total,
                        provider_cost_usd: None,
                        cost_from_provider: false,
                    },
                )
            })
        } else {
            None
        };
        if !(0..=MAX_SAFE_INT).contains(&total)
            || micros.is_some_and(|m| !(0..=MAX_SAFE_INT).contains(&m))
            || (charged && total == 0 && micros.unwrap_or(0) == 0)
        {
            return Err(ModelError::bad_request("请核对实际用量与费用。"));
        }

        tx.execute(
            "UPDATE agent_model_calls
             SET state=?1, inputTokens=?2, outputTokens=?3, totalTokens=?4, costMicros=?5,
                 reserved=0, reservedMicros=0, receiptId=?6, review=?7, reviewedBy=?8, reviewedAt=?9
             WHERE attemptId=?10 AND state='unknown'",
            params![
                target_state,
                charged.then_some(tokens),
                charged.then_some(output),
                charged.then_some(total),
                micros,
                &receipt_id,
                &normalized_review,
                actor_id,
                now_ms(),
                &attempt_id,
            ],
        )?;

        if subject != "community" && subject != "operations" {
            notify_change(&tx, &subject, "agent", "settings")?;
        }
        notify_change(&tx, actor_id, "agent", "model-accounts")?;
    }
    tx.commit()?;
    Ok(json!({
        "attemptId": attempt_id,
        "state": target_state,
        "hasResult": has_result != 0,
    }))
}

/// Check if a prior attempt for a run or its retry lineage is unresolved/charged without result.
/// Matches `recoverModel` in `packages/agent/model-recovery.ts`.
pub fn check_model_recovery(
    db: &Connection,
    run_id: &str,
    requester_id: &str,
    is_device_execution: bool,
) -> Result<Option<String>, ModelError> {
    let prior_state: Option<String> = db
        .query_row(
            "SELECT state FROM agent_model_calls
             WHERE logicalRun=?1 AND hasResult=0
               AND (state IN ('reserved','unknown') OR (state='settled' AND reviewedAt IS NOT NULL))
             ORDER BY state='settled', id DESC LIMIT 1",
            [logical_run(run_id)],
            |row| row.get(0),
        )
        .optional()?;
    if prior_state.as_deref() == Some("settled") {
        return Err(ModelError::missing_result());
    }
    if prior_state.is_some() {
        return Err(ModelError::pending_charge());
    }

    if db.table_exists(None, "chat_runs")? {
        let lineage_state: Option<String> = db
            .query_row(
                "WITH RECURSIVE lineage(id) AS (
                   SELECT retryOf FROM chat_runs WHERE id=?1 AND requesterId=?2 AND retryOf IS NOT NULL
                   UNION SELECT r.retryOf FROM chat_runs r JOIN lineage l ON l.id=r.id WHERE r.retryOf IS NOT NULL
                 )
                 SELECT c.state FROM agent_model_calls c
                 WHERE c.runId IN (SELECT id FROM lineage)
                   AND (c.state IN ('reserved','unknown')
                        OR (c.state='settled' AND c.reviewedAt IS NOT NULL AND c.hasResult=0))
                 LIMIT 1",
                params![run_id, requester_id],
                |row| row.get(0),
            )
            .optional()?;
        if lineage_state.as_deref() == Some("settled") {
            return Err(ModelError::missing_result());
        }
        if lineage_state.is_some() {
            return Err(ModelError::pending_charge());
        }
    }

    if is_device_execution {
        if db.table_exists(None, "agent_device_steps")? {
            db.execute(
                "DELETE FROM agent_device_steps
                 WHERE runId=?1 AND result IS NULL AND step LIKE 'round:%'
                   AND 'rejected'=(SELECT state FROM agent_model_calls
                                   WHERE runId=?1 AND deviceStep=step ORDER BY id DESC LIMIT 1)",
                [run_id],
            )?;
        }
        return Ok(None);
    }

    let release: Option<String> = db
        .query_row(
            "SELECT attemptId FROM agent_model_calls
             WHERE runId=?1 AND state='rejected' AND reviewedAt IS NOT NULL
               AND hasResult=0 AND turn NOT LIKE 'attachment:%'
             ORDER BY id DESC LIMIT 1",
            [run_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(release)
}

pub fn notify_change(
    db: &Connection,
    user_id: &str,
    kind: &str,
    key: &str,
) -> Result<(), ModelError> {
    db.prepare_cached(
        "INSERT INTO auth_changes(user_id, seq, kind, key)
         SELECT ?1, coalesce(max(seq), 0) + 1, ?2, ?3 FROM auth_changes WHERE user_id=?1",
    )?
    .execute(params![user_id, kind, key])?;
    Ok(())
}

// ============================================================================
// LiveCatalogProvider & MeteringService
// ============================================================================

/// Shared live catalog holder implementing `crate::membership::CatalogProvider`.
#[derive(Clone)]
pub struct LiveCatalogProvider {
    inner: Arc<RwLock<Result<Catalog, String>>>,
}

impl LiveCatalogProvider {
    pub fn new(initial: Result<Catalog, ModelError>) -> Self {
        Self {
            inner: Arc::new(RwLock::new(initial.map_err(|e| e.message))),
        }
    }

    pub fn from_catalog(catalog: Catalog) -> Self {
        Self::new(Ok(catalog))
    }

    pub fn snapshot(&self) -> Result<Catalog, ModelError> {
        let guard = self.inner.read().map_err(|_| ModelError::internal())?;
        match &*guard {
            Ok(cat) => Ok(cat.clone()),
            Err(_) => Err(ModelError::new(
                "invalid_catalog",
                "模型目录配置有误，请联系管理员。",
                StatusCode::SERVICE_UNAVAILABLE,
            )),
        }
    }

    pub fn replace(&self, next: Catalog) -> Result<(), ModelError> {
        let mut guard = self.inner.write().map_err(|_| ModelError::internal())?;
        *guard = Ok(next);
        Ok(())
    }

    pub fn set_quota_per_unit(&self, model_id: &str, unit: i64) -> Result<(), ModelError> {
        let mut guard = self.inner.write().map_err(|_| ModelError::internal())?;
        if let Ok(ref mut cat) = *guard
            && let Some(model) = cat.models.iter_mut().find(|m| m.id == model_id)
            && let Some(ref mut cost) = model.cost
            && cost.quota_per_unit.is_none()
        {
            cost.quota_per_unit = Some(unit);
        }
        Ok(())
    }
}

#[allow(private_interfaces)]
impl CatalogProvider for LiveCatalogProvider {
    fn catalog(&self) -> Result<MembershipModelCatalog, ApiError> {
        let cat = self.snapshot().map_err(|_| {
            ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "模型目录配置有误，请联系管理员。",
            )
        })?;
        Ok(cat.to_membership_catalog())
    }
}

/// Ergonomic façade for callers (`pi_supervisor`, `jobs`, HTTP handlers) to access metering & live catalog.
#[derive(Clone)]
pub struct MeteringService {
    catalog: LiveCatalogProvider,
}

impl MeteringService {
    pub fn new(catalog: LiveCatalogProvider) -> Self {
        Self { catalog }
    }

    pub fn catalog_provider(&self) -> LiveCatalogProvider {
        self.catalog.clone()
    }

    pub fn catalog(&self) -> Result<Catalog, ModelError> {
        self.catalog.snapshot()
    }

    pub fn replace_catalog(&self, next: Catalog) -> Result<(), ModelError> {
        self.catalog.replace(next)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn reserve(
        &self,
        db: &mut Connection,
        run_id: &str,
        subject: &BillingSubject,
        model_id: &str,
        turn: &str,
        input_bound: i64,
        output_limit: u64,
        min_output: u64,
    ) -> Result<Reservation, ModelError> {
        let cat = self.catalog()?;
        reserve_call(
            db,
            &cat,
            run_id,
            subject,
            model_id,
            turn,
            input_bound,
            output_limit,
            min_output,
            now_ms(),
        )
    }

    pub fn settle(
        &self,
        db: &Connection,
        id: i64,
        run_id: &str,
        usage: Option<&RawUsage>,
        http_status: Option<u16>,
        has_result: bool,
    ) -> Result<Option<&'static str>, ModelError> {
        settle_call(db, id, run_id, usage, http_status, has_result)
    }

    pub fn reject(&self, db: &Connection, id: i64, run_id: &str) -> Result<(), ModelError> {
        reject_call(db, id, run_id)
    }
}
