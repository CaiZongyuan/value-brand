pub(crate) mod credentials;
mod store;

use std::{
    collections::HashMap,
    env,
    error::Error,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{ConnectInfo, DefaultBodyLimit, RawQuery, Request, State},
    http::{
        HeaderMap, StatusCode, Uri,
        header::{AUTHORIZATION, USER_AGENT},
    },
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, SecondsFormat};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::{sync::Semaphore, task::spawn_blocking};

use crate::{
    ApiError, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User, VerifiedIdentity, check_expected,
    client_address,
};
use credentials::Cookies;

const INVALID_LOGIN: ApiError = ApiError(StatusCode::UNAUTHORIZED, "邮箱或密码错误");
const UNAVAILABLE: ApiError = ApiError(StatusCode::SERVICE_UNAVAILABLE, "登录服务暂时不可用");
const LIMITED: ApiError = ApiError(StatusCode::TOO_MANY_REQUESTS, "登录过于频繁，请稍后再试");
const REVOKE_FAILED: ApiError = ApiError(StatusCode::SERVICE_UNAVAILABLE, "会话撤销失败，请重试");

/// Hard separation of authenticated principals (ADR 0028 CSCAP).
/// Only `HumanInteractive` may issue agent tokens, register approval keys, or view/confirm CSCAP challenges.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub enum PrincipalKind {
    #[default]
    HumanInteractive,
    AgentDelegated {
        token_id: String,
        max_risk_tier: String,
    },
    PiServerRun {
        run_id: String,
    },
}

impl PrincipalKind {
    pub fn is_human_interactive(&self) -> bool {
        matches!(self, Self::HumanInteractive)
    }

    pub fn as_label(&self) -> &'static str {
        match self {
            Self::HumanInteractive => "human_interactive",
            Self::AgentDelegated { .. } => "agent_delegated",
            Self::PiServerRun { .. } => "pi_server_run",
        }
    }
}

/// Request-scoped identity. Recheck session_id and user_id at commit or when streaming.
/// Existing 5 public fields stay backward-compatible; `PrincipalKind` is attached alongside
/// `AuthSession` in Axum request extensions by `auth::authenticate`.
#[derive(Clone)]
pub struct AuthSession {
    pub instance_id: String,
    pub user_id: String,
    pub session_id: String,
    pub expires_at: String,
    pub role: String,
}

impl AuthSession {
    pub fn is_agent_session(&self) -> bool {
        self.session_id.starts_with("vba:")
    }

    pub fn is_pi_run_session(&self) -> bool {
        self.session_id.starts_with("pi:")
    }
}

