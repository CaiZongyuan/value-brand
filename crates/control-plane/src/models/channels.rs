//! Direct multi-channel management, agent settings, model accounts, receipts, and run insights.
//! Exact parity with `packages/model-gateway/{accounts,channels}.ts`, `packages/agent/insights.ts`,
//! `apps/server/insight-routes.ts`, and `tests/agent-controls.jsonl`.
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{Path, RawQuery, State},
    routing::{get, post},
};
use flate2::read::DeflateDecoder;
use reqwest::{Client, Url, redirect::Policy as RedirectPolicy};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::task::spawn_blocking;
use uuid::Uuid;

use crate::{
    AuthSession, Snapshot, UNAUTHORIZED, User,
    models::{
        ModelRuntime,
        metering::{
            AccountPolicyData, BillingSubject, Catalog, CatalogModel, ModelCost, ModelEnvConfig,
            ModelError, REASONING_LEVELS, SubjectKind, check_model_access, daily_usage, endpoint,
            is_chat_model_id, load_catalog, notify_change, now_ms, pending_calls, period_utc,
            read_policy, review_call, select_model, sha256_base64url, window_totals_monthly,
        },
        new_api::{NewApiGateway, contains_secret_pattern, validate_public_url},
        vault::{load_or_create_channel_key, open_direct_credential, seal_direct_credential},
    },
};

const MAX_DISCOVERY_BYTES: usize = 1024 * 1024;
const MAX_INFLATE_BYTES: usize = 4 * 1024 * 1024;

// ============================================================================
// Direct Multi-Channel State & Manager (`packages/model-gateway/channels.ts`)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectChannelModel {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<ModelCost>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectChannel {
    pub id: String,
    pub version: i64,
    pub name: String,
    pub base_url: String,
    pub api: String,
    pub enabled: bool,
    pub models: Vec<DirectChannelModel>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectSettings {
    pub channels: Vec<DirectChannel>,
    pub default_model: Option<String>,
    pub version: i64,
}

struct DirectState {
    settings: DirectSettings,
    catalog: Catalog,
}

pub struct DirectChannelManager {
    dir: Option<PathBuf>,
    base: Catalog,
    http: Client,
    state: StdMutex<DirectState>,
}

fn validate_direct_destination(api: &str, value: &str) -> Result<String, ModelError> {
    let invalid = || ModelError::bad_request("请核对渠道名称、模型、价格和服务地址。");
    if value.contains('?') || value.contains('#') || value.contains('\\') {
        return Err(invalid());
    }
    let url = Url::parse(value).map_err(|_| invalid())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(invalid());
    }
    let host = url.host_str().ok_or_else(invalid)?;
    let local = matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1");
    if !local {
        if url.scheme() != "https" {
            return Err(invalid());
        }
        validate_public_url(value).map_err(|_| invalid())?;
    }
    endpoint(api == "anthropic-messages", value).map_err(|_| invalid())
}

fn valid_direct_cost(cost: &ModelCost) -> bool {
    let ok = |v: f64| v.is_finite() && (0.0..=1_000_000.0).contains(&v);
    ok(cost.input)
        && ok(cost.output)
        && cost.request_usd.is_none_or(ok)
        && cost.cache_read.is_none_or(ok)
        && cost.cache_write.is_none_or(ok)
        && cost.quota_per_unit.is_none()
}

fn valid_api_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 4096 && key.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

impl DirectChannelManager {
    pub fn open(db: &Connection, dir: Option<PathBuf>, base: Catalog) -> Result<Self, ModelError> {
        let http = Client::builder()
            .redirect(RedirectPolicy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| ModelError::internal())?;
        let loaded = Self::load_from_db(db, dir.as_deref(), &base)?;
        Ok(Self {
            dir,
            base,
            http,
            state: StdMutex::new(loaded),
        })
    }

    fn load_from_db(
        db: &Connection,
        dir: Option<&std::path::Path>,
        base: &Catalog,
    ) -> Result<DirectState, ModelError> {
        let invalid = || ModelError::bad_request("请核对渠道名称、模型、价格和服务地址。");
        db.execute(
            "INSERT OR IGNORE INTO agent_direct_settings(id, version, preferred) VALUES (1, 0, NULL)",
            [],
        )?;
        let (version, preferred): (i64, Option<String>) = db.query_row(
            "SELECT version, preferred FROM agent_direct_settings WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;

        let mut stmt =
            db.prepare("SELECT config, credential FROM agent_direct_channels ORDER BY rowid")?;
        let rows: Vec<(String, Vec<u8>)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;

        let mut channels = Vec::with_capacity(rows.len());
        let mut channel_keys: HashMap<String, String> = HashMap::new();
        let mut models: Vec<CatalogModel> = base.models.clone();

        for (config_raw, cred_blob) in rows {
            let channel: DirectChannel =
                serde_json::from_str(&config_raw).map_err(|_| ModelError::internal())?;
            channels.push(channel.clone());
            if !channel.enabled {
                continue;
            }
            let master_key = load_or_create_channel_key(dir, false).map_err(|_| {
                ModelError::new(
                    "vault_unavailable",
                    "缺少实例数据目录，无法读取渠道密钥。",
                    axum::http::StatusCode::SERVICE_UNAVAILABLE,
                )
            })?;
            let api_key = open_direct_credential(
                &master_key,
                &channel.id,
                &channel.api,
                &channel.base_url,
                &cred_blob,
            )
            .map_err(|_| ModelError::internal())?;
            channel_keys.insert(channel.id.clone(), api_key);

            let entries: Vec<Value> = channel
                .models
                .iter()
                .map(|m| {
                    let mut obj = json!({
                        "id": m.id,
                        "baseUrl": channel.base_url,
                        "api": channel.api,
                    });
                    if let Some(ref c) = m.cost {
                        obj["cost"] = serde_json::to_value(c).unwrap_or(Value::Null);
                    }
                    obj
                })
                .collect();
            let env = ModelEnvConfig {
                model_gateway: Some("direct".into()),
                model_catalog: Some(
                    serde_json::to_string(&entries).map_err(|_| ModelError::internal())?,
                ),
                ..Default::default()
            };
            let parsed = load_catalog(&env)?;
            for mut m in parsed.models {
                let upstream = m.id.clone();
                let hashed = sha256_base64url(
                    serde_json::to_vec(&[&channel.id, &upstream])
                        .unwrap_or_default()
                        .as_slice(),
                );
                m.id = format!("direct:{hashed}");
                m.label = format!("{} · {}", channel.name, upstream);
                m.upstream = Some(upstream);
                m.channel_id = Some(channel.id.clone());
                m.channel_name = Some(channel.name.clone());
                m.channel_version = Some(channel.version);
                models.push(m);
            }
        }

        let unique_ids: HashSet<&str> = models.iter().map(|m| m.id.as_str()).collect();
        if unique_ids.len() != models.len() {
            return Err(invalid());
        }

        if let Some(ref pref) = preferred
            && let Some(idx) = models.iter().position(|m| &m.id == pref)
            && idx > 0
        {
            let chosen = models.remove(idx);
            models.insert(0, chosen);
        }

        let default_model = models.first().map(|m| m.id.clone());
        let settings = DirectSettings {
            channels,
            version,
            default_model,
        };
        let mut catalog = base.clone();
        catalog.models = models;
        catalog.channel_keys = channel_keys;
        Ok(DirectState { settings, catalog })
    }

    pub fn settings(&self) -> DirectSettings {
        self.state
            .lock()
            .expect("direct state lock")
            .settings
            .clone()
    }

    pub fn catalog(&self) -> Catalog {
        self.state
            .lock()
            .expect("direct state lock")
            .catalog
            .clone()
    }

    fn reload_locked(
        &self,
        db: &mut Connection,
        write: impl FnOnce(&Connection) -> Result<(), ModelError>,
    ) -> Result<(DirectSettings, Catalog), ModelError> {
        let mut guard = self.state.lock().map_err(|_| ModelError::internal())?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE agent_direct_settings SET version=version+1 WHERE id=1 AND version=?1",
            [guard.settings.version],
        )?;
        if changed == 0 {
            return Err(ModelError::conflict("渠道配置已变更，请刷新后重试。"));
        }
        write(&tx)?;
        let next = Self::load_from_db(&tx, self.dir.as_deref(), &self.base)?;
        let users: Vec<String> = {
            let mut stmt = tx.prepare("SELECT id FROM auth_user")?;
            stmt.query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        for uid in users {
            notify_change(&tx, &uid, "agent", "settings")?;
        }
        tx.commit()?;
        let out = (next.settings.clone(), next.catalog.clone());
        *guard = next;
        Ok(out)
    }

    async fn discover_upstream(
        &self,
        api: &str,
        base_url: &str,
        api_key: &str,
    ) -> Result<Vec<String>, ModelError> {
        let fail = || {
            ModelError::new(
                "upstream_discovery_failed",
                "未能读取上游模型，请核对渠道地址和密钥，也可手动填写模型名称。",
                axum::http::StatusCode::BAD_GATEWAY,
            )
        };
        let anthropic = api == "anthropic-messages";
        let url = format!("{}{}", base_url, if anthropic { "/v1/models" } else { "/models" });
        let mut req = self.http.get(&url);
        if anthropic {
            req = req
                .header("x-api-key", api_key)
                .header("anthropic-version", "2023-06-01");
        } else {
            req = req.header("authorization", format!("Bearer {api_key}"));
        }
        let mut resp = req.send().await.map_err(|_| fail())?;
        if !resp.status().is_success() {
            return Err(fail());
        }
        let mut buf = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|_| fail())? {
            if buf.len() + chunk.len() > MAX_DISCOVERY_BYTES {
                return Err(fail());
            }
            buf.extend_from_slice(&chunk);
        }
        #[derive(Deserialize)]
        struct Resp {
            data: Vec<ModelRow>,
        }
        #[derive(Deserialize)]
        struct ModelRow {
            id: String,
        }
        let parsed: Resp = serde_json::from_slice(&buf).map_err(|_| fail())?;
        let mut models: Vec<String> = parsed
            .data
            .into_iter()
            .map(|r| r.id)
            .filter(|id| {
                id.len() <= 180
                    && is_chat_model_id(id)
                    && !contains_secret_pattern(id)
                    && !id.contains(api_key)
            })
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        models.sort();
        Ok(models)
    }
}

