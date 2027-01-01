//! Standalone pure-Rust Axum HTTP server (`--instance` and `--serve`).
//! Zero Hono worker: serves all domain routers directly and manages on-demand Pi workers via `PiSupervisor`.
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
    sync::watch,
    task::JoinHandle,
    time::timeout,
};
use tower::ServiceExt;
use tower_http::cors::CorsLayer;

use crate::{
    ApiError, Snapshot, analytics, auth, business, business_definition, community,
    dataspace::{self, SpaceNotifier},
    devices::{
        self, DeviceBroker,
        community::{CommunityQueue, CommunityRunHooks},
    },
    events, files,
    jobs::{self, BusinessJobExecutor, JobScheduler},
    knowledge, legacy_apps, legacy_retired, membership,
    migrations::{self, InitOptions},
    models::{self, ModelRuntime},
    no_store, personal,
    pi_supervisor::{
        PiSupervisor, PiSupervisorConfig,
        runner::ChatRunPump,
        widget_model::{self, WidgetModelState},
    },
    push::{self, PushChannels, PushDrainer},
    registration, shared_reads, social, spaces,
    speech::{self, SpeechConfig},
    static_files::StaticSite,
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

fn resolve_pi_worker_config(data_dir: &Path) -> PiSupervisorConfig {
    let mut cfg = PiSupervisorConfig::from_env();
    if cfg.agent_dir.is_none() {
        cfg.agent_dir = Some(data_dir.join("agent"));
    }
    if env::var_os("PI_WORKER_PATH").is_none()
        && !cfg.worker_path.is_file()
        && let Ok(exe) = env::current_exe()
    {
        for ancestor in exe.ancestors().skip(1) {
            let candidate = ancestor.join("dist").join("pi-worker.min.mjs");
            if candidate.is_file() {
                cfg.worker_path = candidate;
                break;
            }
        }
    }
    cfg
}

struct PumpCommunityHooks {
    pump: Arc<ChatRunPump>,
    runtime: Option<tokio::runtime::Handle>,
}

impl CommunityRunHooks for PumpCommunityHooks {
    fn pump(&self) {
        let pump = self.pump.clone();
        if let Some(ref handle) = self.runtime {
            handle.spawn(async move {
                pump.recover_pending_runs().await;
            });
        } else if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                pump.recover_pending_runs().await;
            });
        }
    }
}

pub(crate) struct AppRuntime {
    pub router: Router,
    shutdown: watch::Sender<bool>,
    supervisor: PiSupervisor,
    device_broker: Arc<DeviceBroker>,
    tasks: Vec<JoinHandle<()>>,
}

impl AppRuntime {
    pub(crate) async fn close(self) {
        let _ = self.shutdown.send(true);
        self.device_broker.close();
        self.supervisor.shutdown().await;
        for task in self.tasks {
            task.abort();
        }
    }
}

#[cfg(test)]
pub(crate) fn router(path: &Path) -> Result<Router, Box<dyn Error>> {
    router_with_options(path, resolve_web_dist(), false)
}

#[cfg(test)]
pub(crate) fn router_with_options(
    path: &Path,
    web_dist: Option<PathBuf>,
    dev_flag: bool,
) -> Result<Router, Box<dyn Error>> {
    Ok(build_app(path, web_dist, dev_flag, false)?.router)
}

