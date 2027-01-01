//! Membership policy, tier upgrades, admin approvals, and UTC+8 daily quota accounting.
//! Exact parity with `packages/membership/routes.ts`, `packages/membership/store.ts`,
//! `packages/contracts/membership.ts`, and `tests/membership.jsonl`.
#[cfg(test)]
mod tests;

use std::{
    collections::{HashMap, HashSet},
    env,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{Path, State},
    http::{StatusCode, Uri},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::task::spawn_blocking;
use uuid::Uuid;

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};

pub const LEVELS: [MemberLevel; 3] = [MemberLevel::Free, MemberLevel::Vip, MemberLevel::Pro];
const MAX_LIMIT: i64 = 1_000_000_000_000;
const BEIJING_OFFSET_MS: i64 = 8 * 3_600_000;
const DAY_MS: i64 = 86_400_000;

const CHANGED: ApiError = ApiError(StatusCode::CONFLICT, "会员资料或方案已更新，请刷新后再试。");
const ADMIN_ONLY: ApiError = ApiError(StatusCode::FORBIDDEN, "仅管理员可管理模型账号。");
const MEMBER_ONLY: ApiError = ApiError(StatusCode::FORBIDDEN, "请选择普通会员。");

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemberLevel {
    Free,
    Vip,
    Pro,
}

