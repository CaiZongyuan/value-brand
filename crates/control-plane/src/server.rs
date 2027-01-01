//! Both modes serve core APIs from the instance database. Only --instance starts the application worker.
use std::{
    env,
    error::Error,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Request, State},
    http::{
        HeaderValue, Method, StatusCode, Uri,
        header::{AUTHORIZATION, COOKIE, ORIGIN, REFERER, X_CONTENT_TYPE_OPTIONS},
    },
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tower::ServiceExt;
use tower_http::cors::CorsLayer;

use crate::{
    ApiError, Snapshot, auth,
    migrations::{self, InitOptions},
    no_store, read_routes,
    static_files::StaticSite,
    worker,
};

fn setting(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Product {
    name: String,
    assistant_name: Option<String>,
    modules: Vec<String>,
}

// Standalone and degraded routes must see the same build identity as Hono.
static PRODUCT: LazyLock<Result<Product, &'static str>> = LazyLock::new(|| {
    let source = match setting("VALUE_BRAND_PRODUCT").as_deref() {
        Some("blank") => include_str!("../../../products/blank.json"),
        Some("vivian") | None => include_str!("../../../products/vivian.json"),
        _ => return Err("unknown VALUE_BRAND_PRODUCT"),
    };
    serde_json::from_str(source).map_err(|_| "invalid product settings")
});

pub(crate) fn default_assistant() -> rusqlite::Result<&'static str> {
    let product = PRODUCT
        .as_ref()
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    Ok(product.assistant_name.as_deref().unwrap_or(&product.name))
}

fn origin(value: &str) -> Option<HeaderValue> {
    let uri = value.parse::<Uri>().ok()?;
    let scheme = uri.scheme_str()?;
    let authority = uri.authority()?.as_str();
    if !matches!(scheme, "http" | "https" | "app") || authority.contains('@') {
        return None;
    }
    HeaderValue::from_str(&format!("{scheme}://{authority}")).ok()
}

fn origins(base: &str, development: bool) -> Result<Vec<HeaderValue>, &'static str> {
    let extra = setting("TRUSTED_ORIGINS").unwrap_or_default();
    let mut allowed = vec![base, "https://localhost", "app://localhost"];
    allowed.extend(extra.split(',').map(str::trim).filter(|s| !s.is_empty()));
    if development {
        allowed.extend([
            "http://localhost",
            "http://localhost:4310",
            "http://127.0.0.1:4310",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
        ]);
    }
    allowed
        .into_iter()
        .map(|value| origin(value).ok_or("invalid authentication origin"))
        .collect()
}

async fn check_origin(
    State(allowed): State<Arc<Vec<HeaderValue>>>,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    if !matches!(
        *request.method(),
        Method::GET | Method::HEAD | Method::OPTIONS
    ) {
        let headers = request.headers();
        let forbidden = ApiError(StatusCode::FORBIDDEN, "请使用本实例的客户端访问");
        if headers.get_all(ORIGIN).iter().count() > 1
            || headers
                .get(ORIGIN)
                .is_some_and(|value| !allowed.contains(value))
        {
            return Err(forbidden);
        }
        let path = request.uri().path();
        let login = matches!(path, "/api/login" | "/api/auth/sign-in/email");
        let cookie_logout = matches!(path, "/api/logout" | "/api/auth/sign-out")
            && headers.contains_key(COOKIE)
            && !headers.contains_key(AUTHORIZATION);
        if login
            && headers
                .get("sec-fetch-site")
                .is_some_and(|v| v == "cross-site")
            && headers
                .get("sec-fetch-mode")
                .is_some_and(|v| v == "navigate")
        {
            return Err(forbidden);
        }
        if !headers.contains_key(ORIGIN)
            && (cookie_logout || (login && headers.contains_key(REFERER)))
        {
            let source = headers
                .get(REFERER)
                .and_then(|h| h.to_str().ok())
                .and_then(origin);
            if !source.is_some_and(|value| allowed.contains(&value)) {
                return Err(forbidden);
            }
        }
    }
    Ok(next.run(request).await)
}

async fn nosniff(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .entry(X_CONTENT_TYPE_OPTIONS)
        .or_insert(HeaderValue::from_static("nosniff"));
    response
}

fn server_version() -> String {
    // In an installation use the product release, otherwise report the standalone binary version.
    std::fs::read("package.json")
        .ok()
        .and_then(|data| serde_json::from_slice::<Value>(&data).ok())
        .filter(|package| package["name"] == "value-brand")
        .and_then(|package| package["version"].as_str().map(str::to_owned))
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned())
}

async fn ready(State(state): State<Snapshot>) -> impl IntoResponse {
    let result = tokio::task::spawn_blocking(move || -> Result<bool, ApiError> {
        if !state.db.is_writable() {
            return Ok(false);
        }
        let db = state.read_connection()?;
        Ok(db
            .prepare_cached("SELECT id FROM instance WHERE id = ?")?
            .exists([state.instance_id.as_str()])?)
    })
    .await;
    let ok = matches!(result, Ok(Ok(true)));
    let status = if ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (status, Json(json!({ "ok": ok })))
}