fn build_app(
    path: &Path,
    web_dist: Option<PathBuf>,
    dev_flag: bool,
    start_workers: bool,
) -> Result<AppRuntime, Box<dyn Error>> {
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
            axum::http::HeaderName::from_static("x-dataset-digest"),
            axum::http::HeaderName::from_static("x-dataset-row-count"),
            axum::http::HeaderName::from_static("x-dataset-truncated"),
        ]);

    let product = PRODUCT.as_ref().map_err(|reason| *reason)?;
    let default_community = product.modules.iter().any(|module| module == "community");
    let community = setting("MODULES").map_or(default_community, |modules| modules != "empty");
    let state = Snapshot::writable(path, community)?;
    let dir = path
        .parent()
        .ok_or("missing database directory")?
        .to_path_buf();

    // 1. Seed default community entries & upcoming/archive events when community is enabled.
    if community {
        community::initialize(&state).map_err(|err| err.1)?;
    }

    // 2. Instantiate cross-module runtimes & supervisors.
    let model_runtime = ModelRuntime::open_from_env(&state)?;
    let supervisor = PiSupervisor::new(resolve_pi_worker_config(&dir));
    let device_broker = Arc::new(DeviceBroker::new());
    let chat_pump = ChatRunPump::new_with_device_broker(
        state.clone(),
        model_runtime.clone(),
        supervisor.clone(),
        Some(dir.join("agent")),
        device_broker.clone(),
    );
    let community_queue = Arc::new(CommunityQueue::new(Arc::new(PumpCommunityHooks {
        pump: chat_pump.clone(),
        runtime: tokio::runtime::Handle::try_current().ok(),
    })));
    let job_scheduler = Arc::new(JobScheduler::default());
    let push_channels = PushChannels::from_env().map_err(|e| -> Box<dyn Error> { e.into() })?;
    let mut mobile_push: Vec<&'static str> = Vec::new();
    if push_channels.android.is_some() {
        mobile_push.push("android");
    }
    if push_channels.ios.is_some() {
        mobile_push.push("ios");
    }

    // 3. Optional NeuTTS speech voices.
    let mut speech_router: Option<Router<Snapshot>> = None;
    let mut neu_tts = false;
    if setting("VALUE_BRAND_NEUTTS").as_deref() == Some("1") {
        let voice_dir = setting("VALUE_BRAND_VOICE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| dir.join("voices"));
        match speech::load_voices(&voice_dir) {
            Ok(voices) => {
                let cfg = SpeechConfig {
                    voices,
                    reference_dir: Some(dir.join("speech-voices")),
                    ..SpeechConfig::default()
                };
                speech_router = Some(speech::router_with_config(cfg));
                neu_tts = true;
            }
            Err(_) => {
                eprintln!(
                    "NeuTTS unavailable. Check the two voice references and transcript in the private voice directory."
                );
            }
        }
    }

    // 4. Unified streaming file storage gateway (`FILE_STORAGE=local` or `FILE_STORAGE=s3`) + GC.
    let file_storage = files::storage_from_env(&dir)?;
    if start_workers {
        files::start_with_storage(&state, file_storage.clone())?;
    }
    let file_router = files::routes_with_storage(file_storage);

    // 5. Advertise all real mounted capabilities on `/api/server-info`.
    let mut capabilities = serde_json::Map::new();
    capabilities.insert("polls".into(), json!(community));
    capabilities.insert("communityAppointments".into(), json!(community));
    capabilities.insert("memberInvitations".into(), json!(true));
    capabilities.insert("membership".into(), json!(true));
    capabilities.insert("media".into(), json!(true));
    capabilities.insert("localOnly".into(), json!(true));
    capabilities.insert("listShares".into(), json!(true));
    capabilities.insert("messageReceipt".into(), json!(true));
    capabilities.insert("realtimeSse".into(), json!(true));
    capabilities.insert("inlineApps".into(), json!(true));
    capabilities.insert("deviceTools".into(), json!(true));
    if !mobile_push.is_empty() {
        capabilities.insert("mobilePush".into(), json!(mobile_push));
    }
    capabilities.insert("lightSpaces".into(), json!(true));
    capabilities.insert("widgetModel".into(), json!(true));
    capabilities.insert("lightWatches".into(), json!(true));
    capabilities.insert("appProjects".into(), json!(true));
    capabilities.insert("projectSync".into(), json!(true));
    capabilities.insert("widgetSync".into(), json!(true));
    capabilities.insert("dataspace".into(), json!(true));
    capabilities.insert("knowledgeBase".into(), json!(true));
    capabilities.insert("analyticsDatasets".into(), json!(true));
    if neu_tts {
        capabilities.insert("neuTts".into(), json!(true));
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

    let assistant_ready =
        !supervisor.is_disabled() || setting("MODEL_GATEWAY").as_deref() == Some("mock");

    // 6. Compose all authenticated domain routers (strictly deduplicated — every route mounted once!).
    let widget_model_state = WidgetModelState::new(model_runtime.clone(), supervisor.clone());
    let devices_router = if community {
        devices::router(device_broker.clone(), community_queue.clone())
    } else {
        devices::personal_router(device_broker.clone())
    };
    let mut authenticated_stateful = shared_reads()
        .merge(file_router)
        .merge(knowledge::router())
        .merge(analytics::router_with_dir(dir.clone()))
        .merge(spaces::routes())
        .merge(dataspace::router())
        .merge(business::router_with_runtime(
            job_scheduler.clone(),
            model_runtime.clone(),
            supervisor.clone(),
        ))
        .merge(legacy_apps::router())
        .merge(legacy_retired::router())
        .merge(registration::authenticated_routes())
        .merge(social::router())
        .merge(personal::router())
        .merge(community::router_when(community))
        .merge(models::router_with_runtime(model_runtime.clone()))
        .merge(membership::router_with_catalog(Arc::new(
            model_runtime.catalog_provider(),
        )))
        .merge(devices_router)
        .merge(jobs::router_with_scheduler(job_scheduler.clone()))
        .merge(push::router(push_channels.clone()))
        .merge(widget_model::router_with_state(widget_model_state));
    if let Some(sr) = speech_router {
        authenticated_stateful = authenticated_stateful.merge(sr);
    }

    let authenticated = authenticated_stateful
        .with_state(state.clone())
        .merge(events::routes(&state));

    let authed_and_login = auth::mount(&state, base.starts_with("https://"), authenticated)?;

    // 7. Public routes (outside personal session auth middleware).
    let mut public = registration::public_routes()
        .route("/api/ready", get(ready))
        .route("/api/server-info", get(move || async move { Json(info) }))
        .route(
            "/api/health",
            get(move || async move { Json(json!({ "ok": true, "assistant": assistant_ready })) }),
        );
    if community {
        public = public.merge(devices::community::device_router(community_queue.clone()));
    }

    // 8. Static SPA serving (with S2 `/fioly-sandbox.html` CSP) and JSON 404 fallback for `/api/*`.
    let api_not_found = Router::new()
        .fallback(|| async { ApiError(StatusCode::NOT_FOUND, "请求的接口不存在") });
    let static_site = web_dist.as_deref().and_then(StaticSite::open);
    let fallback = match static_site {
        Some(site) => Router::new().fallback(move |request: Request| {
            let site = site.clone();
            let api_not_found = api_not_found.clone();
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
                api_not_found.oneshot(request).await
            }
        }),
        None => api_not_found,
    };

    let router = authed_and_login
        .merge(public.with_state(state.clone()))
        .fallback_service(fallback)
        .layer(middleware::from_fn_with_state(
            Arc::new(allowed),
            check_origin,
        ))
        .layer(cors)
        .layer(middleware::from_fn(no_store))
        .layer(middleware::from_fn(nosniff));

    // 9. Spawn background tasks (single-wakeup job scheduler, chat run pump, push drainer, New API poller).
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let mut tasks = Vec::new();
    if start_workers {
        tasks.push(chat_pump.spawn(shutdown_rx.clone()));
        let job_executor = Arc::new(BusinessJobExecutor::new(
            state.clone(),
            SpaceNotifier::shared(),
        ));
        business_definition::register_job_handlers(&job_executor);
        tasks.push(job_scheduler.spawn(
            state.clone(),
            job_executor,
            shutdown_rx.clone(),
        ));
        if !push_channels.is_empty() {
            tasks.push(PushDrainer::new(state.clone(), push_channels).spawn(shutdown_rx.clone()));
        }
        if let Some(panel) = model_runtime.new_api_panel() {
            tasks.push(models::spawn_catalog_poller(
                panel,
                state.clone(),
                Duration::from_secs(60),
                shutdown_rx,
            ));
        }
    }

    Ok(AppRuntime {
        router,
        shutdown: shutdown_tx,
        supervisor,
        device_broker,
        tasks,
    })
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = terminate.recv() => (),
                _ = tokio::signal::ctrl_c() => (),
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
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
    let runtime = build_app(path, resolve_web_dist(), dev, true)?;
    let app = runtime.router.clone();
    let result = tokio::select! {
        result = listen(app, address) => result,
        _ = shutdown_signal() => Ok(()),
    };
    runtime.close().await;
    result
}

