//! Business SaaS Core, Unified Command Gateway, CSCAP Unforgeable Approval Protocol,
//! Vivian Club Golden Scenario Packs, and Streaming Business Agent Assistant (ADRs 0027 & 0028).
pub mod assistant;
pub mod cscap;
pub mod gateway;
pub mod models;
pub mod scenarios;
pub mod template;
#[cfg(test)]
mod tests;

use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    Extension, Json, Router,
    extract::FromRequestParts,
    http::{StatusCode, request::Parts},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    ApiError, AuthSession, PrincipalKind, Snapshot, UNAUTHORIZED, VerifiedIdentity, check_expected,
    jobs::JobScheduler, models::ModelRuntime, pi_supervisor::PiSupervisor,
};

#[allow(dead_code)]
pub(crate) fn router_with_scheduler(scheduler: Arc<JobScheduler>) -> Router<Snapshot> {
    router().layer(Extension(scheduler))
}

pub(crate) fn router_with_runtime(
    scheduler: Arc<JobScheduler>,
    models: Arc<ModelRuntime>,
    supervisor: PiSupervisor,
) -> Router<Snapshot> {
    let assistant_rt = assistant::AssistantRuntime::new(models, supervisor, scheduler.clone());
    router()
        // Streaming Business Agent Assistant + Session Store
        .route(
            "/api/business/assistant/sessions",
            get(assistant::list_sessions),
        )
        .route(
            "/api/business/assistant/sessions/{sessionId}",
            get(assistant::get_session).delete(assistant::delete_session),
        )
        .route(
            "/api/business/assistant/cancel",
            post(assistant::cancel_run),
        )
        .route(
            "/api/business/assistant/stream",
            post(assistant::stream_chat),
        )
        .layer(Extension(scheduler))
        .layer(Extension(assistant_rt))
}

pub(crate) fn router() -> Router<Snapshot> {
    Router::new()
        // Hard-separated Agent Delegated Tokens (HumanInteractive ONLY)
        .route(
            "/api/auth/agent-tokens",
            post(cscap::create_agent_token).get(cscap::list_agent_tokens),
        )
        .route(
            "/api/auth/agent-tokens/{id}",
            delete(cscap::revoke_agent_token),
        )
        // P-256 Approval Keys (HumanInteractive ONLY)
        .route(
            "/api/approvals/keys",
            post(cscap::register_approval_key).get(cscap::list_approval_keys),
        )
        .route(
            "/api/approvals/keys/{id}",
            delete(cscap::revoke_approval_key),
        )
        // CSCAP Approval Intents
        .route("/api/approvals", get(cscap::list_approvals))
        .route("/api/approvals/{id}", get(cscap::get_approval))
        .route("/api/approvals/{id}/cancel", post(cscap::cancel_approval))
        .route(
            "/api/approvals/{id}/challenge",
            get(cscap::get_approval_challenge),
        )
        .route("/api/approvals/{id}/confirm", post(cscap::confirm_approval))
        // Unified Business Command Gateway
        .route("/api/business/catalog", get(gateway::catalog))
        .route(
            "/api/business/commands/{commandId}/preview",
            post(gateway::preview_command),
        )
        .route(
            "/api/business/commands/{commandId}/execute",
            post(gateway::execute_command),
        )
        // Ergonomic R0 read helpers backed by the exact same gateway query logic
        .route("/api/business/describe", get(gateway::rest_describe))
        .route("/api/business/employees", get(gateway::rest_employees))
        .route("/api/business/members", get(gateway::rest_members))
        .route("/api/business/services", get(gateway::rest_services))
        .route(
            "/api/business/appointments",
            get(gateway::rest_appointments),
        )
        .route("/api/business/tasks", get(gateway::rest_tasks))
        .route("/api/business/audit", get(gateway::rest_audit))
        // Vivian Club Golden Scenario Packs
        .route("/api/business/scenarios", get(scenarios::list_scenarios))
        .route(
            "/api/business/scenarios/reset",
            post(scenarios::reset_scenario),
        )
        .route(
            "/api/business/scenarios/{packId}/load",
            post(scenarios::load_scenario),
        )
}