fn resolve_web_dist() -> Option<PathBuf> {
    let configured = setting("WEB_DIST_DIR").unwrap_or_else(|| "apps/web/dist".into());
    let path = PathBuf::from(configured);
    path.join("index.html").is_file().then_some(path)
}

#[cfg(test)]
pub(crate) fn router(path: &Path, worker: Option<worker::Endpoint>) -> Result<Router, Box<dyn Error>> {
    router_with_options(path, worker, resolve_web_dist(), false)
}

pub(crate) fn router_with_options(
    path: &Path,
    worker: Option<worker::Endpoint>,
    web_dist: Option<PathBuf>,
    dev_flag: bool,
) -> Result<Router, Box<dyn Error>> {
    let development = dev_flag || setting("NODE_ENV").as_deref() == Some("development");
    let base = setting("BETTER_AUTH_URL").unwrap_or_else(|| "http://127.0.0.1:4310".into());
    let allowed = origins(&base, development)?;
    let cors = CorsLayer::new()
        .allow_origin(allowed.clone())
        .allow_credentials(true)
        .allow_methods([
            Method::GET,
            Method::HEAD,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            AUTHORIZATION,
            axum::http::header::CONTENT_TYPE,
            "x-expected-user".parse()?,
            axum::http::header::RANGE,
            axum::http::header::IF_RANGE,
        ])
        .expose_headers([
            axum::http::header::ETAG,
            axum::http::header::ACCEPT_RANGES,
            axum::http::header::CONTENT_RANGE,
            axum::http::header::CONTENT_DISPOSITION,
            axum::http::header::RETRY_AFTER,
        ]);
    let product = PRODUCT.as_ref().map_err(|reason| *reason)?;
    let default_community = product.modules.iter().any(|module| module == "community");
    let community = setting("MODULES").map_or(default_community, |modules| modules != "empty");
    let state = Snapshot::writable(path, community)?;
    let mut capabilities = serde_json::Map::new();
    capabilities.insert("messageReceipt".into(), json!(true));
    capabilities.insert("realtimeSse".into(), json!(true));
    capabilities.insert("lightSpaces".into(), json!(true));
    capabilities.insert("memberInvitations".into(), json!(true));
    if crate::files::local() {
        capabilities.insert("media".into(), json!(true));
    }
    let info = json!({
        "id": state.instance_id,
        "name": setting("APP_NAME").as_deref().unwrap_or(&product.name),
        "version": 1,
        "serverVersion": server_version(),
        "protocolVersion": 1,
        "community": community,
        "development": development,
        "realtime": setting("REALTIME_URL"),
        "model": setting("MODEL_ID"),
        "capabilities": Value::Object(capabilities),
    });

    let dir = path
        .parent()
        .ok_or("missing database directory")?
        .to_path_buf();
    if worker.is_none() {
        crate::files::start(&state, &dir)?;
    }
    let authenticated = read_routes()
        .merge(crate::files::routes(dir))
        .merge(crate::spaces::routes())
        .merge(crate::registration::authenticated_routes())
        .with_state(state.clone())
        .merge(crate::events::routes(&state));
    let standby = crate::messaging::routes().with_state(state.clone());
    let (core, standby) =
        auth::mount(&state, base.starts_with("https://"), authenticated, standby)?;
    let standby = standby
        .route("/api/server-info", get(move || async move { Json(info) }))
        .fallback(|| async { ApiError(StatusCode::NOT_FOUND, "请求的接口不存在") });
    let api_fallback = worker::fallback(worker.clone(), standby, state.clone());
    let static_site = web_dist.as_deref().and_then(StaticSite::open);
    let fallback = match static_site {
        Some(site) => Router::new().fallback(move |request: Request| {
            let site = site.clone();
            let api_fallback = api_fallback.clone();
            async move {
                let path = request.uri().path();
                if path != "/api"
                    && !path.starts_with("/api/")
                    && matches!(*request.method(), Method::GET | Method::HEAD)
                {
                    return Ok::<_, std::convert::Infallible>(
                        site.serve(request.method(), path, request.headers()).await,
                    );
                }
                api_fallback.oneshot(request).await
            }
        }),
        None => api_fallback,
    };
    Ok(core
        .merge(
            crate::registration::public_routes()
                .route("/api/ready", get(ready))
                .with_state(state),
        )
        .route(
            "/api/health",
            get(move || async move {
                let assistant = worker.is_some_and(|w| w.borrow().is_some());
                Json(json!({"ok":true, "assistant":assistant}))
            }),
        )
        .fallback_service(fallback)
        .layer(middleware::from_fn_with_state(
            Arc::new(allowed),
            check_origin,
        ))
        .layer(cors)
        .layer(middleware::from_fn(no_store))
        .layer(middleware::from_fn(nosniff)))
}

pub async fn serve(path: &Path, address: Option<&str>) -> Result<(), Box<dyn Error>> {
    serve_with_dev(path, address, false).await
}

