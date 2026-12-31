pub(crate) mod credentials;
mod store;

use std::{
    collections::HashMap,
    env,
    error::Error,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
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
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::json;
use tokio::{sync::Semaphore, task::spawn_blocking};

use crate::{ApiError, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, VerifiedIdentity};
use credentials::Cookies;

const INVALID_LOGIN: ApiError = ApiError(StatusCode::UNAUTHORIZED, "邮箱或密码错误");
const UNAVAILABLE: ApiError = ApiError(StatusCode::SERVICE_UNAVAILABLE, "登录服务暂时不可用");
const LIMITED: ApiError = ApiError(StatusCode::TOO_MANY_REQUESTS, "登录过于频繁，请稍后再试");
const REVOKE_FAILED: ApiError = ApiError(StatusCode::SERVICE_UNAVAILABLE, "会话撤销失败，请重试");

/// Request-scoped identity. Recheck session_id and user_id at commit or when streaming.
#[derive(Clone)]
pub struct AuthSession {
    pub instance_id: String,
    pub user_id: String,
    pub session_id: String,
    pub expires_at: String,
    pub role: String,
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
            .db
            .lock()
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
        spawn_blocking(move || {
            let db = state.connection()?;
            store::resolve(&db, &state.instance_id, &token, &headers, refresh)
        })
        .await
        .map_err(|_| INTERNAL_ERROR)?
    }
}

fn client_address(peer: SocketAddr, headers: &HeaderMap) -> IpAddr {
    // Match registration-limit.ts. The bundled loopback proxy appends the actual peer.
    let address = peer.ip().to_canonical();
    if address.is_loopback()
        && let Some(forwarded) = headers
            .get_all("x-forwarded-for")
            .iter()
            .next_back()
            .and_then(|h| h.to_str().ok())
        && let Some(last) = forwarded
            .rsplit(',')
            .next()
            .and_then(|s| s.trim().parse().ok())
    {
        return last;
    }
    address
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
    let address = client_address(peer, &headers);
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
    standby: Router,
) -> Result<(Router, Router), Box<dyn Error>> {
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
    Ok((
        public.merge(authenticated.route_layer(guard.clone())),
        standby.route_layer(guard),
    ))
}