#[derive(Debug)]
pub struct BusinessError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    pub details: Option<Value>,
}

impl BusinessError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, message)
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "unauthorized", message)
    }

    pub fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, code, message)
    }

    pub fn not_found(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, code, message)
    }

    pub fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, code, message)
    }

    pub fn gone(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::GONE, code, message)
    }

    pub fn internal() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "服务暂时无法完成请求，请稍后重试",
        )
    }
}

impl From<ApiError> for BusinessError {
    fn from(err: ApiError) -> Self {
        let code = match err.0 {
            StatusCode::UNAUTHORIZED => "unauthorized",
            StatusCode::FORBIDDEN => "forbidden",
            StatusCode::NOT_FOUND => "not_found",
            StatusCode::CONFLICT => "conflict",
            StatusCode::BAD_REQUEST => "bad_request",
            _ => "internal_error",
        };
        Self::new(err.0, code, err.1)
    }
}

impl From<rusqlite::Error> for BusinessError {
    fn from(_: rusqlite::Error) -> Self {
        Self::internal()
    }
}

impl IntoResponse for BusinessError {
    fn into_response(self) -> Response {
        let mut body = Map::new();
        body.insert("error".into(), Value::String(self.message));
        body.insert("code".into(), Value::String(self.code.into()));
        if let Some(Value::Object(extra)) = self.details {
            for (k, v) in extra {
                body.insert(k, v);
            }
        } else if let Some(extra) = self.details {
            body.insert("details".into(), extra);
        }
        (self.status, Json(Value::Object(body))).into_response()
    }
}

pub(crate) type BusinessResult<T> = Result<T, BusinessError>;

#[derive(Clone)]
pub(crate) struct RequestPrincipal {
    pub session: AuthSession,
    pub principal: PrincipalKind,
}

impl FromRequestParts<Snapshot> for RequestPrincipal {
    type Rejection = BusinessError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Snapshot,
    ) -> Result<Self, Self::Rejection> {
        let identity = parts
            .extensions
            .get::<VerifiedIdentity>()
            .ok_or_else(|| BusinessError::unauthorized(UNAUTHORIZED.1))?;
        let session = parts
            .extensions
            .get::<AuthSession>()
            .ok_or_else(|| BusinessError::unauthorized(UNAUTHORIZED.1))?;
        if identity.instance_id != state.instance_id
            || session.instance_id != state.instance_id
            || identity.user_id != session.user_id
        {
            return Err(BusinessError::unauthorized(UNAUTHORIZED.1));
        }
        check_expected(&parts.headers, &identity.user_id)?;

        let principal = match parts.extensions.get::<PrincipalKind>() {
            Some(kind) => kind.clone(),
            None => {
                // Fail-closed if an agent session ID somehow arrived without a PrincipalKind extension.
                if session.is_agent_session() {
                    return Err(BusinessError::unauthorized(UNAUTHORIZED.1));
                }
                if let Some(run_id) = session.session_id.strip_prefix("pi:") {
                    PrincipalKind::PiServerRun {
                        run_id: run_id.to_owned(),
                    }
                } else {
                    PrincipalKind::HumanInteractive
                }
            }
        };

        Ok(Self {
            session: session.clone(),
            principal,
        })
    }
}

#[derive(Clone, Debug)]
pub(crate) struct VerifiedActor {
    pub instance_id: String,
    pub user_id: String,
    pub session_id: String,
    pub auth_role: String,
    pub business_roles: HashSet<String>,
    pub principal: PrincipalKind,
}