pub async fn serve_with_dev(
    path: &Path,
    address: Option<&str>,
    dev: bool,
) -> Result<(), Box<dyn Error>> {
    migrations::initialize_with_options(path, InitOptions::from_env(dev))?;
    listen(router_with_options(path, None, resolve_web_dist(), dev)?, address).await
}

pub async fn instance() -> Result<(), Box<dyn Error>> {
    instance_with_dev(false).await
}

pub async fn instance_with_dev(dev: bool) -> Result<(), Box<dyn Error>> {
    if setting("VALUE_BRAND_SPACE_WRITER").as_deref() == Some("hono") {
        return worker::legacy().await;
    }
    let dir = setting("DATA_DIR").unwrap_or_else(|| ".data".into());
    let path = Path::new(&dir).join("app.sqlite");
    migrations::initialize_with_options(&path, InitOptions::from_env(dev))?;

    let no_legacy_worker = matches!(
        setting("VALUE_BRAND_NO_LEGACY_WORKER").as_deref(),
        Some("1" | "true")
    );
    if no_legacy_worker {
        let app = router_with_options(&path, None, resolve_web_dist(), dev)?;
        return tokio::select! {
            result = listen(app, None) => result,
            _ = worker::shutdown() => Ok(()),
        };
    }

    let (endpoint, process) = worker::start().await?;
    let result = async {
        let app = router_with_options(&path, Some(endpoint), resolve_web_dist(), dev)?;
        tokio::select! {
            result = listen(app, None) => result,
            _ = worker::shutdown() => Ok(()),
        }
    }
    .await;
    process.close().await;
    result
}

pub async fn healthcheck() -> bool {
    let port = setting("PORT")
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(4310);
    healthcheck_port(port).await
}

pub async fn healthcheck_port(port: u16) -> bool {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let probe = async {
        let mut stream = TcpStream::connect(address).await.ok()?;
        let request = format!(
            "GET /api/ready HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await.ok()?;
        stream.flush().await.ok()?;
        let mut reader = BufReader::new(stream);
        let mut status_line = String::new();
        reader.read_line(&mut status_line).await.ok()?;
        let mut parts = status_line.split_whitespace();
        let version = parts.next()?;
        let code = parts.next()?;
        Some(version.starts_with("HTTP/1.") && code == "200")
    };
    matches!(timeout(Duration::from_secs(5), probe).await, Ok(Some(true)))
}

async fn listen(app: Router, address: Option<&str>) -> Result<(), Box<dyn Error>> {
    let listener = match address {
        Some(address) => TcpListener::bind(address.parse::<SocketAddr>()?).await?,
        None => {
            let host = setting("HOST").unwrap_or_else(|| "127.0.0.1".into());
            let port = setting("PORT")
                .unwrap_or_else(|| "4310".into())
                .parse::<u16>()?;
            TcpListener::bind((host.as_str(), port)).await?
        }
    };
    println!("{}", json!({"address":listener.local_addr()?.to_string()}));
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use rusqlite::Connection;
    use tower::ServiceExt;

    use super::*;

    #[tokio::test]
    async fn responses_include_nosniff_and_read_route_is_mounted_directly() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.sqlite");
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE instance(id TEXT PRIMARY KEY);
                 INSERT INTO instance VALUES ('here');
                 CREATE TABLE auth_local(id INTEGER PRIMARY KEY, secret TEXT, demo INTEGER);
                 INSERT INTO auth_local VALUES (1, '0123456789abcdef0123456789abcdef', 0);
                 CREATE TABLE auth_user(id TEXT PRIMARY KEY, name TEXT, email TEXT, role TEXT,
                     emailVerified INTEGER, image TEXT, createdAt TEXT, updatedAt TEXT);
                 CREATE TABLE auth_account(userId TEXT, providerId TEXT, accountId TEXT, password TEXT);
                 CREATE TABLE auth_session(id TEXT PRIMARY KEY, token TEXT, userId TEXT,
                     expiresAt TEXT, createdAt TEXT, updatedAt TEXT, ipAddress TEXT, userAgent TEXT);
                 CREATE TABLE auth_changes(user_id TEXT, seq INTEGER, kind TEXT, key TEXT);",
            )
            .unwrap();
        let worker_hit = Router::new().fallback(|| async { StatusCode::IM_A_TEAPOT });
        let (_, endpoint) = tokio::sync::watch::channel(Some(worker_hit));
        let app = router(&path, Some(endpoint)).unwrap();

        let health = app
            .clone()
            .oneshot(Request::get("/api/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(health.status(), StatusCode::OK);
        assert_eq!(health.headers()[X_CONTENT_TYPE_OPTIONS], "nosniff");

        // /api/conversations/{id}/read is mounted directly on core (returns 401, never 418 from worker).
        let read = app
            .oneshot(
                Request::post("/api/conversations/room/read")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(read.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(read.headers()[X_CONTENT_TYPE_OPTIONS], "nosniff");
    }
}