// ============================================================================
// HTTP Helpers & Session/Admin Verification
// ============================================================================

fn verify_live_user(
    db: &Connection,
    state: &Snapshot,
    user: &User,
    session: &AuthSession,
) -> Result<User, ModelError> {
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(ModelError::from(UNAUTHORIZED));
    }
    let row: Option<(String, String, String)> = db
        .query_row(
            "SELECT u.name, u.email, CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END
             FROM auth_session s JOIN auth_user u ON u.id=s.userId
             WHERE s.id=?1 AND s.userId=?2 AND julianday(s.expiresAt)>julianday('now')",
            params![&session.session_id, &user.id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((name, email, role)) = row else {
        return Err(ModelError::from(UNAUTHORIZED));
    };
    Ok(User {
        id: user.id.clone(),
        name,
        email,
        role,
    })
}

fn require_admin_user(
    db: &Connection,
    state: &Snapshot,
    user: &User,
    session: &AuthSession,
) -> Result<User, ModelError> {
    let live = verify_live_user(db, state, user, session)?;
    if user.role != "admin" || live.role != "admin" {
        return Err(ModelError::forbidden("仅管理员可管理模型账号。"));
    }
    Ok(live)
}

fn all_subjects(db: &Connection, community: bool) -> Result<Vec<(BillingSubject, String)>, ModelError> {
    let mut stmt = db.prepare(
        "SELECT id, name, CASE WHEN role='admin' THEN 'admin' ELSE 'user' END
         FROM auth_user ORDER BY rowid",
    )?;
    let mut out: Vec<(BillingSubject, String)> = stmt
        .query_map([], |r| {
            let id: String = r.get(0)?;
            let name: String = r.get(1)?;
            let role: String = r.get(2)?;
            Ok((BillingSubject::user(id, role), name))
        })?
        .collect::<rusqlite::Result<_>>()?;
    if community {
        out.push((BillingSubject::community(), "社群公共助手".into()));
        out.push((BillingSubject::operations(), "运营助手".into()));
    }
    Ok(out)
}

async fn resolve_runtime(
    state: &Snapshot,
    injected: Option<Extension<Arc<ModelRuntime>>>,
) -> Result<Arc<ModelRuntime>, ModelError> {
    if let Some(Extension(rt)) = injected {
        return Ok(rt);
    }
    let st = state.clone();
    spawn_blocking(move || ModelRuntime::open_from_env(&st))
        .await
        .map_err(|_| ModelError::internal())?
}

async fn build_agent_settings(
    state: &Snapshot,
    runtime: &ModelRuntime,
    user: &User,
) -> Result<Value, ModelError> {
    let subject = BillingSubject::user(&user.id, &user.role);
    let remaining_quota = match runtime.new_api_gateway() {
        Some(gw) => gw.balance(state, &subject).await,
        None => None,
    };
    let catalog = runtime.catalog()?;
    let direct_ver = runtime
        .direct_settings()
        .map_or(0, |s| s.version);
    let at = now_ms();
    let month = period_utc(at);

    let st = state.clone();
    let uid = user.id.clone();
    let subj = subject.clone();
    let month_c = month.clone();
    spawn_blocking(move || {
        let db = st.read_connection()?;
        let sel = select_model(&db, &catalog, &subj, direct_ver, at)?;
        let monthly = window_totals_monthly(&db, &uid, &month_c)?;
        let daily_val = if let Some(ref plan) = sel.current.plan {
            let d = daily_usage(&db, &uid, at)?;
            Some(json!({
                "dailyTokens": plan.daily_tokens,
                "dailyBudgetMicros": plan.daily_budget_micros,
                "usedTokens": d.used_tokens,
                "reservedTokens": d.reserved_tokens,
                "usedMicros": d.used_micros,
                "reservedMicros": d.reserved_micros,
                "resetsAt": d.resets_at,
            }))
        } else {
            None
        };
        let daily_zero = sel.current.plan.as_ref().is_some_and(|p| {
            p.daily_tokens == Some(0) || p.daily_budget_micros == Some(0)
        });
        let enabled = sel.current.policy.enabled && sel.model.is_some() && !daily_zero;
        let models_json: Vec<Value> = if sel.current.policy.enabled {
            sel.models
                .iter()
                .map(|m| serde_json::to_value(m.public_option()).unwrap_or(Value::Null))
                .collect()
        } else {
            Vec::new()
        };
        let mut obj = json!({
            "mode": catalog.mode,
            "model": if sel.current.policy.enabled { sel.model.as_ref().map_or("", |m| m.id.as_str()) } else { "" },
            "reasoning": sel.reasoning,
            "models": models_json,
            "enabled": enabled,
            "monthlyTokens": sel.current.policy.monthly_tokens,
            "monthlyBudgetMicros": sel.current.policy.monthly_budget_micros,
            "usedTokens": monthly.used_tokens,
            "reservedTokens": monthly.reserved_tokens,
            "usedMicros": monthly.used_micros,
            "reservedMicros": monthly.reserved_micros,
            "unpricedCalls": monthly.unpriced_calls,
            "remainingQuota": remaining_quota,
            "period": month_c,
        });
        if let Some(d) = daily_val {
            obj["daily"] = d;
        }
        Ok(obj)
    })
    .await
    .map_err(|_| ModelError::internal())?
}

async fn build_account_json(
    state: &Snapshot,
    runtime: &ModelRuntime,
    subject: &BillingSubject,
    name: &str,
    month: &str,
) -> Result<Value, ModelError> {
    let remaining_quota = match runtime.new_api_gateway() {
        Some(gw) => gw.balance(state, subject).await,
        None => None,
    };
    let catalog = runtime.catalog()?;
    let st = state.clone();
    let subj = subject.clone();
    let name_owned = name.to_owned();
    let month_owned = month.to_owned();
    spawn_blocking(move || {
        let db = st.read_connection()?;
        let eff = read_policy(&db, &catalog, &subj, now_ms(), true)?;
        let totals = window_totals_monthly(&db, &subj.id, &month_owned)?;
        let mut obj = json!({
            "id": subj.id,
            "name": name_owned,
            "kind": subj.kind.as_str(),
            "enabled": eff.policy.enabled,
            "allowedModels": eff.policy.allowed_models,
            "monthlyTokens": eff.policy.monthly_tokens,
            "monthlyBudgetMicros": eff.policy.monthly_budget_micros,
            "version": eff.policy.version,
            "usedTokens": totals.used_tokens,
            "reservedTokens": totals.reserved_tokens,
            "usedMicros": totals.used_micros,
            "reservedMicros": totals.reserved_micros,
            "unpricedCalls": totals.unpriced_calls,
            "remainingQuota": remaining_quota,
        });
        if let Some(ref role) = subj.role {
            obj["role"] = json!(role);
        }
        Ok(obj)
    })
    .await
    .map_err(|_| ModelError::internal())?
}

// ============================================================================
// HTTP Handlers: Settings, Model Accounts, Receipts
// ============================================================================

async fn get_agent_settings(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    runtime: Option<Extension<Arc<ModelRuntime>>>,
) -> Result<Json<Value>, ModelError> {
    let rt = resolve_runtime(&state, runtime).await?;
    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    let live = spawn_blocking(move || {
        let db = st.read_connection()?;
        verify_live_user(&db, &st, &u, &s)
    })
    .await
    .map_err(|_| ModelError::internal())??;
    Ok(Json(build_agent_settings(&state, &rt, &live).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreferencesInput {
    model: String,
    reasoning: String,
}

async fn post_agent_settings(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    runtime: Option<Extension<Arc<ModelRuntime>>>,
    body: Bytes,
) -> Result<Json<Value>, ModelError> {
    let rt = resolve_runtime(&state, runtime).await?;
    let input: PreferencesInput = serde_json::from_slice(&body)
        .map_err(|_| ModelError::bad_request("模型偏好格式有误。"))?;
    if !REASONING_LEVELS.contains(&input.reasoning.as_str()) {
        return Err(ModelError::bad_request("模型偏好格式有误。"));
    }
    let catalog = rt.catalog()?;
    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    let live = spawn_blocking(move || {
        let mut db = st.write_connection()?;
        let live = verify_live_user(&db, &st, &u, &s)?;
        let subj = BillingSubject::user(&live.id, &live.role);
        check_model_access(&db, &catalog, &subj, &input.model, now_ms())?;
        let Some(selected) = catalog.find_model(&input.model) else {
            return Err(ModelError::denied());
        };
        if !selected.levels.iter().any(|l| l == &input.reasoning) {
            return Err(ModelError::denied());
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "INSERT INTO agent_preferences(userId, model, reasoning) VALUES (?1, ?2, ?3)
             ON CONFLICT(userId) DO UPDATE SET model=excluded.model, reasoning=excluded.reasoning
             WHERE model<>excluded.model OR reasoning<>excluded.reasoning",
            params![&live.id, &input.model, &input.reasoning],
        )?;
        if changed > 0 {
            notify_change(&tx, &live.id, "agent", "settings")?;
        }
        tx.commit()?;
        Ok(live)
    })
    .await
    .map_err(|_| ModelError::internal())??;
    Ok(Json(build_agent_settings(&state, &rt, &live).await?))
}

async fn get_admin_model_accounts(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    runtime: Option<Extension<Arc<ModelRuntime>>>,
) -> Result<Json<Value>, ModelError> {
    let rt = resolve_runtime(&state, runtime).await?;
    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    let subjects = spawn_blocking(move || {
        let db = st.read_connection()?;
        require_admin_user(&db, &st, &u, &s)?;
        all_subjects(&db, st.community)
    })
    .await
    .map_err(|_| ModelError::internal())??;

    let month = period_utc(now_ms());
    let mut accounts = Vec::with_capacity(subjects.len());
    for (subj, name) in &subjects {
        accounts.push(build_account_json(&state, &rt, subj, name, &month).await?);
    }
    let unit = match rt.new_api_gateway() {
        Some(gw) => gw.quota_per_unit().await,
        None => None,
    };

    let st2 = state.clone();
    let u2 = user.clone();
    let s2 = session.clone();
    let pending = spawn_blocking(move || {
        let db = st2.read_connection()?;
        require_admin_user(&db, &st2, &u2, &s2)?;
        pending_calls(&db)
    })
    .await
    .map_err(|_| ModelError::internal())??;

    let catalog = rt.catalog()?;
    let models: Vec<Value> = catalog
        .models
        .iter()
        .map(|m| {
            let mut obj = serde_json::to_value(m.public_option()).unwrap_or(Value::Null);
            if let Some(ref c) = m.cost {
                obj["cost"] = serde_json::to_value(c).unwrap_or(Value::Null);
            }
            obj
        })
        .collect();

    let mut report = json!({
        "mode": catalog.mode,
        "period": month,
        "models": models,
        "accounts": accounts,
        "quotaPerUnit": unit,
        "pendingCalls": pending,
    });
    if let Some(direct) = rt.direct_settings() {
        report["direct"] = serde_json::to_value(direct).unwrap_or(Value::Null);
    }
    Ok(Json(report))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateAccountInput {
    enabled: bool,
    version: i64,
    monthly_tokens: Option<i64>,
    allowed_models: Vec<String>,
    operation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quota_delta: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    monthly_budget_micros: Option<Option<i64>>,
}

fn valid_op_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

async fn post_admin_model_account(
    State(state): State<Snapshot>,
    Path(target_id): Path<String>,
    user: User,
    Extension(session): Extension<AuthSession>,
    runtime: Option<Extension<Arc<ModelRuntime>>>,
    body: Bytes,
) -> Result<Json<Value>, ModelError> {
    let rt = resolve_runtime(&state, runtime).await?;
    let input: UpdateAccountInput = serde_json::from_slice(&body)
        .map_err(|_| ModelError::bad_request("模型账号配置格式有误。"))?;
    if input.version < 0
        || input.monthly_tokens.is_some_and(|v| v < 0)
        || input
            .monthly_budget_micros
            .flatten()
            .is_some_and(|v| v < 0)
        || !valid_op_id(&input.operation_id)
    {
        return Err(ModelError::bad_request("模型账号配置格式有误。"));
    }

    let request_json = serde_json::to_string(&input).map_err(|_| ModelError::internal())?;
    let catalog = rt.catalog()?;
    let mode = catalog.mode.clone();

    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    let (actor, subject, subject_name) = spawn_blocking(move || {
        let db = st.read_connection()?;
        let actor = require_admin_user(&db, &st, &u, &s)?;
        let subjects = all_subjects(&db, st.community)?;
        let found = subjects
            .into_iter()
            .find(|(sub, _)| sub.id == target_id)
            .ok_or_else(|| ModelError::not_found("模型账号不存在。"))?;
        Ok::<_, ModelError>((actor, found.0, found.1))
    })
    .await
    .map_err(|_| ModelError::internal())??;

    // Step 1: idempotency, conflict checks, and beginChange intent record
    let st_begin = state.clone();
    let cat_begin = catalog.clone();
    let subj_begin = subject.clone();
    let actor_begin = actor.clone();
    let input_begin = input.clone();
    let req_begin = request_json.clone();
    let has_gw = rt.new_api_gateway().is_some();
    let mode_begin = mode.clone();
    enum BeginOutcome {
        Cached(Value),
        Proceed { receipt_only: bool },
    }
    let outcome = spawn_blocking(move || {
        let mut db = st_begin.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let prior: Option<(String, String, String, String, Option<String>)> = tx
            .query_row(
                "SELECT subject, actor, mode, request, result FROM agent_policy_changes WHERE operationId=?1
                 UNION ALL
                 SELECT subject, actor, 'new-api', request, NULL FROM agent_pending_revocations WHERE operationId=?1
                 LIMIT 1",
                [&input_begin.operation_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;

        if let Some((ref p_subj, ref p_actor, ref p_mode, ref p_req, ref p_res)) = prior {
            if p_req != &req_begin
                || p_subj != &subj_begin.id
                || p_actor != &actor_begin.id
                || p_mode != &mode_begin
            {
                return Err(ModelError::conflict("操作编号已用于其他请求。"));
            }
            if let Some(res_raw) = p_res {
                let parsed: Value =
                    serde_json::from_str(res_raw).map_err(|_| ModelError::internal())?;
                return Ok(BeginOutcome::Cached(parsed));
            }
        }

        let current = read_policy(&tx, &cat_begin, &subj_begin, now_ms(), false)?;
        let has_adj = if mode_begin == "new-api" {
            NewApiGateway::has_adjustment(&tx, &subj_begin, &input_begin.operation_id)?
        } else {
            false
        };
        let receipt_only = prior.is_some()
            && current.policy.version == input_begin.version + 1
            && (!current.policy.enabled || current.policy.allowed_models.is_empty())
            && has_adj;

        if current.policy.version != input_begin.version && !receipt_only {
            return Err(ModelError::conflict("配置已变更，请刷新后重试。"));
        }
        if !receipt_only {
            let unique: HashSet<&str> = input_begin
                .allowed_models
                .iter()
                .map(String::as_str)
                .collect();
            if unique.len() != input_begin.allowed_models.len()
                || input_begin
                    .allowed_models
                    .iter()
                    .any(|id| cat_begin.find_model(id).is_none())
            {
                return Err(ModelError::bad_request("请选择目录中的可用模型。"));
            }
        }
        if mode_begin != "new-api" && input_begin.quota_delta.is_some() {
            return Err(ModelError::bad_request("只有网关模式可调整加权额度。"));
        }
        if mode_begin == "new-api" && !has_gw {
            return Err(ModelError::unavailable());
        }
        if prior.is_some() {
            let revoking_other: bool = tx
                .prepare_cached(
                    "SELECT 1 FROM agent_pending_revocations WHERE subject=?1 AND operationId<>?2",
                )?
                .exists([&subj_begin.id, &input_begin.operation_id])?;
            if revoking_other {
                return Err(ModelError::conflict("上一笔账号变更待核对。"));
            }
        } else {
            let inserted = tx.execute(
                "INSERT OR IGNORE INTO agent_policy_changes(operationId,subject,actor,mode,request,createdAt)
                 VALUES (?1,?2,?3,?4,?5,?6)",
                params![
                    &input_begin.operation_id,
                    &subj_begin.id,
                    &actor_begin.id,
                    &mode_begin,
                    &req_begin,
                    now_ms(),
                ],
            )?;
            if inserted == 0 {
                if mode_begin != "new-api"
                    || input_begin.quota_delta.unwrap_or(0) != 0
                    || (input_begin.enabled && !input_begin.allowed_models.is_empty())
                {
                    return Err(ModelError::conflict("上一笔账号变更待核对。"));
                }
                let pending_id: Option<String> = tx
                    .query_row(
                        "SELECT operationId FROM agent_policy_changes
                         WHERE subject=?1 AND mode=?2 AND result IS NULL
                           AND json_extract(request,'$.version')=?3",
                        params![&subj_begin.id, &mode_begin, input_begin.version],
                        |r| r.get(0),
                    )
                    .optional()?;
                let Some(pid) = pending_id else {
                    return Err(ModelError::conflict("上一笔账号变更待核对。"));
                };
                if !NewApiGateway::has_adjustment(&tx, &subj_begin, &pid)? {
                    return Err(ModelError::conflict("上一笔账号变更待核对。"));
                }
                let rev = tx.execute(
                    "INSERT OR IGNORE INTO agent_pending_revocations(operationId,subject,actor,request,createdAt)
                     VALUES (?1,?2,?3,?4,?5)",
                    params![
                        &input_begin.operation_id,
                        &subj_begin.id,
                        &actor_begin.id,
                        &req_begin,
                        now_ms(),
                    ],
                )?;
                if rev == 0 {
                    return Err(ModelError::conflict("上一笔账号变更待核对。"));
                }
            }
        }
        tx.commit()?;
        Ok(BeginOutcome::Proceed { receipt_only })
    })
    .await
    .map_err(|_| ModelError::internal())??;

    let receipt_only = match outcome {
        BeginOutcome::Cached(val) => return Ok(Json(val)),
        BeginOutcome::Proceed { receipt_only } => receipt_only,
    };

    // Step 2: remote New API configure if gateway mode
    if let Some(gw) = rt.new_api_gateway() {
        gw.configure(
            &state,
            &subject,
            &input.operation_id,
            input.enabled,
            &input.allowed_models,
            input.quota_delta.unwrap_or(0),
        )
        .await
        .map_err(|_| ModelError::unavailable())?;
    }

    // Step 3: commit local policy & return updated ModelAccount
    let month = period_utc(now_ms());
    let mut report = build_account_json(&state, &rt, &subject, &subject_name, &month).await?;

    let st_commit = state.clone();
    let cat_commit = catalog.clone();
    let subj_commit = subject.clone();
    let actor_commit = actor.clone();
    let final_report = spawn_blocking(move || {
        let mut db = st_commit.write_connection()?;
        if receipt_only {
            let encoded = serde_json::to_string(&report).map_err(|_| ModelError::internal())?;
            db.execute(
                "UPDATE agent_policy_changes SET result=?1 WHERE operationId=?2",
                params![encoded, &input.operation_id],
            )?;
            return Ok(report);
        }

        let next_budget = match input.monthly_budget_micros {
            Some(explicit) => explicit,
            None => report.get("monthlyBudgetMicros").and_then(Value::as_i64),
        };
        let next = AccountPolicyData {
            enabled: input.enabled,
            allowed_models: input.allowed_models.clone(),
            monthly_tokens: input.monthly_tokens,
            monthly_budget_micros: next_budget,
            version: input.version + 1,
        };
        report["enabled"] = json!(next.enabled);
        report["allowedModels"] = json!(next.allowed_models);
        report["monthlyTokens"] = json!(next.monthly_tokens);
        report["monthlyBudgetMicros"] = json!(next.monthly_budget_micros);
        report["version"] = json!(next.version);

        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let cur = read_policy(&tx, &cat_commit, &subj_commit, now_ms(), false)?;
        if cur.policy.version != input.version {
            return Err(ModelError::conflict("上一笔账号变更待核对。"));
        }
        let revoking: Option<String> = tx
            .query_row(
                "SELECT operationId FROM agent_pending_revocations WHERE subject=?1",
                [&subj_commit.id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(ref rev_id) = revoking
            && rev_id != &input.operation_id
        {
            return Err(ModelError::conflict("上一笔账号变更待核对。"));
        }
        let next_json = serde_json::to_string(&next).map_err(|_| ModelError::internal())?;
        let report_json = serde_json::to_string(&report).map_err(|_| ModelError::internal())?;
        tx.execute(
            "INSERT OR REPLACE INTO agent_policies(subject, policy) VALUES (?1, ?2)",
            params![&subj_commit.id, &next_json],
        )?;
        if revoking.is_some() {
            tx.execute(
                "INSERT INTO agent_policy_changes(operationId,subject,actor,mode,request,createdAt,result)
                 SELECT operationId,subject,actor,'new-api',request,createdAt,?1
                 FROM agent_pending_revocations WHERE operationId=?2",
                params![&report_json, &input.operation_id],
            )?;
            tx.execute(
                "DELETE FROM agent_pending_revocations WHERE operationId=?1",
                [&input.operation_id],
            )?;
        } else {
            tx.execute(
                "UPDATE agent_policy_changes SET result=?1 WHERE operationId=?2",
                params![&report_json, &input.operation_id],
            )?;
        }
        if subj_commit.kind == SubjectKind::User {
            notify_change(&tx, &subj_commit.id, "agent", "settings")?;
        }
        if subj_commit.id != actor_commit.id {
            notify_change(&tx, &actor_commit.id, "agent", "model-accounts")?;
        }
        tx.commit()?;
        Ok(report)
    })
    .await
    .map_err(|_| ModelError::internal())??;

    Ok(Json(final_report))
}

async fn post_admin_model_receipts(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    body: Bytes,
) -> Result<Json<Value>, ModelError> {
    let payload: Value = serde_json::from_slice(&body)
        .map_err(|_| ModelError::bad_request("请核对回执编号和实际用量。"))?;
    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    let out = spawn_blocking(move || {
        let mut db = st.write_connection()?;
        let actor = require_admin_user(&db, &st, &u, &s)?;
        review_call(&mut db, &actor.id, &payload)
    })
    .await
    .map_err(|_| ModelError::internal())??;
    Ok(Json(out))
}

// ============================================================================
// HTTP Handlers: Direct Multi-Channel CRUD (`/api/admin/model-channels*`)
// ============================================================================

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChannelModelsQuery {
    id: String,
    version: i64,
    api: String,
    base_url: String,
    #[serde(default)]
    api_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChannelEditBody {
    id: String,
    version: i64,
    api: String,
    base_url: String,
    #[serde(default)]
    api_key: Option<String>,
    name: String,
    enabled: bool,
    models: Vec<DirectChannelModel>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DefaultModelBody {
    version: i64,
    model: String,
}

async fn post_direct_channel_models(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    runtime: Option<Extension<Arc<ModelRuntime>>>,
    body: Bytes,
) -> Result<Json<Value>, ModelError> {
    let rt = resolve_runtime(&state, runtime).await?;
    let mgr = rt
        .direct_manager()
        .ok_or_else(|| ModelError::not_found("请求的接口不存在"))?;

    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    spawn_blocking(move || {
        let db = st.read_connection()?;
        require_admin_user(&db, &st, &u, &s)
    })
    .await
    .map_err(|_| ModelError::internal())??;

    let invalid = || ModelError::bad_request("请核对渠道名称、模型、价格和服务地址。");
    let input: ChannelModelsQuery = serde_json::from_slice(&body).map_err(|_| invalid())?;
    if Uuid::parse_str(&input.id).is_err()
        || input.version < 0
        || !matches!(
            input.api.as_str(),
            "openai-completions" | "openai-responses" | "anthropic-messages"
        )
        || input.base_url.trim().len() > 1024
        || input
            .api_key
            .as_deref()
            .is_some_and(|k| !valid_api_key(k.trim()))
    {
        return Err(invalid());
    }

    let base_url = validate_direct_destination(&input.api, input.base_url.trim())?;
    let settings = mgr.settings();
    let catalog = mgr.catalog();
    let saved = settings.channels.iter().find(|c| c.id == input.id);
    if saved.map_or(0, |c| c.version) != input.version {
        return Err(ModelError::conflict("渠道配置已变更，请刷新后重试。"));
    }
    let key = match input.api_key.as_deref().map(str::trim) {
        Some(k) => k.to_owned(),
        None => {
            let Some(prev) = saved else {
                return Err(ModelError::bad_request("请先输入该渠道的密钥。"));
            };
            if prev.api != input.api || prev.base_url != base_url {
                return Err(ModelError::bad_request("请先输入该渠道的密钥。"));
            }
            catalog
                .channel_keys
                .get(&input.id)
                .cloned()
                .ok_or_else(|| ModelError::bad_request("请先输入该渠道的密钥。"))?
        }
    };
    if base_url.contains(&key) {
        return Err(ModelError::bad_request("请先输入该渠道的密钥。"));
    }

    let models = mgr.discover_upstream(&input.api, &base_url, &key).await?;

    let st2 = state.clone();
    let u2 = user.clone();
    let s2 = session.clone();
    spawn_blocking(move || {
        let db = st2.read_connection()?;
        require_admin_user(&db, &st2, &u2, &s2)
    })
    .await
    .map_err(|_| ModelError::internal())??;

    let latest = mgr.settings();
    if latest
        .channels
        .iter()
        .find(|c| c.id == input.id)
        .map(|c| c.version)
        != saved.map(|c| c.version)
    {
        return Err(ModelError::conflict("渠道配置已变更，请刷新后重试。"));
    }
    Ok(Json(json!({ "models": models })))
}

async fn post_direct_channel(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    runtime: Option<Extension<Arc<ModelRuntime>>>,
    body: Bytes,
) -> Result<Json<DirectSettings>, ModelError> {
    let rt = resolve_runtime(&state, runtime).await?;
    let mgr = rt
        .direct_manager()
        .ok_or_else(|| ModelError::not_found("请求的接口不存在"))?;

    let invalid = || ModelError::bad_request("请核对渠道名称、模型、价格和服务地址。");
    let input: ChannelEditBody = serde_json::from_slice(&body).map_err(|_| invalid())?;
    let name = input.name.trim().to_owned();
    let api_key = input.api_key.as_deref().map(|k| k.trim().to_owned());

    if Uuid::parse_str(&input.id).is_err()
        || input.version < 0
        || !matches!(
            input.api.as_str(),
            "openai-completions" | "openai-responses" | "anthropic-messages"
        )
        || input.base_url.trim().len() > 1024
        || name.is_empty()
        || name.len() > 64
        || name.chars().any(char::is_control)
        || input.models.is_empty()
        || input.models.len() > 256
        || api_key.as_deref().is_some_and(|k| !valid_api_key(k))
    {
        return Err(invalid());
    }
    let mut normalized_models = Vec::with_capacity(input.models.len());
    let mut model_ids = HashSet::new();
    for m in input.models {
        let mid = m.id.trim().to_owned();
        if mid.is_empty()
            || mid.len() > 180
            || mid
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || matches!(c, ',' | '?' | '#' | '\\'))
            || !model_ids.insert(mid.clone())
        {
            return Err(invalid());
        }
        if let Some(ref c) = m.cost
            && !valid_direct_cost(c)
        {
            return Err(invalid());
        }
        normalized_models.push(DirectChannelModel {
            id: mid,
            cost: m.cost,
        });
    }

    let base_url = validate_direct_destination(&input.api, input.base_url.trim())?;

    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    let rt_clone = rt.clone();
    let mgr_clone = mgr.clone();

    let updated = spawn_blocking(move || {
        let mut db = st.write_connection()?;
        require_admin_user(&db, &st, &u, &s)?;

        let current_settings = mgr_clone.settings();
        let current_catalog = mgr_clone.catalog();
        let previous = current_settings
            .channels
            .iter()
            .find(|c| c.id == input.id);
        if previous.map_or(0, |c| c.version) != input.version {
            return Err(ModelError::conflict("渠道配置已变更，请刷新后重试。"));
        }
        if api_key.is_none()
            && previous.is_none_or(|p| p.api != input.api || p.base_url != base_url)
        {
            return Err(ModelError::bad_request(
                "新增渠道或更改地址、协议时须重新输入密钥。",
            ));
        }
        if current_settings
            .channels
            .iter()
            .any(|row| row.id != input.id && row.name == name)
        {
            return Err(invalid());
        }

        let old_key = current_catalog.channel_keys.get(&input.id);
        let secret_keys: Vec<&str> = [
            api_key.as_deref(),
            old_key.map(String::as_str),
            mgr_clone.base.api_key.as_deref(),
        ]
        .into_iter()
        .flatten()
        .collect();
        let mut fields: Vec<&str> = vec![&name, &base_url];
        fields.extend(normalized_models.iter().map(|m| m.id.as_str()));
        if fields.iter().any(|field| {
            contains_secret_pattern(field)
                || (field.contains("://") && *field != base_url.as_str())
                || secret_keys.iter().any(|k| field.contains(k))
        }) {
            return Err(invalid());
        }

        let channel = DirectChannel {
            id: input.id.clone(),
            version: input.version + 1,
            name,
            base_url: base_url.clone(),
            api: input.api.clone(),
            enabled: input.enabled,
            models: normalized_models,
        };
        let config_json = serde_json::to_string(&channel).map_err(|_| ModelError::internal())?;
        let need_create_key = current_settings.channels.is_empty();

        let (next_settings, next_catalog) = mgr_clone.reload_locked(&mut db, |tx| {
            if let Some(ref key_plain) = api_key {
                let master = load_or_create_channel_key(mgr_clone.dir.as_deref(), need_create_key)
                    .map_err(|_| {
                        ModelError::new(
                            "vault_unavailable",
                            "缺少实例数据目录，无法保存渠道密钥。",
                            axum::http::StatusCode::SERVICE_UNAVAILABLE,
                        )
                    })?;
                let sealed = seal_direct_credential(
                    &master,
                    &channel.id,
                    &channel.api,
                    &channel.base_url,
                    key_plain,
                )
                .map_err(|_| ModelError::internal())?;
                tx.execute(
                    "INSERT INTO agent_direct_channels(id, config, credential) VALUES (?1, ?2, ?3)
                     ON CONFLICT(id) DO UPDATE SET config=excluded.config, credential=excluded.credential",
                    params![&channel.id, &config_json, &sealed],
                )?;
            } else {
                tx.execute(
                    "UPDATE agent_direct_channels SET config=?1 WHERE id=?2",
                    params![&config_json, &channel.id],
                )?;
            }
            Ok(())
        })?;
        rt_clone.replace_catalog(next_catalog)?;
        Ok(next_settings)
    })
    .await
    .map_err(|_| ModelError::internal())??;

    Ok(Json(updated))
}

async fn post_direct_channel_default(
    State(state): State<Snapshot>,
    user: User,
    Extension(session): Extension<AuthSession>,
    runtime: Option<Extension<Arc<ModelRuntime>>>,
    body: Bytes,
) -> Result<Json<DirectSettings>, ModelError> {
    let rt = resolve_runtime(&state, runtime).await?;
    let mgr = rt
        .direct_manager()
        .ok_or_else(|| ModelError::not_found("请求的接口不存在"))?;

    let invalid = || ModelError::bad_request("请核对渠道名称、模型、价格和服务地址。");
    let input: DefaultModelBody = serde_json::from_slice(&body).map_err(|_| invalid())?;
    if input.version < 0 || input.model.is_empty() || input.model.len() > 256 {
        return Err(invalid());
    }

    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    let rt_clone = rt.clone();
    let mgr_clone = mgr.clone();

    let updated = spawn_blocking(move || {
        let mut db = st.write_connection()?;
        require_admin_user(&db, &st, &u, &s)?;
        let settings = mgr_clone.settings();
        let catalog = mgr_clone.catalog();
        if input.version != settings.version
            || !catalog.models.iter().any(|m| m.id == input.model)
        {
            return Err(ModelError::conflict("渠道配置已变更，请刷新后重试。"));
        }
        let (next_settings, next_catalog) = mgr_clone.reload_locked(&mut db, |tx| {
            tx.execute(
                "UPDATE agent_direct_settings SET preferred=?1 WHERE id=1",
                [&input.model],
            )?;
            Ok(())
        })?;
        rt_clone.replace_catalog(next_catalog)?;
        Ok(next_settings)
    })
    .await
    .map_err(|_| ModelError::internal())??;

    Ok(Json(updated))
}

// ============================================================================
// HTTP Handlers: Run & Conversation Insights (`insights.ts` + `insight-routes.ts`)
// ============================================================================

fn inflate_raw_json(blob: &[u8]) -> Option<Value> {
    let mut decoder = DeflateDecoder::new(blob);
    let mut out = Vec::new();
    decoder
        .by_ref()
        .take((MAX_INFLATE_BYTES + 1) as u64)
        .read_to_end(&mut out)
        .ok()?;
    if out.len() > MAX_INFLATE_BYTES {
        return None;
    }
    serde_json::from_slice(&out).ok()
}

fn project_public_run(progress_json: &str, started_at: i64, details: bool) -> Result<Value, ModelError> {
    let mut data: Value =
        serde_json::from_str(progress_json).map_err(|_| ModelError::internal())?;
    let now = now_ms();
    if data.get("status").and_then(Value::as_str) == Some("running") {
        data["durationMs"] = json!((now - started_at).max(0));
    }
    let duration_ms = data.get("durationMs").and_then(Value::as_i64).unwrap_or(0);
    if let Some(rounds) = data.get_mut("rounds").and_then(Value::as_array_mut) {
        for r in rounds {
            if let Some(obj) = r.as_object_mut() {
                if !details {
                    obj.remove("items");
                }
                if obj.get("summarySource").and_then(Value::as_str)
                    != Some("personal.responses.summary_text")
                {
                    obj.remove("publicSummary");
                }
                obj.remove("summarySource");
                obj.remove("callId");
                if obj.get("status").and_then(Value::as_str) == Some("running") {
                    let off = obj.get("offsetMs").and_then(Value::as_i64).unwrap_or(0);
                    obj.insert("durationMs".into(), json!((duration_ms - off).max(0)));
                    if let Some(since) = obj.remove("thinkingSince").and_then(|v| v.as_i64()) {
                        let prev = obj.get("thinkingMs").and_then(Value::as_i64).unwrap_or(0);
                        obj.insert("thinkingMs".into(), json!(prev + (now - since).max(0)));
                    }
                } else {
                    obj.remove("thinkingSince");
                }
            }
        }
    }
    let mut tools = Vec::new();
    if let Some(steps) = data.get("steps").and_then(Value::as_object) {
        for step in steps.values() {
            let mut s = step.clone();
            if let Some(obj) = s.as_object_mut() {
                let s_at = obj
                    .remove("startedAt")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(started_at);
                if !obj.contains_key("offsetMs") {
                    obj.insert("offsetMs".into(), json!((s_at - started_at).max(0)));
                }
                if !obj.contains_key("durationMs") {
                    obj.insert("durationMs".into(), json!((now - s_at).max(0)));
                }
            }
            tools.push(s);
        }
    }
    if let Some(obj) = data.as_object_mut() {
        obj.remove("steps");
        obj.insert("tools".into(), Value::Array(tools));
    }
    Ok(data)
}

fn room_visible_from(
    db: &Connection,
    room_id: &str,
    user: &User,
    community: bool,
) -> Result<i64, ModelError> {
    let room: Option<(String, String)> = db
        .query_row(
            "SELECT kind, ownerId FROM chat_rooms WHERE id=?1 AND closed=0",
            [room_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((kind, owner_id)) = room else {
        return Err(ModelError::not_found("会话不存在或已关闭"));
    };
    let start_seq: Option<i64> = db
        .query_row(
            "SELECT startSeq FROM chat_members
             WHERE roomId=?1 AND participantId=?2 AND kind='human' AND endSeq IS NULL",
            params![room_id, &user.id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(start) = start_seq else {
        return Err(ModelError::forbidden("无权访问该会话"));
    };
    let permitted = match kind.as_str() {
        "direct" | "group" => true,
        "main" | "topic" => owner_id == user.id,
        "ops" => owner_id == user.id && user.role == "admin" && community,
        _ => false,
    };
    if !permitted {
        return Err(ModelError::forbidden("无权访问该会话"));
    }
    Ok(start)
}

async fn get_agent_run(
    State(state): State<Snapshot>,
    Path(run_id): Path<String>,
    user: User,
    Extension(session): Extension<AuthSession>,
    RawQuery(query): RawQuery,
) -> Result<Json<Value>, ModelError> {
    let want_content = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .any(|(k, v)| k == "content" && v == "1");
    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    let info = spawn_blocking(move || {
        let db = st.read_connection()?;
        let live = verify_live_user(&db, &st, &u, &s)?;

        // Guard room visibility if run belongs to a chat room
        let chat_row: Option<(String, i64, i64)> = db
            .query_row(
                "SELECT r.roomId, source.seq, reply.seq
                 FROM chat_runs r
                 JOIN chat_messages source ON source.id=r.sourceId AND source.conversationId=r.roomId
                 JOIN chat_messages reply ON reply.id=r.replyId AND reply.conversationId=r.roomId
                 WHERE r.id=?1 AND r.requesterId=?2",
                params![&run_id, &live.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        if let Some((room_id, src_seq, rep_seq)) = chat_row {
            let Ok(start) = room_visible_from(&db, &room_id, &live, st.community) else {
                return Err(ModelError::not_found("执行记录不存在。"));
            };
            if src_seq < start || rep_seq < start {
                return Err(ModelError::not_found("执行记录不存在。"));
            }
        }

        let row: Option<(i64, String, String)> = db
            .query_row(
                "SELECT startedAt, progress, subject FROM agent_runs WHERE runId=?1 AND requester=?2",
                params![&run_id, &live.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((started_at, progress_raw, subject)) = row else {
            return Err(ModelError::not_found("执行记录不存在。"));
        };
        let mut info = project_public_run(&progress_raw, started_at, true)?;
        let err_code = info.get("errorCode").and_then(Value::as_str).map(str::to_owned);
        if matches!(err_code.as_deref(), Some("settlement_unknown" | "model_error")) {
            let raw_progress: Value =
                serde_json::from_str(&progress_raw).unwrap_or(Value::Null);
            let mut stmt = db.prepare(
                "SELECT id, state, inputTokens, outputTokens, costMicros, totalTokens, hasResult, reviewedAt
                 FROM agent_model_calls WHERE runId=?1 AND subject=?2",
            )?;
            struct CallRow {
                id: i64,
                state: String,
                input: Option<i64>,
                output: Option<i64>,
                cost: Option<i64>,
                total: Option<i64>,
                has_result: i64,
                reviewed_at: Option<i64>,
            }
            let calls: Vec<CallRow> = stmt
                .query_map(params![&run_id, &subject], |r| {
                    Ok(CallRow {
                        id: r.get(0)?,
                        state: r.get(1)?,
                        input: r.get(2)?,
                        output: r.get(3)?,
                        cost: r.get(4)?,
                        total: r.get(5)?,
                        has_result: r.get(6)?,
                        reviewed_at: r.get(7)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            if let Some(rounds) = info.get_mut("rounds").and_then(Value::as_array_mut) {
                for r in rounds {
                    let idx = r.get("index").and_then(Value::as_i64);
                    let call_id = raw_progress
                        .get("rounds")
                        .and_then(Value::as_array)
                        .and_then(|arr| {
                            arr.iter()
                                .find(|x| x.get("index").and_then(Value::as_i64) == idx)
                        })
                        .and_then(|x| x.get("callId").and_then(Value::as_i64));
                    if let Some(call) = calls.iter().find(|c| {
                        Some(c.id) == call_id && c.reviewed_at.is_some() && c.state == "settled"
                    }) {
                        r["inputTokens"] = json!(call.input.unwrap_or(0));
                        r["outputTokens"] = json!(call.output.unwrap_or(0));
                        if let Some(micros) = call.cost {
                            r["costUsd"] = json!(micros as f64 / 1_000_000.0);
                        }
                    }
                }
            }
            if calls.iter().any(|c| c.reviewed_at.is_some())
                && calls
                    .iter()
                    .all(|c| c.state == "settled" || c.state == "rejected")
            {
                if err_code.as_deref() == Some("settlement_unknown")
                    && let Some(obj) = info.as_object_mut()
                {
                    obj.remove("errorCode");
                }
                let sum_in: i64 = calls.iter().filter_map(|c| c.input).sum();
                let sum_out: i64 = calls.iter().filter_map(|c| c.output).sum();
                let sum_tot: i64 = calls.iter().filter_map(|c| c.total).sum();
                info["inputTokens"] = json!(sum_in);
                info["outputTokens"] = json!(sum_out);
                info["totalTokens"] = json!(sum_tot);
                if calls
                    .iter()
                    .any(|c| c.reviewed_at.is_some() && c.has_result == 0 && c.state == "settled")
                {
                    info["summary"] = json!("模型调用已计费，结果缺失。");
                }
            }
        }

        if want_content && let Some(rounds) = info.get_mut("rounds").and_then(Value::as_array_mut) {
            let mut stmt = db.prepare(
                "SELECT position, request, response, thinking FROM agent_round_content WHERE runId=?1",
            )?;
            type RoundContentRow = (i64, Vec<u8>, Option<Vec<u8>>, Option<String>);
            let content_rows: Vec<RoundContentRow> = stmt
                .query_map([&run_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<rusqlite::Result<_>>()?;
            for (pos, req_blob, resp_blob, thinking_raw) in content_rows {
                if let Some(round) = rounds
                    .iter_mut()
                    .find(|r| r.get("index").and_then(Value::as_i64) == Some(pos))
                {
                    if let Some(items) = inflate_raw_json(&req_blob) {
                        round["items"] = items;
                    }
                    if let Some(rb) = resp_blob
                        && let Some(resp_items) = inflate_raw_json(&rb)
                    {
                        round["response"] = resp_items;
                    }
                    if let Some(tr) = thinking_raw
                        && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&tr)
                        && let Some(r_obj) = round.as_object_mut()
                    {
                        for (k, v) in map {
                            r_obj.insert(k, v);
                        }
                    }
                }
            }
        }

        Ok(info)
    })
    .await
    .map_err(|_| ModelError::internal())??;

    Ok(Json(info))
}

async fn get_conversation_insights(
    State(state): State<Snapshot>,
    Path(room_id): Path<String>,
    user: User,
    Extension(session): Extension<AuthSession>,
    RawQuery(query): RawQuery,
) -> Result<Json<Value>, ModelError> {
    let mut before: Option<i64> = None;
    let mut limit: i64 = 24;
    let mut include_thinking = false;
    for (k, v) in form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes()) {
        match k.as_ref() {
            "before" => {
                let n: i64 = v
                    .parse()
                    .ok()
                    .filter(|&n| n > 0)
                    .ok_or_else(|| ModelError::bad_request("请检查分页范围"))?;
                before = Some(n);
            }
            "limit" => {
                let n: i64 = v
                    .parse()
                    .ok()
                    .filter(|&n| (1..=48).contains(&n))
                    .ok_or_else(|| ModelError::bad_request("请检查分页范围"))?;
                limit = n;
            }
            "thinking" if v == "1" => include_thinking = true,
            _ => {}
        }
    }

    let st = state.clone();
    let u = user.clone();
    let s = session.clone();
    let result = spawn_blocking(move || {
        let db = st.read_connection()?;
        let live = verify_live_user(&db, &st, &u, &s)?;
        let start = room_visible_from(&db, &room_id, &live, st.community)?;
        let max_before = before.unwrap_or(i64::MAX);

        let mut stmt = db.prepare(
            "SELECT reply.seq, reply.createdAt, r.id, a.progress, a.startedAt
             FROM chat_messages reply
             JOIN chat_runs r ON r.id=reply.runId AND r.replyId=reply.id AND r.roomId=reply.conversationId
             JOIN chat_messages source ON source.id=r.sourceId AND source.conversationId=r.roomId
             JOIN agent_runs a ON a.runId=r.id AND a.requester=r.requesterId
             WHERE reply.conversationId=?1 AND reply.seq>=?2 AND reply.seq<?3
               AND r.requesterId=?4 AND source.seq>=?2
             ORDER BY reply.seq DESC LIMIT ?5",
        )?;
        let rows: Vec<(i64, i64, String, String, i64)> = stmt
            .query_map(
                params![&room_id, start, max_before, &live.id, limit + 1],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )?
            .collect::<rusqlite::Result<_>>()?;

        let more = rows.len() as i64 > limit;
        let mut runs = Vec::new();
        for (reply_seq, created_at, run_id, progress_raw, started_at) in
            rows.into_iter().take(limit as usize)
        {
            let mut info = project_public_run(&progress_raw, started_at, false)?;
            info["runId"] = json!(run_id);
            info["replySeq"] = json!(reply_seq);
            info["createdAt"] = json!(created_at);
            if include_thinking
                && let Some(rounds) = info.get_mut("rounds").and_then(Value::as_array_mut)
            {
                let mut tstmt = db.prepare(
                    "SELECT position, thinking FROM agent_round_content
                     WHERE runId=?1 AND thinking IS NOT NULL",
                )?;
                let trows: Vec<(i64, String)> = tstmt
                    .query_map([&run_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                for (pos, tr) in trows {
                    if let Some(round) = rounds
                        .iter_mut()
                        .find(|r| r.get("index").and_then(Value::as_i64) == Some(pos))
                        && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&tr)
                        && let Some(r_obj) = round.as_object_mut()
                    {
                        for (k, v) in map {
                            r_obj.insert(k, v);
                        }
                    }
                }
            }
            runs.push(info);
        }
        Ok::<_, ModelError>(json!({ "runs": runs, "more": more }))
    })
    .await
    .map_err(|_| ModelError::internal())??;

    Ok(Json(result))
}

pub(crate) fn routes() -> Router<Snapshot> {
    Router::new()
        .route(
            "/api/agent/settings",
            get(get_agent_settings).post(post_agent_settings),
        )
        .route("/api/agent/runs/{runId}", get(get_agent_run))
        .route(
            "/api/conversations/{id}/insights",
            get(get_conversation_insights),
        )
        .route("/api/admin/model-accounts", get(get_admin_model_accounts))
        .route(
            "/api/admin/model-accounts/{id}",
            post(post_admin_model_account),
        )
        .route("/api/admin/model-receipts", post(post_admin_model_receipts))
        .route(
            "/api/admin/model-channels/models",
            post(post_direct_channel_models),
        )
        .route("/api/admin/model-channels", post(post_direct_channel))
        .route(
            "/api/admin/model-channels/default",
            post(post_direct_channel_default),
        )
}