impl VerifiedActor {
    pub fn is_human_interactive(&self) -> bool {
        self.principal.is_human_interactive()
            && !self.session_id.starts_with("vba:")
            && !self.session_id.starts_with("pi:")
    }

    pub fn is_admin_or_manager(&self) -> bool {
        self.auth_role == "admin"
            || self.business_roles.contains("owner")
            || self.business_roles.contains("manager")
            || self.business_roles.contains("ops")
    }

    pub fn has_any_business_access(&self) -> bool {
        self.is_admin_or_manager() || !self.business_roles.is_empty()
    }

    pub fn require_human_interactive(&self) -> BusinessResult<()> {
        if !self.is_human_interactive() {
            return Err(BusinessError::forbidden(
                "human_interactive_required",
                "此操作仅允许真人交互会话执行，禁止 Agent 或委托令牌调用",
            ));
        }
        Ok(())
    }

    pub fn require_admin_or_manager(&self) -> BusinessResult<()> {
        if !self.is_admin_or_manager() {
            return Err(BusinessError::forbidden(
                "forbidden_business_role",
                "该操作需要管理员或主管角色权限",
            ));
        }
        Ok(())
    }
}

pub(crate) fn verify_live_principal(
    conn: &Connection,
    req: &RequestPrincipal,
) -> BusinessResult<VerifiedActor> {
    let now = now_ms()?;
    let auth_role: String = match &req.principal {
        PrincipalKind::HumanInteractive => {
            if req.session.is_agent_session() || req.session.is_pi_run_session() {
                return Err(BusinessError::forbidden(
                    "human_interactive_required",
                    "无效的主体令牌类型",
                ));
            }
            conn.prepare_cached(
                "SELECT CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END
                 FROM auth_session s JOIN auth_user u ON u.id=s.userId
                 WHERE s.id=?1 AND s.userId=?2
                   AND julianday(s.expiresAt)>julianday('now')
                   AND (SELECT id FROM instance)=?3",
            )?
            .query_row(
                params![
                    req.session.session_id,
                    req.session.user_id,
                    req.session.instance_id
                ],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| BusinessError::unauthorized(UNAUTHORIZED.1))?
        }
        PrincipalKind::AgentDelegated { token_id, .. } => conn
            .prepare_cached(
                "SELECT CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END
                 FROM auth_agent_tokens t JOIN auth_user u ON u.id=t.user_id
                 WHERE t.token_id=?1 AND t.user_id=?2
                   AND t.revoked_at IS NULL
                   AND t.expires_at > ?3
                   AND (SELECT id FROM instance)=?4",
            )?
            .query_row(
                params![token_id, req.session.user_id, now, req.session.instance_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| BusinessError::unauthorized("委托令牌无效、已撤销或已过期"))?,
        PrincipalKind::PiServerRun { .. } => conn
            .prepare_cached(
                "SELECT CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END
                 FROM auth_user u
                 WHERE u.id=?1 AND (SELECT id FROM instance)=?2",
            )?
            .query_row(params![req.session.user_id, req.session.instance_id], |r| {
                r.get(0)
            })
            .optional()?
            .ok_or_else(|| BusinessError::unauthorized(UNAUTHORIZED.1))?,
    };

    let mut business_roles = HashSet::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT role FROM business_role_bindings
             WHERE subject_kind='user' AND subject_id=?1 AND revoked_at IS NULL",
        )?;
        let rows = stmt.query_map([&req.session.user_id], |row| row.get::<_, String>(0))?;
        for r in rows {
            business_roles.insert(r?);
        }
    }
    if let Some(emp_role) = conn
        .prepare_cached(
            "SELECT role FROM business_employees WHERE account_id=?1 AND status='active'",
        )?
        .query_row([&req.session.user_id], |row| row.get::<_, String>(0))
        .optional()?
    {
        business_roles.insert(emp_role);
    }
    let has_bound_member: bool = conn
        .prepare_cached(
            "SELECT 1 FROM business_members WHERE account_id=?1 AND status<>'archived' LIMIT 1",
        )?
        .exists([&req.session.user_id])?;
    if has_bound_member {
        business_roles.insert("member".to_owned());
    }
    let has_space_member: bool = conn
        .prepare_cached(
            "SELECT 1 FROM data_space_members WHERE user_id=?1 AND revoked_at IS NULL LIMIT 1",
        )?
        .exists([&req.session.user_id])?;
    if has_space_member {
        business_roles.insert("space_member".to_owned());
    }

    Ok(VerifiedActor {
        instance_id: req.session.instance_id.clone(),
        user_id: req.session.user_id.clone(),
        session_id: req.session.session_id.clone(),
        auth_role,
        business_roles,
        principal: req.principal.clone(),
    })
}