fn extract_agent_bearer(headers: &HeaderMap) -> Option<Result<String, ApiError>> {
    let header = headers.get(AUTHORIZATION)?;
    if headers.get_all(AUTHORIZATION).iter().count() != 1 {
        return Some(Err(UNAUTHORIZED));
    }
    let Ok(raw) = header.to_str() else {
        return None;
    };
    let (scheme, value) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("Bearer") {
        return None;
    }
    let token = value.trim();
    if token.starts_with("vba_") {
        Some(Ok(token.to_owned()))
    } else {
        None
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credentials {
    email: String,
    password: String,
    remember_me: Option<bool>,
}

struct Auth {
    state: Snapshot,
    cookies: Cookies,
    hashing: Arc<Semaphore>,
    attempts: Option<Mutex<HashMap<IpAddr, (Instant, u8)>>>,
}

impl Auth {
    fn load(state: &Snapshot, secure: bool) -> Result<Self, Box<dyn Error>> {
        let db = state
            .read_connection()
            .map_err(|_| "cannot open authentication database")?;
        store::validate_schema(&db)?;
        let production = env::var("NODE_ENV").as_deref() == Ok("production");
        let configured = env::var("BETTER_AUTH_SECRET")
            .ok()
            .filter(|s| !s.is_empty());
        if production {
            if !secure
                || configured
                    .as_ref()
                    .is_none_or(|s| s.encode_utf16().count() < 32)
            {
                return Err("production requires HTTPS BETTER_AUTH_URL and a 32+ character BETTER_AUTH_SECRET".into());
            }
            if db
                .prepare("SELECT 1 FROM auth_local WHERE demo=1")?
                .exists([])?
            {
                return Err("development accounts cannot be used in production".into());
            }
            if !db
                .prepare("SELECT 1 FROM auth_user WHERE role='admin'")?
                .exists([])?
            {
                return Err("initialize an administrator before switching to HTTP mode".into());
            }
            let signing = env::var("CENTRIFUGO_TOKEN_SECRET")
                .ok()
                .filter(|v| !v.is_empty());
            let publishing = env::var("CENTRIFUGO_API_KEY")
                .ok()
                .filter(|v| !v.is_empty());
            if signing == configured
                || publishing == configured
                || (signing.is_some() && signing == publishing)
            {
                return Err("authentication and notification secrets must differ".into());
            }
        }
        let secret = match configured {
            Some(secret) => secret,
            None => db
                .query_row("SELECT secret FROM auth_local WHERE id=1", [], |row| {
                    row.get::<_, String>(0)
                })
                .optional()?
                .filter(|value| !value.is_empty())
                .ok_or("missing instance cookie signing key")?,
        };
        Ok(Self {
            state: state.clone(),
            cookies: Cookies::new(&secret, secure)?,
            hashing: Arc::new(Semaphore::new(4)),
            attempts: production.then(|| Mutex::new(HashMap::new())),
        })
    }

    fn limit(&self, address: IpAddr) -> Result<(), ApiError> {
        // Better Auth's production sign-in limit is three attempts per ten seconds.
        if let Some(attempts) = &self.attempts {
            let mut attempts = attempts.lock().map_err(|_| UNAVAILABLE)?;
            attempts.retain(|_, (start, _)| start.elapsed() < Duration::from_secs(10));
            let (_, count) = attempts.entry(address).or_insert((Instant::now(), 0));
            if *count >= 3 {
                return Err(LIMITED);
            }
            *count += 1;
        }
        Ok(())
    }

    async fn session(
        &self,
        headers: &HeaderMap,
        refresh: bool,
    ) -> Result<Option<store::Login>, ApiError> {
        let Some(token) = self.cookies.token(headers) else {
            return Ok(None);
        };
        let refresh = refresh && !self.cookies.temporary(headers);
        let state = self.state.clone();
        let headers = headers.clone();
        spawn_blocking(move || store::resolve_with_pool(&state, &token, &headers, refresh))
            .await
            .map_err(|_| INTERNAL_ERROR)?
    }

    async fn resolve_agent_token(
        &self,
        token: &str,
        headers: &HeaderMap,
    ) -> Result<Option<(AuthSession, User, PrincipalKind)>, ApiError> {
        let token_hash = hex::encode(Sha256::digest(token.as_bytes()));
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| INTERNAL_ERROR)?
            .as_millis() as i64;
        let state = self.state.clone();
        let headers = headers.clone();
        spawn_blocking(
            move || -> Result<Option<(AuthSession, User, PrincipalKind)>, ApiError> {
                let db = state.read_connection()?;
                let row = db
                    .prepare_cached(
                        "SELECT t.token_id, t.user_id, t.max_risk_tier, t.expires_at,
                            u.name, u.email,
                            CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END AS role
                     FROM auth_agent_tokens t
                     JOIN auth_user u ON u.id = t.user_id
                     WHERE t.token_hash = ?1
                       AND t.revoked_at IS NULL
                       AND t.expires_at > ?2
                       AND (SELECT id FROM instance) = ?3",
                    )?
                    .query_row(params![token_hash, now_ms, &state.instance_id], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, i64>(3)?,
                            row.get::<_, String>(4)?,
                            row.get::<_, String>(5)?,
                            row.get::<_, String>(6)?,
                        ))
                    })
                    .optional()?;
                let Some((token_id, user_id, max_risk_tier, expires_ms, name, email, role)) = row
                else {
                    return Ok(None);
                };
                check_expected(&headers, &user_id)?;
                let expires_at = DateTime::from_timestamp_millis(expires_ms)
                    .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
                    .unwrap_or_else(|| expires_ms.to_string());
                let session = AuthSession {
                    instance_id: state.instance_id.clone(),
                    user_id: user_id.clone(),
                    session_id: format!("vba:{token_id}"),
                    expires_at,
                    role: role.clone(),
                };
                let user = User {
                    id: user_id,
                    name,
                    email,
                    role,
                };
                let principal = PrincipalKind::AgentDelegated {
                    token_id,
                    max_risk_tier,
                };
                Ok(Some((session, user, principal)))
            },
        )
        .await
        .map_err(|_| INTERNAL_ERROR)?
    }
}