pub async fn instance() -> Result<(), Box<dyn Error>> {
    instance_with_dev(false).await
}

pub async fn instance_with_dev(dev: bool) -> Result<(), Box<dyn Error>> {
    let dir = setting("DATA_DIR").unwrap_or_else(|| ".data".into());
    let path = Path::new(&dir).join("app.sqlite");
    migrations::initialize_with_options(&path, InitOptions::from_env(dev))?;
    let runtime = build_app(&path, resolve_web_dist(), dev, true)?;
    let app = runtime.router.clone();
    let result = tokio::select! {
        result = listen(app, None) => result,
        _ = shutdown_signal() => Ok(()),
    };
    runtime.close().await;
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
    use tower::ServiceExt;

    use super::*;

    #[tokio::test]
    async fn responses_include_nosniff_and_all_routes_mount_without_collision() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.sqlite");
        migrations::initialize_with_options(
            &path,
            InitOptions {
                production: false,
                seed_demo: true,
                bootstrap_file: None,
            },
        )
        .unwrap();
        let app = router(&path).unwrap();

        let health = app
            .clone()
            .oneshot(Request::get("/api/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(health.status(), StatusCode::OK);
        assert_eq!(health.headers()[X_CONTENT_TYPE_OPTIONS], "nosniff");

        // Protected routes require authentication (401), never 404 or panic.
        for (method, uri) in [
            ("POST", "/api/conversations/room/read"),
            ("GET", "/api/spaces"),
            ("GET", "/api/jobs"),
            ("GET", "/api/devices"),
            ("GET", "/api/membership"),
            ("GET", "/api/agent/settings"),
            ("GET", "/api/personal"),
            ("GET", "/api/light-apps/shares"),
            ("GET", "/api/light-apps/watches"),
            ("GET", "/api/light-apps/project-sync"),
            ("POST", "/api/light-apps/model"),
            ("GET", "/api/tools/status"),
            ("GET", "/api/knowledge/spaces"),
            ("GET", "/api/knowledge/documents"),
            ("GET", "/api/knowledge/search"),
            ("GET", "/api/analytics/datasets/describe"),
            ("GET", "/api/analytics/artifacts"),
            ("GET", "/api/business/scenarios"),
            ("GET", "/api/business/assistant/sessions"),
        ] {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(uri)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::UNAUTHORIZED,
                "expected 401 for {method} {uri}"
            );
            assert_eq!(resp.headers()[X_CONTENT_TYPE_OPTIONS], "nosniff");
        }
    }
}