pub(crate) fn now_ms() -> BusinessResult<i64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| BusinessError::internal())?
        .as_millis() as i64)
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Deterministic canonical JSON (lexicographically sorted object keys recursively),
/// immune to `serde_json`'s `preserve_order` feature.
pub(crate) fn canonical_json(value: &Value) -> String {
    let normalized = canonicalize_value(value);
    serde_json::to_string(&normalized).expect("canonical JSON serialization never fails")
}

fn canonicalize_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let sorted: BTreeMap<&String, Value> = map
                .iter()
                .map(|(k, v)| (k, canonicalize_value(v)))
                .collect();
            let mut out = Map::with_capacity(sorted.len());
            for (k, v) in sorted {
                out.insert(k.clone(), v);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_value).collect()),
        other => other.clone(),
    }
}

const SENSITIVE_KEYS: &[&str] = &[
    "token",
    "nonce",
    "secret",
    "password",
    "private_key",
    "privatekey",
    "signature",
    "authorization",
    "cookie",
    "apikey",
    "api_key",
];

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    SENSITIVE_KEYS.iter().any(|needle| lower.contains(needle))
}

pub(crate) fn sanitize_audit_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                if is_sensitive_key(k) {
                    out.insert(k.clone(), Value::String("[REDACTED]".into()));
                } else {
                    out.insert(k.clone(), sanitize_audit_value(v));
                }
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(sanitize_audit_value).collect()),
        Value::String(s) => Value::String(sanitize_audit_text(s)),
        other => other.clone(),
    }
}

pub(crate) fn sanitize_audit_text(text: &str) -> String {
    if text.contains("vba_") || text.contains("Bearer ") || text.contains("BEGIN PRIVATE KEY") {
        "[REDACTED]".to_owned()
    } else {
        text.to_owned()
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn write_audit_log(
    tx: &Transaction<'_>,
    command_id: &str,
    risk_tier: &str,
    actor: &VerifiedActor,
    source: &str,
    approval_id: Option<&str>,
    receipt_id: Option<&str>,
    target_kind: &str,
    target_id: &str,
    summary: &str,
    diff: &Value,
    status: &str,
    now: i64,
) -> BusinessResult<String> {
    let audit_id = format!("aud_{}", Uuid::new_v4().simple());
    let sanitized_diff = sanitize_audit_value(diff);
    let diff_json = serde_json::to_string(&sanitized_diff).unwrap_or_else(|_| "{}".into());
    let safe_summary = sanitize_audit_text(summary);
    tx.execute(
        "INSERT INTO business_audit_log(
            audit_id, command_id, risk_tier, actor_user_id, principal_kind,
            source, approval_id, receipt_id, target_kind, target_id,
            summary, diff_json, status, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            audit_id,
            command_id,
            risk_tier,
            actor.user_id,
            actor.principal.as_label(),
            source,
            approval_id,
            receipt_id,
            target_kind,
            target_id,
            safe_summary,
            diff_json,
            status,
            now,
        ],
    )?;
    Ok(audit_id)
}

pub(crate) fn json_field_or_empty_obj(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or_else(|_| json!({}))
}