impl MemberLevel {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Free => "free",
            Self::Vip => "vip",
            Self::Pro => "pro",
        }
    }

    pub fn from_db(value: &str) -> Self {
        match value {
            "vip" => Self::Vip,
            "pro" => Self::Pro,
            _ => Self::Free,
        }
    }

    fn rank(self) -> usize {
        match self {
            Self::Free => 0,
            Self::Vip => 1,
            Self::Pro => 2,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Plan {
    pub level: MemberLevel,
    pub allowed_models: Vec<String>,
    pub daily_tokens: Option<i64>,
    pub daily_budget_micros: Option<i64>,
    pub price_micros: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipPolicy {
    pub version: i64,
    pub enabled: bool,
    pub plans: Vec<Plan>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyUsage {
    pub used_tokens: i64,
    pub reserved_tokens: i64,
    pub used_micros: i64,
    pub reserved_micros: i64,
    pub resets_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Upgrade {
    pub id: String,
    pub level: MemberLevel,
    pub requested_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub id: String,
    pub label: String,
    pub context_window: u64,
    pub levels: Vec<String>,
    pub priced: bool,
}

#[derive(Clone, Debug)]
pub struct ModelCatalog {
    pub mode: String,
    pub models: Vec<CatalogModel>,
}

/// Pluggable model catalog source so the Model Gateway can inject its live catalog.
#[allow(private_interfaces)]
pub trait CatalogProvider: Send + Sync {
    fn catalog(&self) -> Result<ModelCatalog, ApiError>;
}

/// Default catalog loader reading `MODEL_GATEWAY` / `MODEL_PROVIDER` / `MODEL_ID` / `MODEL_CATALOG`.
#[derive(Clone, Default)]
pub struct EnvCatalogProvider;

#[allow(private_interfaces)]
impl CatalogProvider for EnvCatalogProvider {
    fn catalog(&self) -> Result<ModelCatalog, ApiError> {
        load_env_catalog()
    }
}

/// Static catalog provider (handy for tests and embedded configurations).
#[derive(Clone)]
pub struct StaticCatalogProvider(pub ModelCatalog);

#[allow(private_interfaces)]
impl CatalogProvider for StaticCatalogProvider {
    fn catalog(&self) -> Result<ModelCatalog, ApiError> {
        Ok(self.0.clone())
    }
}

#[allow(private_interfaces)]
pub fn load_env_catalog() -> Result<ModelCatalog, ApiError> {
    const INVALID: ApiError = ApiError(
        StatusCode::SERVICE_UNAVAILABLE,
        "模型目录配置有误，请联系管理员。",
    );
    let provider = env::var("MODEL_PROVIDER")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "openai".into());
    let default_id = env::var("MODEL_ID")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let raw_catalog = env::var("MODEL_CATALOG")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let mode = env::var("MODEL_GATEWAY")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if (provider == "development" || (default_id.is_none() && raw_catalog.is_none()))
                && env::var("NODE_ENV").as_deref() != Ok("production")
            {
                "mock".into()
            } else {
                "direct".into()
            }
        });

    if mode == "mock" {
        return Ok(ModelCatalog {
            mode,
            models: vec![CatalogModel {
                id: "faux-1".into(),
                label: "开发回显".into(),
                context_window: 128_000,
                levels: vec!["off".into()],
                priced: false,
            }],
        });
    }
    if mode != "direct" && mode != "new-api" {
        return Err(INVALID);
    }

    let entries: Vec<Value> = if let Some(raw) = raw_catalog {
        serde_json::from_str(&raw).map_err(|_| INVALID)?
    } else if let Some(ref id) = default_id {
        vec![json!({ "id": id })]
    } else {
        Vec::new()
    };

    let mut models = Vec::with_capacity(entries.len());
    let mut seen = HashSet::new();
    for entry in entries {
        let Some(id) = entry
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return Err(INVALID);
        };
        if !seen.insert(id.to_owned()) {
            return Err(INVALID);
        }
        let label = entry
            .get("label")
            .or_else(|| entry.get("name"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_owned();
        let context_window = entry
            .get("contextWindow")
            .and_then(Value::as_u64)
            .unwrap_or(32_768);
        let levels = entry
            .get("levels")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| vec!["off".into()]);
        let priced = entry.get("cost").is_some_and(|c| c.is_object());
        let item = CatalogModel {
            id: id.to_owned(),
            label,
            context_window,
            levels,
            priced,
        };
        if default_id.as_deref() == Some(id) {
            models.insert(0, item);
        } else {
            models.push(item);
        }
    }
    Ok(ModelCatalog { mode, models })
}

/// Beijing UTC+8 midnight start timestamp (ms) matching `dayStart()` in `packages/membership/store.ts`.
pub fn day_start(at_ms: i64) -> i64 {
    (at_ms + BEIJING_OFFSET_MS).div_euclid(DAY_MS) * DAY_MS - BEIJING_OFFSET_MS
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn plan_model_ids(catalog: &ModelCatalog) -> Vec<String> {
    catalog
        .models
        .iter()
        .filter(|m| catalog.mode != "new-api" || m.priced)
        .map(|m| m.id.clone())
        .collect()
}

/// Read the current membership policy or synthesize defaults matching `packages/membership/store.ts`.
#[allow(private_interfaces)]
pub fn membership_policy(
    db: &Connection,
    model_ids: &[String],
) -> Result<MembershipPolicy, ApiError> {
    let saved: Option<String> = db
        .query_row(
            "SELECT policy FROM membership_policy WHERE id=1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(raw) = saved {
        return serde_json::from_str(&raw).map_err(|_| INTERNAL_ERROR);
    }
    Ok(MembershipPolicy {
        version: 0,
        enabled: false,
        plans: vec![
            Plan {
                level: MemberLevel::Free,
                allowed_models: model_ids.iter().take(1).cloned().collect(),
                daily_tokens: Some(100_000),
                daily_budget_micros: None,
                price_micros: Some(0),
            },
            Plan {
                level: MemberLevel::Vip,
                allowed_models: model_ids.iter().take(3).cloned().collect(),
                daily_tokens: Some(500_000),
                daily_budget_micros: None,
                price_micros: None,
            },
            Plan {
                level: MemberLevel::Pro,
                allowed_models: model_ids.to_vec(),
                daily_tokens: Some(2_000_000),
                daily_budget_micros: None,
                price_micros: None,
            },
        ],
    })
}

struct MemberStatus {
    level: MemberLevel,
    expires_at: Option<i64>,
    version: i64,
    managed: bool,
    pending: Option<Upgrade>,
}

type MemberDbRow = (String, Option<i64>, i64, i64, Option<String>);

fn member_status(
    db: &Connection,
    user_id: &str,
    policy: &MembershipPolicy,
    at_ms: i64,
) -> Result<MemberStatus, ApiError> {
    let row: Option<MemberDbRow> = db
        .query_row(
            "SELECT level, expiresAt, version, enrolled, pending FROM membership_users WHERE userId=?",
            [user_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let (level, expires_at, version, managed, pending) = match row {
        Some((lvl, exp, ver, enrolled, pending_raw)) => {
            let active = exp.is_some_and(|e| e > at_ms);
            let level = if active {
                MemberLevel::from_db(&lvl)
            } else {
                MemberLevel::Free
            };
            let pending = pending_raw
                .as_deref()
                .map(serde_json::from_str::<Upgrade>)
                .transpose()
                .map_err(|_| INTERNAL_ERROR)?;
            (
                level,
                if active { exp } else { None },
                ver,
                policy.enabled || enrolled != 0,
                pending,
            )
        }
        None => (MemberLevel::Free, None, 0, policy.enabled, None),
    };
    Ok(MemberStatus {
        level,
        expires_at,
        version,
        managed,
        pending,
    })
}

/// Active membership plan for a non-admin user (used by quota enforcement).
#[allow(private_interfaces)]
pub fn active_plan(
    db: &Connection,
    user_id: &str,
    model_ids: &[String],
    at_ms: i64,
) -> Result<Option<Plan>, ApiError> {
    let policy = membership_policy(db, model_ids)?;
    let status = member_status(db, user_id, &policy, at_ms)?;
    if status.managed {
        Ok(policy.plans.into_iter().find(|p| p.level == status.level))
    } else {
        Ok(None)
    }
}

/// Compute a user's daily token/micros usage within the current Beijing UTC+8 day.
#[allow(private_interfaces)]
pub fn daily_totals(db: &Connection, user_id: &str, at_ms: i64) -> Result<DailyUsage, ApiError> {
    let start = day_start(at_ms);
    let end = start + DAY_MS;
    let (used_tokens, reserved_tokens, used_micros, reserved_micros) = db.query_row(
        "SELECT coalesce(sum(totalTokens), 0), coalesce(sum(reserved), 0),
                coalesce(sum(costMicros), 0), coalesce(sum(reservedMicros), 0)
         FROM agent_model_calls
         WHERE subject=?1 AND startedAt>=?2 AND startedAt<?3",
        params![user_id, start, end],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    Ok(DailyUsage {
        used_tokens,
        reserved_tokens,
        used_micros,
        reserved_micros,
        resets_at: end,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountCeiling {
    enabled: bool,
    allowed_models: Vec<String>,
    #[serde(default)]
    monthly_budget_micros: Option<i64>,
    version: i64,
}

fn offered_plans(
    db: &Connection,
    catalog: &ModelCatalog,
    user_id: &str,
    plans: &[Plan],
) -> Result<Vec<Plan>, ApiError> {
    let by_id: HashMap<&str, &CatalogModel> =
        catalog.models.iter().map(|m| (m.id.as_str(), m)).collect();
    let row: Option<String> = db
        .query_row(
            "SELECT policy FROM agent_policies WHERE subject=?",
            [user_id],
            |r| r.get(0),
        )
        .optional()?;
    let ceiling = match row {
        Some(raw) => serde_json::from_str::<AccountCeiling>(&raw).map_err(|_| INTERNAL_ERROR)?,
        None => AccountCeiling {
            enabled: true,
            allowed_models: catalog
                .models
                .iter()
                .take(1)
                .map(|m| m.id.clone())
                .collect(),
            monthly_budget_micros: None,
            version: 0,
        },
    };
    let ceiling_set: Option<HashSet<&str>> =
        (ceiling.version > 0).then(|| ceiling.allowed_models.iter().map(String::as_str).collect());
    let priced_only = catalog.mode == "new-api" || ceiling.monthly_budget_micros.is_some();

    Ok(plans
        .iter()
        .map(|plan| {
            let allowed_models = if !ceiling.enabled {
                Vec::new()
            } else {
                plan.allowed_models
                    .iter()
                    .filter(|id| {
                        let Some(model) = by_id.get(id.as_str()) else {
                            return false;
                        };
                        if let Some(ref limit) = ceiling_set
                            && !limit.contains(id.as_str())
                        {
                            return false;
                        }
                        !(priced_only || plan.daily_budget_micros.is_some()) || model.priced
                    })
                    .cloned()
                    .collect()
            };
            Plan {
                level: plan.level,
                allowed_models,
                daily_tokens: plan.daily_tokens,
                daily_budget_micros: plan.daily_budget_micros,
                price_micros: plan.price_micros,
            }
        })
        .collect())
}

fn list_users(db: &Connection) -> Result<Vec<User>, ApiError> {
    let mut stmt = db.prepare(
        "SELECT id, name, email, CASE WHEN role='admin' THEN 'admin' ELSE 'user' END
         FROM auth_user ORDER BY rowid",
    )?;
    let users = stmt
        .query_map([], |row| {
            Ok(User {
                id: row.get(0)?,
                name: row.get(1)?,
                email: row.get(2)?,
                role: row.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(users)
}

fn verify_live_session(
    db: &Connection,
    state: &Snapshot,
    session: &AuthSession,
) -> Result<(), ApiError> {
    if state.instance_id != session.instance_id {
        return Err(UNAUTHORIZED);
    }
    let live = db
        .prepare_cached(
            "SELECT 1 FROM auth_session WHERE id=? AND userId=? AND julianday(expiresAt)>julianday('now')",
        )?
        .exists([&session.session_id, &session.user_id])?;
    if !live {
        return Err(UNAUTHORIZED);
    }
    Ok(())
}

fn require_admin(db: &Connection, user: &User) -> Result<(), ApiError> {
    if user.role != "admin" {
        return Err(ADMIN_ONLY);
    }
    let ok = db
        .prepare_cached("SELECT 1 FROM auth_user WHERE id=? AND role='admin'")?
        .exists([&user.id])?;
    if !ok {
        return Err(ADMIN_ONLY);
    }
    Ok(())
}

fn require_member(db: &Connection, id: &str) -> Result<User, ApiError> {
    db.query_row(
        "SELECT id, name, email, 'user' FROM auth_user WHERE id=? AND role<>'admin'",
        [id],
        |row| {
            Ok(User {
                id: row.get(0)?,
                name: row.get(1)?,
                email: row.get(2)?,
                role: row.get(3)?,
            })
        },
    )
    .optional()?
    .ok_or(MEMBER_ONLY)
}

fn notify(tx: &Transaction<'_>, user_id: &str, kind: &str, key: &str) -> Result<(), ApiError> {
    tx.prepare_cached(
        "INSERT INTO auth_changes(user_id, seq, kind, key)
         SELECT ?1, coalesce(max(seq), 0) + 1, ?2, ?3 FROM auth_changes WHERE user_id=?1",
    )?
    .execute([user_id, kind, key])?;
    Ok(())
}

fn announce(tx: &Transaction<'_>, user_id: &str) -> Result<(), ApiError> {
    notify(tx, user_id, "agent", "settings")?;
    let mut stmt = tx.prepare("SELECT id FROM auth_user WHERE role='admin'")?;
    let admins: Vec<String> = stmt
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for admin_id in admins {
        notify(tx, &admin_id, "agent", "membership")?;
    }
    Ok(())
}

fn member_json(
    db: &Connection,
    user: &User,
    policy: &MembershipPolicy,
    at_ms: i64,
) -> Result<Value, ApiError> {
    let status = member_status(db, &user.id, policy, at_ms)?;
    Ok(json!({
        "user": user,
        "level": status.level,
        "expiresAt": status.expires_at,
        "version": status.version,
        "managed": status.managed,
        "pending": status.pending,
    }))
}

fn admin_report(db: &Connection, catalog: &ModelCatalog) -> Result<Value, ApiError> {
    let model_ids = plan_model_ids(catalog);
    let policy = membership_policy(db, &model_ids)?;
    let now = now_ms();
    let members: Vec<Value> = list_users(db)?
        .into_iter()
        .filter(|u| u.role == "user")
        .map(|u| member_json(db, &u, &policy, now))
        .collect::<Result<_, _>>()?;
    Ok(json!({
        "policy": policy,
        "models": catalog.models,
        "members": members,
        "mode": catalog.mode,
    }))
}

fn personal_report(
    db: &Connection,
    catalog: &ModelCatalog,
    user: &User,
) -> Result<Value, ApiError> {
    let model_ids = plan_model_ids(catalog);
    let policy = membership_policy(db, &model_ids)?;
    let now = now_ms();
    let status = member_status(db, &user.id, &policy, now)?;
    let plans = offered_plans(db, catalog, &user.id, &policy.plans)?;
    let offered: HashSet<&str> = plans
        .iter()
        .flat_map(|p| p.allowed_models.iter().map(String::as_str))
        .collect();
    let models: Vec<Value> = catalog
        .models
        .iter()
        .filter(|m| offered.contains(m.id.as_str()))
        .map(|m| json!({ "id": m.id, "label": m.label }))
        .collect();
    let usage = daily_totals(db, &user.id, now)?;
    Ok(json!({
        "user": user,
        "level": status.level,
        "expiresAt": status.expires_at,
        "version": status.version,
        "managed": status.managed,
        "pending": status.pending,
        "policyVersion": policy.version,
        "plans": plans,
        "models": models,
        "usage": usage,
    }))
}

fn check_plan_available(
    db: &Connection,
    catalog: &ModelCatalog,
    policy: &MembershipPolicy,
    user_id: &str,
    level: MemberLevel,
) -> Result<(), ApiError> {
    let plans = offered_plans(db, catalog, user_id, &policy.plans)?;
    let target = plans.into_iter().find(|p| p.level == level);
    let unavailable = target.is_none_or(|p| {
        p.allowed_models.is_empty() || p.daily_tokens == Some(0) || p.daily_budget_micros == Some(0)
    });
    if unavailable {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "这个等级暂时没有可用模型，请联系管理员。",
        ));
    }
    Ok(())
}

fn run_idempotent_change<F>(
    tx: &Transaction<'_>,
    actor_id: &str,
    operation_id: &str,
    request_canonical: &str,
    write: F,
) -> Result<(), ApiError>
where
    F: FnOnce(&Transaction<'_>) -> Result<(), ApiError>,
{
    let prior: Option<(String, String)> = tx
        .query_row(
            "SELECT actor, request FROM membership_operations WHERE id=?",
            [operation_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((prior_actor, prior_req)) = prior {
        if prior_actor != actor_id || prior_req != request_canonical {
            return Err(CHANGED);
        }
        return Ok(());
    }
    write(tx)?;
    tx.execute(
        "INSERT INTO membership_operations(id, actor, request, result) VALUES (?, ?, ?, ?)",
        params![
            operation_id,
            actor_id,
            request_canonical,
            now_ms().to_string()
        ],
    )?;
    Ok(())
}

// ---------- Request Payloads ----------

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdatePolicyInput {
    operation_id: String,
    version: i64,
    enabled: bool,
    plans: Vec<Plan>,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum MemberAction {
    Set,
    Extend,
    Approve,
    Decline,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateMemberInput {
    operation_id: String,
    version: i64,
    action: MemberAction,
    level: MemberLevel,
    days: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpgradeRequestInput {
    operation_id: String,
    version: i64,
    policy_version: i64,
    level: MemberLevel,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CancelRequestInput {
    operation_id: String,
    version: i64,
    request_id: String,
}

fn valid_limit(val: Option<i64>) -> bool {
    val.is_none_or(|n| (0..=MAX_LIMIT).contains(&n))
}

fn validate_policy(
    input: &UpdatePolicyInput,
    catalog: &ModelCatalog,
) -> Result<MembershipPolicy, ApiError> {
    let available: HashMap<&str, &CatalogModel> =
        catalog.models.iter().map(|m| (m.id.as_str(), m)).collect();
    let gateway = catalog.mode == "new-api";
    let mut plans = Vec::with_capacity(LEVELS.len());
    for level in LEVELS {
        let Some(item) = input.plans.iter().find(|p| p.level == level) else {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "请为每个等级选择一种每日额度。",
            ));
        };
        if item.daily_budget_micros.is_none() == item.daily_tokens.is_none() {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "请为每个等级选择一种每日额度。",
            ));
        }
        if level == MemberLevel::Free && item.price_micros != Some(0) {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "免费等级的价格必须为零。",
            ));
        }
        let unique: HashSet<&str> = item.allowed_models.iter().map(String::as_str).collect();
        if unique.len() != item.allowed_models.len()
            || item
                .allowed_models
                .iter()
                .any(|id| !available.contains_key(id.as_str()))
        {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "请选择当前目录中的可用模型。",
            ));
        }
        if gateway
            && item
                .allowed_models
                .iter()
                .any(|id| !available.get(id.as_str()).is_some_and(|m| m.priced))
        {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "请先为所选模型同步 New API 价格。",
            ));
        }
        if item.daily_budget_micros.is_some()
            && item
                .allowed_models
                .iter()
                .any(|id| !available.get(id.as_str()).is_some_and(|m| m.priced))
        {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "请先为模型配置价格，或改为按 Token 设置每日额度。",
            ));
        }
        plans.push(item.clone());
    }
    Ok(MembershipPolicy {
        version: input.version + 1,
        enabled: input.enabled,
        plans,
    })
}

fn save_pending(
    tx: &Transaction<'_>,
    user_id: &str,
    next_version: i64,
    pending: Option<&Upgrade>,
) -> Result<(), ApiError> {
    let encoded = pending
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| INTERNAL_ERROR)?;
    tx.execute(
        "INSERT INTO membership_users(userId, version, enrolled, pending)
         VALUES (?1, ?2, 0, ?3)
         ON CONFLICT(userId) DO UPDATE SET version=excluded.version, pending=excluded.pending",
        params![user_id, next_version, encoded],
    )?;
    announce(tx, user_id)?;
    Ok(())
}

// ---------- HTTP Handlers ----------

async fn admin_overview(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(provider): Extension<Arc<dyn CatalogProvider>>,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    let catalog = provider.catalog()?;
    let report = spawn_blocking(move || -> Result<Value, ApiError> {
        let db = state.read_connection()?;
        verify_live_session(&db, &state, &session)?;
        require_admin(&db, &user)?;
        admin_report(&db, &catalog)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(report))
}

async fn admin_update_policy(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(provider): Extension<Arc<dyn CatalogProvider>>,
    uri: Uri,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    const BAD: ApiError = ApiError(
        StatusCode::BAD_REQUEST,
        "请检查各等级的额度、价格和可用模型。",
    );
    let catalog = provider.catalog()?;
    let input: Option<UpdatePolicyInput> = serde_json::from_slice(&body).ok();
    let path = uri.path().to_owned();

    let report = spawn_blocking(move || -> Result<Value, ApiError> {
        let mut db = state.write_connection()?;
        verify_live_session(&db, &state, &session)?;
        require_admin(&db, &user)?;
        let input = input.ok_or(BAD)?;
        if Uuid::parse_str(&input.operation_id).is_err()
            || input.version < 0
            || input.plans.len() != LEVELS.len()
            || input.plans.iter().any(|p| {
                p.allowed_models.is_empty()
                    || p.allowed_models.iter().any(String::is_empty)
                    || !valid_limit(p.daily_tokens)
                    || !valid_limit(p.daily_budget_micros)
                    || !valid_limit(p.price_micros)
            })
        {
            return Err(BAD);
        }
        let request_key = serde_json::to_string(&(&path, &input)).map_err(|_| INTERNAL_ERROR)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        run_idempotent_change(&tx, &user.id, &input.operation_id, &request_key, |tx| {
            let current = membership_policy(tx, &plan_model_ids(&catalog))?;
            if current.version != input.version {
                return Err(CHANGED);
            }
            let next = validate_policy(&input, &catalog)?;
            tx.execute(
                "INSERT OR REPLACE INTO membership_policy(id, policy) VALUES (1, ?)",
                [serde_json::to_string(&next).map_err(|_| INTERNAL_ERROR)?],
            )?;
            for u in list_users(tx)? {
                notify(tx, &u.id, "agent", "settings")?;
            }
            Ok(())
        })?;
        tx.commit()?;
        admin_report(&db, &catalog)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(report))
}

async fn admin_update_member(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(provider): Extension<Arc<dyn CatalogProvider>>,
    Path(member_id): Path<String>,
    uri: Uri,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    const BAD: ApiError = ApiError(StatusCode::BAD_REQUEST, "请核对会员等级和有效天数。");
    let catalog = provider.catalog()?;
    let input: Option<UpdateMemberInput> = serde_json::from_slice(&body).ok();
    let path = uri.path().to_owned();

    let report = spawn_blocking(move || -> Result<Value, ApiError> {
        let mut db = state.write_connection()?;
        verify_live_session(&db, &state, &session)?;
        require_admin(&db, &user)?;
        let input = input.ok_or(BAD)?;
        if Uuid::parse_str(&input.operation_id).is_err()
            || input.version < 0
            || !(0..=3650).contains(&input.days)
            || input
                .request_id
                .as_deref()
                .is_some_and(|r| Uuid::parse_str(r).is_err())
        {
            return Err(BAD);
        }
        let request_key = serde_json::to_string(&(&path, &input)).map_err(|_| INTERNAL_ERROR)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        run_idempotent_change(&tx, &user.id, &input.operation_id, &request_key, |tx| {
            let target_user = require_member(tx, &member_id)?;
            let policy = membership_policy(tx, &plan_model_ids(&catalog))?;
            let now = now_ms();
            let value = member_status(tx, &target_user.id, &policy, now)?;
            if value.version != input.version {
                return Err(CHANGED);
            }
            if matches!(input.action, MemberAction::Approve | MemberAction::Decline) {
                let Some(ref pending) = value.pending else {
                    return Err(CHANGED);
                };
                if input.request_id.as_deref() != Some(pending.id.as_str()) {
                    return Err(CHANGED);
                }
                if input.action == MemberAction::Decline {
                    return save_pending(tx, &target_user.id, value.version + 1, None);
                }
                if input.level != pending.level {
                    return Err(CHANGED);
                }
            }
            if input.action == MemberAction::Extend
                && (value.level != input.level || input.level == MemberLevel::Free)
            {
                return Err(CHANGED);
            }
            if (input.level == MemberLevel::Free) != (input.days == 0) {
                return Err(ApiError(StatusCode::BAD_REQUEST, "请核对会员有效天数。"));
            }
            if input.level != MemberLevel::Free {
                check_plan_available(tx, &catalog, &policy, &target_user.id, input.level)?;
            }
            let renew = input.action == MemberAction::Extend
                || (input.action == MemberAction::Approve && value.level == input.level);
            let start = if renew {
                value.expires_at.unwrap_or(now)
            } else {
                now
            };
            let expires_at = if input.level == MemberLevel::Free {
                None
            } else {
                Some(start + input.days * DAY_MS)
            };
            tx.execute(
                "INSERT INTO membership_users(userId, level, expiresAt, version, enrolled, pending)
                 VALUES (?1, ?2, ?3, ?4, 1, NULL)
                 ON CONFLICT(userId) DO UPDATE SET
                   level=excluded.level,
                   expiresAt=excluded.expiresAt,
                   version=excluded.version,
                   enrolled=1,
                   pending=NULL",
                params![
                    &target_user.id,
                    input.level.as_str(),
                    expires_at,
                    value.version + 1
                ],
            )?;
            announce(tx, &target_user.id)?;
            Ok(())
        })?;
        tx.commit()?;
        admin_report(&db, &catalog)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(report))
}

async fn get_membership(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(provider): Extension<Arc<dyn CatalogProvider>>,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    let catalog = provider.catalog()?;
    let report = spawn_blocking(move || -> Result<Value, ApiError> {
        let db = state.read_connection()?;
        verify_live_session(&db, &state, &session)?;
        let member = require_member(&db, &user.id)?;
        personal_report(&db, &catalog, &member)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(report))
}

async fn request_upgrade(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(provider): Extension<Arc<dyn CatalogProvider>>,
    uri: Uri,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    const BAD: ApiError = ApiError(StatusCode::BAD_REQUEST, "请选择要申请的等级。");
    let catalog = provider.catalog()?;
    let input: Option<UpgradeRequestInput> = serde_json::from_slice(&body).ok();
    let path = uri.path().to_owned();

    let report = spawn_blocking(move || -> Result<Value, ApiError> {
        let mut db = state.write_connection()?;
        verify_live_session(&db, &state, &session)?;
        let member = require_member(&db, &user.id)?;
        let input = input.ok_or(BAD)?;
        if Uuid::parse_str(&input.operation_id).is_err()
            || input.version < 0
            || input.policy_version < 0
            || input.level == MemberLevel::Free
        {
            return Err(BAD);
        }
        let request_key = serde_json::to_string(&(&path, &input)).map_err(|_| INTERNAL_ERROR)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        run_idempotent_change(&tx, &member.id, &input.operation_id, &request_key, |tx| {
            let policy = membership_policy(tx, &plan_model_ids(&catalog))?;
            let now = now_ms();
            let value = member_status(tx, &member.id, &policy, now)?;
            if value.version != input.version
                || policy.version != input.policy_version
                || value.pending.is_some()
                || input.level.rank() < value.level.rank()
            {
                return Err(CHANGED);
            }
            check_plan_available(tx, &catalog, &policy, &member.id, input.level)?;
            let pending = Upgrade {
                id: input.operation_id.clone(),
                level: input.level,
                requested_at: now,
            };
            save_pending(tx, &member.id, value.version + 1, Some(&pending))
        })?;
        tx.commit()?;
        personal_report(&db, &catalog, &member)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(report))
}

async fn cancel_upgrade(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(provider): Extension<Arc<dyn CatalogProvider>>,
    uri: Uri,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    const BAD: ApiError = ApiError(StatusCode::BAD_REQUEST, "请确认要撤销的申请。");
    let catalog = provider.catalog()?;
    let input: Option<CancelRequestInput> = serde_json::from_slice(&body).ok();
    let path = uri.path().to_owned();

    let report = spawn_blocking(move || -> Result<Value, ApiError> {
        let mut db = state.write_connection()?;
        verify_live_session(&db, &state, &session)?;
        let member = require_member(&db, &user.id)?;
        let input = input.ok_or(BAD)?;
        if Uuid::parse_str(&input.operation_id).is_err()
            || Uuid::parse_str(&input.request_id).is_err()
            || input.version < 0
        {
            return Err(BAD);
        }
        let request_key = serde_json::to_string(&(&path, &input)).map_err(|_| INTERNAL_ERROR)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        run_idempotent_change(&tx, &member.id, &input.operation_id, &request_key, |tx| {
            let policy = membership_policy(tx, &plan_model_ids(&catalog))?;
            let value = member_status(tx, &member.id, &policy, now_ms())?;
            if value.version != input.version
                || value.pending.as_ref().map(|p| p.id.as_str()) != Some(input.request_id.as_str())
            {
                return Err(CHANGED);
            }
            save_pending(tx, &member.id, value.version + 1, None)
        })?;
        tx.commit()?;
        personal_report(&db, &catalog, &member)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(report))
}

/// Build the membership router using `EnvCatalogProvider`.
#[allow(private_interfaces)]
pub fn router() -> Router<Snapshot> {
    router_with_catalog(Arc::new(EnvCatalogProvider))
}

/// Build the membership router with an explicit `CatalogProvider`.
#[allow(private_interfaces)]
pub fn router_with_catalog(provider: Arc<dyn CatalogProvider>) -> Router<Snapshot> {
    Router::new()
        .route("/api/admin/membership", get(admin_overview))
        .route("/api/admin/membership/policy", post(admin_update_policy))
        .route(
            "/api/admin/membership/members/{id}",
            post(admin_update_member),
        )
        .route("/api/membership", get(get_membership))
        .route("/api/membership/request", post(request_upgrade))
        .route("/api/membership/cancel", post(cancel_upgrade))
        .layer(Extension(provider))
}