async fn login(
    State(auth): State<Arc<Auth>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: Credentials = serde_json::from_slice(&body)
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "请输入邮箱和密码"))?;
    if input.password.encode_utf16().count() > 128 {
        return Err(INVALID_LOGIN);
    }
    let direct = uri.path() == "/api/auth/sign-in/email";
    let remember = !direct || input.remember_me.unwrap_or(true);
    let address = client_address(peer.ip(), &headers);
    let agent = headers
        .get(USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    auth.limit(address)?;
    let permit = auth
        .hashing
        .clone()
        .try_acquire_owned()
        .map_err(|_| LIMITED)?;
    let state = auth.state.clone();
    // Keep the memory permit until scrypt finishes, even if the caller disconnects.
    let login = spawn_blocking(move || {
        let _permit = permit;
        store::sign_in(&state, input, remember, address.to_string(), agent)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
    .map_err(|error| {
        if error.0.is_server_error() {
            UNAVAILABLE
        } else {
            error
        }
    })?;
    let token = &login.session.token;
    let mut response = if direct {
        Json(json!({"redirect": false, "user":login.user, "token":token}))
    } else {
        Json(json!({"user":login.user.profile, "token":token}))
    }
    .into_response();
    auth.cookies.issue(response.headers_mut(), token, remember);
    if remember && auth.cookies.temporary(&headers) {
        auth.cookies.remember(response.headers_mut());
    }
    Ok(response)
}

async fn logout(State(auth): State<Arc<Auth>>, headers: HeaderMap) -> Result<Response, ApiError> {
    if extract_agent_bearer(&headers).is_some() {
        return Ok(Json(json!({"success":true})).into_response());
    }
    let mut revoked = None;
    if let Some(token) = auth.cookies.token(&headers) {
        let state = auth.state.clone();
        let request_headers = headers.clone();
        revoked = spawn_blocking(move || {
            store::revoke(&state, &token, &request_headers).map(|deleted| deleted.then_some(token))
        })
        .await
        .map_err(|_| REVOKE_FAILED)?
        .map_err(|error| {
            if error.0.is_server_error() {
                REVOKE_FAILED
            } else {
                error
            }
        })?;
    }
    let mut response = Json(json!({"success":true})).into_response();
    if auth.cookies.should_clear(&headers, revoked.as_deref()) {
        auth.cookies.clear(response.headers_mut());
    }
    Ok(response)
}

async fn get_session(
    State(auth): State<Arc<Auth>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Response, ApiError> {
    if extract_agent_bearer(&headers).is_some() {
        return Ok(Json(Option::<()>::None).into_response());
    }
    let disabled = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .any(|(key, value)| key == "disableRefresh" && (value == "true" || value == "1"));
    let login = auth.session(&headers, !disabled).await?;
    let mut response = Json(&login).into_response();
    if let Some(login) = login
        && login.renewed
        && !headers.contains_key(AUTHORIZATION)
    {
        auth.cookies
            .issue(response.headers_mut(), &login.session.token, true);
    }
    Ok(response)
}

async fn authenticate(
    State(auth): State<Arc<Auth>>,
    mut request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    if let Some(agent_bearer) = extract_agent_bearer(request.headers()) {
        let raw_token = agent_bearer?;
        let (identity, profile, principal) = auth
            .resolve_agent_token(&raw_token, request.headers())
            .await?
            .ok_or(UNAUTHORIZED)?;
        request.extensions_mut().insert(VerifiedIdentity {
            instance_id: identity.instance_id.clone(),
            user_id: identity.user_id.clone(),
        });
        request.extensions_mut().insert(identity);
        request.extensions_mut().insert(principal);
        request.extensions_mut().insert(profile);
        request.headers_mut().remove(AUTHORIZATION);
        request.headers_mut().remove(axum::http::header::COOKIE);
        return Ok(next.run(request).await);
    }

    let login = auth
        .session(request.headers(), true)
        .await?
        .ok_or(UNAUTHORIZED)?;
    let identity = login.identity(&auth.state.instance_id);
    request.extensions_mut().insert(VerifiedIdentity {
        instance_id: identity.instance_id.clone(),
        user_id: identity.user_id.clone(),
    });
    request.extensions_mut().insert(identity);
    request
        .extensions_mut()
        .insert(PrincipalKind::HumanInteractive);
    request.extensions_mut().insert(login.user.profile);
    let issue_cookie = login.renewed && !request.headers().contains_key(AUTHORIZATION);
    request.headers_mut().remove(AUTHORIZATION);
    request.headers_mut().remove(axum::http::header::COOKIE);
    let mut response = next.run(request).await;
    if issue_cookie {
        auth.cookies
            .issue(response.headers_mut(), &login.session.token, true);
    }
    Ok(response)
}

pub(super) fn mount(
    state: &Snapshot,
    secure: bool,
    authenticated: Router,
) -> Result<Router, Box<dyn Error>> {
    let auth = Arc::new(Auth::load(state, secure)?);
    let public = Router::new()
        .route("/api/login", post(login))
        .route("/api/auth/sign-in/email", post(login))
        .route("/api/auth/get-session", get(get_session))
        .route("/api/logout", post(logout))
        .route("/api/auth/sign-out", post(logout))
        .layer(DefaultBodyLimit::max(8192))
        .with_state(auth.clone());
    let guard = middleware::from_fn_with_state(auth, authenticate);
    Ok(public.merge(authenticated.route_layer(guard)))
}
