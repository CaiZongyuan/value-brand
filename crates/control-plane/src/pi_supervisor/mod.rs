//! On-demand framed stdio Pi Worker Supervisor (`PiSupervisor`).
//!
//! Lifecycle:
//! - Lazy spawn ONLY when a real LLM turn/run arrives (0 idle workers / 0 MiB worker RAM at rest)
//! - Spawns `node|bun|binary` with `PI_WORKER_PATH` (default `dist/pi-worker.min.mjs`)
//! - Waits for `worker.ready` -> sends `handshake` with deadline
//! - Multiplexes concurrent JSON-RPC 2.0 calls over 4-byte BE length-prefixed stdio frames
//! - Handles bidirectional `host.tool_call` callbacks with constant-time `runToken` verification
//! - Scales back to 0 workers cleanly after `PI_WORKER_IDLE_MS` (default 60s) by closing stdin
//! - Clean degraded mode (`PI_WORKER_DISABLE=1`) spawning 0 workers.
pub mod framing;
pub mod runner;
#[cfg(test)]
mod tests;
pub mod widget_model;

use std::{
    collections::HashMap,
    env,
    future::Future,
    path::PathBuf,
    pin::Pin,
    process::Stdio,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    sync::{Mutex as AsyncMutex, Notify, Semaphore, mpsc, oneshot},
    time::timeout,
};

use framing::{
    HandshakeParams, HandshakeResult, HostToolCallParams, HostToolCallResult, MAX_FRAME_BYTES,
    PROTOCOL_VERSION, PingParams, PingResult, RunCancelParams, RunCancelResult, RunStartParams,
    RunStartResult, RunStreamEvent, ShutdownParams, ShutdownResult, TurnStreamParams,
    TurnStreamResult, WorkerReadyParams, read_frame, rpc_error_codes, write_frame,
};

const DEFAULT_IDLE_MS: u64 = 60_000;
const DEFAULT_MAX_CONCURRENT: usize = 2;
const DEFAULT_STARTUP_TIMEOUT_MS: u64 = 15_000;
const DEFAULT_RPC_TIMEOUT_MS: u64 = 185_000;
const GRACEFUL_EXIT_TIMEOUT_MS: u64 = 3_000;

// ============================================================================
// Configuration & Errors
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkerRuntimeKind {
    Node,
    Bun,
    Binary,
}

impl WorkerRuntimeKind {
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "bun" => Self::Bun,
            "binary" => Self::Binary,
            _ => Self::Node,
        }
    }
}

#[derive(Clone, Debug)]
pub struct PiSupervisorConfig {
    pub runtime: WorkerRuntimeKind,
    pub worker_path: PathBuf,
    pub idle_ttl: Duration,
    pub max_concurrent: usize,
    pub disabled: bool,
    pub startup_timeout: Duration,
    pub agent_dir: Option<PathBuf>,
    pub extra_env: HashMap<String, String>,
}

impl Default for PiSupervisorConfig {
    fn default() -> Self {
        Self {
            runtime: WorkerRuntimeKind::Node,
            worker_path: PathBuf::from("dist/pi-worker.min.mjs"),
            idle_ttl: Duration::from_millis(DEFAULT_IDLE_MS),
            max_concurrent: DEFAULT_MAX_CONCURRENT,
            disabled: false,
            startup_timeout: Duration::from_millis(DEFAULT_STARTUP_TIMEOUT_MS),
            agent_dir: None,
            extra_env: HashMap::new(),
        }
    }
}

impl PiSupervisorConfig {
    pub fn from_env() -> Self {
        let runtime = env::var("PI_WORKER_RUNTIME")
            .map(|v| WorkerRuntimeKind::parse(&v))
            .unwrap_or(WorkerRuntimeKind::Node);
        let worker_path = env::var("PI_WORKER_PATH")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("dist/pi-worker.min.mjs"));
        let idle_ms = env::var("PI_WORKER_IDLE_MS")
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(DEFAULT_IDLE_MS);
        let max_concurrent = env::var("PI_WORKER_MAX_CONCURRENT")
            .ok()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .filter(|&n| n > 0)
            .unwrap_or(DEFAULT_MAX_CONCURRENT);
        let disabled = matches!(
            env::var("PI_WORKER_DISABLE").ok().as_deref().map(str::trim),
            Some("1" | "true" | "TRUE")
        );
        let agent_dir = env::var("FIOLY_AGENT_DIR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from);
        Self {
            runtime,
            worker_path,
            idle_ttl: Duration::from_millis(idle_ms),
            max_concurrent,
            disabled,
            startup_timeout: Duration::from_millis(DEFAULT_STARTUP_TIMEOUT_MS),
            agent_dir,
            extra_env: HashMap::new(),
        }
    }
}

#[derive(Clone, Debug)]
pub enum PiError {
    Disabled,
    SpawnFailed(String),
    StartupTimeout,
    HandshakeFailed(String),
    TransportClosed,
    Timeout,
    Rpc {
        code: i64,
        message: String,
        data: Option<Value>,
    },
    InvalidResponse(String),
}

impl std::fmt::Display for PiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Disabled => write!(f, "Pi worker is disabled (PI_WORKER_DISABLE=1)"),
            Self::SpawnFailed(e) => write!(f, "failed to spawn Pi worker: {e}"),
            Self::StartupTimeout => write!(f, "Pi worker startup/handshake timed out"),
            Self::HandshakeFailed(e) => write!(f, "Pi worker handshake failed: {e}"),
            Self::TransportClosed => write!(f, "Pi worker stdio transport closed"),
            Self::Timeout => write!(f, "Pi worker RPC timed out"),
            Self::Rpc { code, message, .. } => write!(f, "Pi worker RPC error {code}: {message}"),
            Self::InvalidResponse(e) => write!(f, "invalid Pi worker response: {e}"),
        }
    }
}

impl std::error::Error for PiError {}

// ============================================================================
// Bidirectional Host Tool Handler
// ============================================================================

/// Async callback invoked whenever the Pi worker sends a bidirectional `host.tool_call` request.
pub type HostToolCallback = Arc<
    dyn Fn(HostToolCallParams) -> Pin<Box<dyn Future<Output = HostToolCallResult> + Send>>
        + Send
        + Sync,
>;

struct RunToolRegistration {
    run_token: String,
    handler: HostToolCallback,
}

// ============================================================================
// Live Worker Connection
// ============================================================================

type PendingMap = Arc<StdMutex<HashMap<String, oneshot::Sender<Result<Value, PiError>>>>>;
type ListenerMap = Arc<StdMutex<HashMap<String, mpsc::UnboundedSender<RunStreamEvent>>>>;
type ToolAuthMap = Arc<StdMutex<HashMap<String, RunToolRegistration>>>;

struct WorkerConnection {
    pid: u32,
    handshake: HandshakeResult,
    outbound: mpsc::UnboundedSender<Value>,
    pending: PendingMap,
    listeners: ListenerMap,
    tool_auths: ToolAuthMap,
    next_id: AtomicU64,
    in_flight: AtomicUsize,
    idle_epoch: AtomicU64,
    idle_notify: Arc<Notify>,
    alive: Arc<AtomicBool>,
    child_handle: Arc<AsyncMutex<Option<Child>>>,
    reader_task: StdMutex<Option<tokio::task::JoinHandle<()>>>,
    writer_task: StdMutex<Option<tokio::task::JoinHandle<()>>>,
    stderr_task: StdMutex<Option<tokio::task::JoinHandle<()>>>,
}

impl WorkerConnection {
    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire) && !self.outbound.is_closed()
    }

    fn begin_rpc(&self) {
        self.in_flight.fetch_add(1, Ordering::AcqRel);
        self.idle_epoch.fetch_add(1, Ordering::AcqRel);
    }

    fn end_rpc(&self) {
        let prev = self.in_flight.fetch_sub(1, Ordering::AcqRel);
        if prev == 1 {
            self.idle_epoch.fetch_add(1, Ordering::AcqRel);
            self.idle_notify.notify_one();
        }
    }

    async fn call_raw<R: DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
        rpc_timeout: Duration,
    ) -> Result<R, PiError> {
        if !self.is_alive() {
            return Err(PiError::TransportClosed);
        }
        let seq = self.next_id.fetch_add(1, Ordering::Relaxed);
        let id = format!("h:{seq}");
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().unwrap();
            guard.insert(id.clone(), tx);
        }
        let req = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if self.outbound.send(req).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(PiError::TransportClosed);
        }

        let res = match timeout(rpc_timeout, rx).await {
            Ok(Ok(inner)) => inner,
            Ok(Err(_)) => Err(PiError::TransportClosed),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(PiError::Timeout)
            }
        }?;
        serde_json::from_value(res).map_err(|e| PiError::InvalidResponse(e.to_string()))
    }

    /// Gracefully close stdin so the worker drains & exits 0, falling back to kill after grace period.
    async fn close_and_wait(&self, send_shutdown_rpc: bool) {
        if send_shutdown_rpc && self.is_alive() {
            let _ = self
                .call_raw::<ShutdownResult>(
                    "shutdown",
                    serde_json::to_value(ShutdownParams {
                        timeout_ms: Some(2_000),
                    })
                    .unwrap_or_else(|_| json!({})),
                    Duration::from_millis(2_500),
                )
                .await;
        }
        self.alive.store(false, Ordering::Release);
        // Abort writer task to drop ChildStdin immediately -> sends EOF on stdin!
        let writer_handle = self.writer_task.lock().unwrap().take();
        if let Some(handle) = writer_handle {
            handle.abort();
            let _ = handle.await;
        }
        // Wait for child process to exit cleanly.
        let mut child_guard = self.child_handle.lock().await;
        if let Some(mut child) = child_guard.take()
            && timeout(
                Duration::from_millis(GRACEFUL_EXIT_TIMEOUT_MS),
                child.wait(),
            )
            .await
            .is_err()
        {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        if let Some(handle) = self.reader_task.lock().unwrap().take() {
            handle.abort();
        }
        if let Some(handle) = self.stderr_task.lock().unwrap().take() {
            handle.abort();
        }
        // Fail any leftover pending calls.
        let leftover: Vec<_> = self.pending.lock().unwrap().drain().collect();
        for (_, tx) in leftover {
            let _ = tx.send(Err(PiError::TransportClosed));
        }
    }
}

impl Drop for WorkerConnection {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Release);
        if let Some(handle) = self.writer_task.lock().unwrap().take() {
            handle.abort();
        }
        if let Some(handle) = self.reader_task.lock().unwrap().take() {
            handle.abort();
        }
        if let Some(handle) = self.stderr_task.lock().unwrap().take() {
            handle.abort();
        }
    }
}

struct InFlightGuard {
    conn: Arc<WorkerConnection>,
    active_rpcs: Arc<AtomicUsize>,
}

impl InFlightGuard {
    fn new(conn: Arc<WorkerConnection>, active_rpcs: Arc<AtomicUsize>) -> Self {
        conn.begin_rpc();
        active_rpcs.fetch_add(1, Ordering::AcqRel);
        Self { conn, active_rpcs }
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.active_rpcs.fetch_sub(1, Ordering::AcqRel);
        self.conn.end_rpc();
    }
}

// ============================================================================
// PiSupervisor
// ============================================================================

struct SupervisorInner {
    config: PiSupervisorConfig,
    worker: AsyncMutex<Option<Arc<WorkerConnection>>>,
    concurrency: Arc<Semaphore>,
    active_workers: AtomicUsize,
    active_rpcs: Arc<AtomicUsize>,
    default_tool_handler: StdMutex<Option<HostToolCallback>>,
}

#[derive(Clone)]
pub struct PiSupervisor {
    inner: Arc<SupervisorInner>,
}

impl PiSupervisor {
    pub fn new(config: PiSupervisorConfig) -> Self {
        let max_conc = config.max_concurrent.max(1);
        Self {
            inner: Arc::new(SupervisorInner {
                config,
                worker: AsyncMutex::new(None),
                concurrency: Arc::new(Semaphore::new(max_conc)),
                active_workers: AtomicUsize::new(0),
                active_rpcs: Arc::new(AtomicUsize::new(0)),
                default_tool_handler: StdMutex::new(None),
            }),
        }
    }

    pub fn from_env() -> Self {
        Self::new(PiSupervisorConfig::from_env())
    }

    pub fn config(&self) -> &PiSupervisorConfig {
        &self.inner.config
    }

    pub fn is_disabled(&self) -> bool {
        self.inner.config.disabled
    }

    pub fn set_default_tool_handler(&self, handler: HostToolCallback) {
        if let Ok(mut guard) = self.inner.default_tool_handler.lock() {
            *guard = Some(handler);
        }
    }

    /// Number of currently running child Pi worker processes (0 at startup and 0 after idle TTL!).
    pub fn active_worker_count(&self) -> usize {
        self.inner.active_workers.load(Ordering::Acquire)
    }

    /// Number of currently executing RPCs.
    pub fn active_rpc_count(&self) -> usize {
        self.inner.active_rpcs.load(Ordering::Acquire)
    }

    /// Ensure a live worker connection is available and increment `in_flight` atomically under lock
    /// so the idle scale-to-zero reaper can NEVER race with an incoming call.
    async fn acquire_worker(&self) -> Result<(Arc<WorkerConnection>, InFlightGuard), PiError> {
        if self.inner.config.disabled {
            return Err(PiError::Disabled);
        }
        let mut slot = self.inner.worker.lock().await;
        if let Some(ref existing) = *slot {
            if existing.is_alive() {
                let guard = InFlightGuard::new(existing.clone(), self.inner.active_rpcs.clone());
                return Ok((existing.clone(), guard));
            }
            // Previous worker died unexpectedly; clean it up before respawning.
            let dead = slot.take().unwrap();
            dead.close_and_wait(false).await;
            self.inner.active_workers.fetch_sub(1, Ordering::AcqRel);
        }

        let conn = self.spawn_worker().await?;
        self.inner.active_workers.fetch_add(1, Ordering::AcqRel);
        let guard = InFlightGuard::new(conn.clone(), self.inner.active_rpcs.clone());
        *slot = Some(conn.clone());

        // Spawn idle scale-to-zero reaper bound to this worker generation.
        self.spawn_idle_reaper(conn.clone());
        Ok((conn, guard))
    }

    async fn spawn_worker(&self) -> Result<Arc<WorkerConnection>, PiError> {
        let cfg = &self.inner.config;
        let mut cmd = match cfg.runtime {
            WorkerRuntimeKind::Node => {
                let mut c = Command::new("node");
                c.arg(&cfg.worker_path);
                c
            }
            WorkerRuntimeKind::Bun => {
                let mut c = Command::new("bun");
                c.arg(&cfg.worker_path);
                c
            }
            WorkerRuntimeKind::Binary => Command::new(&cfg.worker_path),
        };
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in &cfg.extra_env {
            cmd.env(k, v);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| PiError::SpawnFailed(e.to_string()))?;
        let pid = child.id().unwrap_or(0);
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| PiError::SpawnFailed("missing child stdin".into()))?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| PiError::SpawnFailed("missing child stdout".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| PiError::SpawnFailed("missing child stderr".into()))?;

        // Drain stderr continuously so the child never blocks on stderr pipe buffer.
        let stderr_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(_line)) = lines.next_line().await {}
        });

        // 1. Wait for `worker.ready` notification frame within startup deadline.
        let ready_frame = match timeout(
            cfg.startup_timeout,
            read_frame(&mut stdout, MAX_FRAME_BYTES),
        )
        .await
        {
            Ok(Ok(Some(frame))) => frame,
            Ok(Ok(None)) => {
                let _ = child.kill().await;
                stderr_task.abort();
                return Err(PiError::HandshakeFailed(
                    "worker exited before ready".into(),
                ));
            }
            Ok(Err(e)) => {
                let _ = child.kill().await;
                stderr_task.abort();
                return Err(PiError::HandshakeFailed(e.to_string()));
            }
            Err(_) => {
                let _ = child.kill().await;
                stderr_task.abort();
                return Err(PiError::StartupTimeout);
            }
        };

        let ready_method = ready_frame.get("method").and_then(Value::as_str);
        if ready_method != Some("worker.ready") {
            let _ = child.kill().await;
            stderr_task.abort();
            return Err(PiError::HandshakeFailed(format!(
                "expected worker.ready notification, got {ready_method:?}"
            )));
        }
        let ready: WorkerReadyParams =
            serde_json::from_value(ready_frame.get("params").cloned().unwrap_or(Value::Null))
                .map_err(|e| {
                    PiError::HandshakeFailed(format!("invalid worker.ready params: {e}"))
                })?;
        if ready.protocol_version != PROTOCOL_VERSION {
            let _ = child.kill().await;
            stderr_task.abort();
            return Err(PiError::HandshakeFailed(format!(
                "unsupported protocol version {}",
                ready.protocol_version
            )));
        }

        // 2. Send `handshake` RPC and await response within startup deadline.
        let hs_params = HandshakeParams {
            protocol_version: Some(PROTOCOL_VERSION),
            client_name: Some("value-brand-control".into()),
            client_version: Some(env!("CARGO_PKG_VERSION").into()),
            agent_dir: cfg
                .agent_dir
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
        };
        let hs_req = json!({
            "jsonrpc": "2.0",
            "id": "h:0",
            "method": "handshake",
            "params": hs_params,
        });
        if let Err(e) = timeout(
            cfg.startup_timeout,
            write_frame(&mut stdin, &hs_req, MAX_FRAME_BYTES),
        )
        .await
        {
            let _ = child.kill().await;
            stderr_task.abort();
            return Err(PiError::HandshakeFailed(format!(
                "handshake write failed: {e}"
            )));
        }

        let hs_resp = match timeout(
            cfg.startup_timeout,
            read_frame(&mut stdout, MAX_FRAME_BYTES),
        )
        .await
        {
            Ok(Ok(Some(frame))) => frame,
            Ok(Ok(None)) => {
                let _ = child.kill().await;
                stderr_task.abort();
                return Err(PiError::HandshakeFailed(
                    "worker exited during handshake".into(),
                ));
            }
            Ok(Err(e)) => {
                let _ = child.kill().await;
                stderr_task.abort();
                return Err(PiError::HandshakeFailed(e.to_string()));
            }
            Err(_) => {
                let _ = child.kill().await;
                stderr_task.abort();
                return Err(PiError::StartupTimeout);
            }
        };
        if let Some(err_obj) = hs_resp.get("error") {
            let _ = child.kill().await;
            stderr_task.abort();
            return Err(PiError::HandshakeFailed(err_obj.to_string()));
        }
        let handshake: HandshakeResult =
            serde_json::from_value(hs_resp.get("result").cloned().unwrap_or(Value::Null))
                .map_err(|e| PiError::HandshakeFailed(format!("invalid handshake result: {e}")))?;
        if handshake.protocol_version != PROTOCOL_VERSION {
            let _ = child.kill().await;
            stderr_task.abort();
            return Err(PiError::HandshakeFailed("protocol version mismatch".into()));
        }

        // 3. Spawn background FIFO writer & multiplexed stdout reader tasks.
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
        let alive = Arc::new(AtomicBool::new(true));
        let alive_writer = alive.clone();
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                if write_frame(&mut stdin, &msg, MAX_FRAME_BYTES)
                    .await
                    .is_err()
                {
                    alive_writer.store(false, Ordering::Release);
                    break;
                }
            }
            // Dropping `stdin` here sends clean EOF to the child process!
        });

        let pending: PendingMap = Arc::new(StdMutex::new(HashMap::new()));
        let listeners: ListenerMap = Arc::new(StdMutex::new(HashMap::new()));
        let tool_auths: ToolAuthMap = Arc::new(StdMutex::new(HashMap::new()));

        let pending_r = pending.clone();
        let listeners_r = listeners.clone();
        let tool_auths_r = tool_auths.clone();
        let out_tx_r = out_tx.clone();
        let alive_r = alive.clone();

        let reader_task = tokio::spawn(async move {
            loop {
                match read_frame(&mut stdout, MAX_FRAME_BYTES).await {
                    Ok(Some(msg)) => {
                        dispatch_inbound_frame(
                            msg,
                            &pending_r,
                            &listeners_r,
                            &tool_auths_r,
                            &out_tx_r,
                        );
                    }
                    Ok(None) | Err(_) => {
                        alive_r.store(false, Ordering::Release);
                        let leftover: Vec<_> = pending_r.lock().unwrap().drain().collect();
                        for (_, tx) in leftover {
                            let _ = tx.send(Err(PiError::TransportClosed));
                        }
                        break;
                    }
                }
            }
        });

        Ok(Arc::new(WorkerConnection {
            pid,
            handshake,
            outbound: out_tx,
            pending,
            listeners,
            tool_auths,
            next_id: AtomicU64::new(1),
            in_flight: AtomicUsize::new(0),
            idle_epoch: AtomicU64::new(0),
            idle_notify: Arc::new(Notify::new()),
            alive,
            child_handle: Arc::new(AsyncMutex::new(Some(child))),
            reader_task: StdMutex::new(Some(reader_task)),
            writer_task: StdMutex::new(Some(writer_task)),
            stderr_task: StdMutex::new(Some(stderr_task)),
        }))
    }

    fn spawn_idle_reaper(&self, conn: Arc<WorkerConnection>) {
        let inner = self.inner.clone();
        let idle_ttl = inner.config.idle_ttl;
        tokio::spawn(async move {
            loop {
                if !conn.is_alive() {
                    // If the worker died on its own, reap it from slot if still installed.
                    let mut slot = inner.worker.lock().await;
                    if slot.as_ref().is_some_and(|c| Arc::ptr_eq(c, &conn)) {
                        let dead = slot.take().unwrap();
                        drop(slot);
                        dead.close_and_wait(false).await;
                        inner.active_workers.fetch_sub(1, Ordering::AcqRel);
                    }
                    return;
                }

                if conn.in_flight.load(Ordering::Acquire) > 0 {
                    conn.idle_notify.notified().await;
                    continue;
                }

                let observed_epoch = conn.idle_epoch.load(Ordering::Acquire);
                tokio::select! {
                    _ = conn.idle_notify.notified() => {
                        continue;
                    }
                    _ = tokio::time::sleep(idle_ttl) => {}
                }

                // Re-check atomically under worker slot lock to prevent any race with a new RPC!
                let mut slot = inner.worker.lock().await;
                if !slot.as_ref().is_some_and(|c| Arc::ptr_eq(c, &conn)) {
                    return;
                }
                if conn.in_flight.load(Ordering::Acquire) == 0
                    && conn.idle_epoch.load(Ordering::Acquire) == observed_epoch
                {
                    let retiring = slot.take().unwrap();
                    drop(slot);
                    // Gracefully close stdin so worker drains and exits 0 (0 idle workers / 0 MiB RAM!).
                    retiring.close_and_wait(false).await;
                    inner.active_workers.fetch_sub(1, Ordering::AcqRel);
                    return;
                }
            }
        });
    }

    pub async fn handshake_info(&self) -> Result<HandshakeResult, PiError> {
        let (conn, _guard) = self.acquire_worker().await?;
        Ok(conn.handshake.clone())
    }

    pub async fn worker_pid(&self) -> Option<u32> {
        let slot = self.inner.worker.lock().await;
        slot.as_ref().filter(|c| c.is_alive()).map(|c| c.pid)
    }

    pub async fn ping(&self, ts: Option<i64>) -> Result<PingResult, PiError> {
        let (conn, _guard) = self.acquire_worker().await?;
        conn.call_raw(
            "ping",
            serde_json::to_value(PingParams { ts }).unwrap_or_else(|_| json!({})),
            Duration::from_secs(5),
        )
        .await
    }

    /// Execute Mode 1 single-turn streaming (`turn.stream`), emitting streaming notifications to `on_event`.
    pub async fn turn_stream(
        &self,
        params: TurnStreamParams,
        on_event: Option<mpsc::UnboundedSender<RunStreamEvent>>,
    ) -> Result<TurnStreamResult, PiError> {
        if self.inner.config.disabled {
            return Err(PiError::Disabled);
        }
        let _permit = self
            .inner
            .concurrency
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| PiError::TransportClosed)?;
        let (conn, _guard) = self.acquire_worker().await?;
        let run_id = params.run_id.clone();

        if let Some(tx) = on_event {
            conn.listeners.lock().unwrap().insert(run_id.clone(), tx);
        }
        let rpc_timeout = Duration::from_millis(
            params
                .timeout_ms
                .map(|t| t.saturating_add(10_000))
                .unwrap_or(DEFAULT_RPC_TIMEOUT_MS),
        );
        let result = conn
            .call_raw(
                "turn.stream",
                serde_json::to_value(&params)
                    .map_err(|e| PiError::InvalidResponse(e.to_string()))?,
                rpc_timeout,
            )
            .await;
        conn.listeners.lock().unwrap().remove(&run_id);
        result
    }

    /// Execute Mode 2 durable multi-turn run (`run.start`) with bidirectional `host.tool_call` auth & callback.
    pub async fn start_run(
        &self,
        params: RunStartParams,
        on_event: Option<mpsc::UnboundedSender<RunStreamEvent>>,
        tool_handler: Option<HostToolCallback>,
    ) -> Result<RunStartResult, PiError> {
        if self.inner.config.disabled {
            return Err(PiError::Disabled);
        }
        let _permit = self
            .inner
            .concurrency
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| PiError::TransportClosed)?;
        let (conn, _guard) = self.acquire_worker().await?;
        let run_id = params.run_id.clone();
        let run_token = params.run_token.clone();

        let effective_handler =
            tool_handler.or_else(|| self.inner.default_tool_handler.lock().unwrap().clone());
        if let Some(handler) = effective_handler {
            conn.tool_auths
                .lock()
                .unwrap()
                .insert(run_id.clone(), RunToolRegistration { run_token, handler });
        }
        if let Some(tx) = on_event {
            conn.listeners.lock().unwrap().insert(run_id.clone(), tx);
        }

        let rpc_timeout = Duration::from_millis(
            params
                .timeout_ms
                .map(|t| t.saturating_add(15_000))
                .unwrap_or(DEFAULT_RPC_TIMEOUT_MS),
        );
        let result = conn
            .call_raw(
                "run.start",
                serde_json::to_value(&params)
                    .map_err(|e| PiError::InvalidResponse(e.to_string()))?,
                rpc_timeout,
            )
            .await;
        conn.listeners.lock().unwrap().remove(&run_id);
        conn.tool_auths.lock().unwrap().remove(&run_id);
        result
    }

    /// Cancel an active turn or durable run on the currently live worker (if any).
    pub async fn cancel_run(
        &self,
        run_id: &str,
        reason: Option<&str>,
    ) -> Result<RunCancelResult, PiError> {
        let conn = {
            let slot = self.inner.worker.lock().await;
            slot.clone()
        };
        let Some(conn) = conn.filter(|c| c.is_alive()) else {
            return Ok(RunCancelResult {
                ok: true,
                run_id: run_id.to_owned(),
                cancelled: false,
            });
        };
        conn.call_raw(
            "run.cancel",
            serde_json::to_value(RunCancelParams {
                run_id: run_id.to_owned(),
                reason: reason.map(str::to_owned),
            })
            .unwrap_or_else(|_| json!({})),
            Duration::from_secs(5),
        )
        .await
    }

    /// Gracefully shut down any active worker immediately (used on server shutdown or tests).
    pub async fn shutdown(&self) {
        let retiring = {
            let mut slot = self.inner.worker.lock().await;
            slot.take()
        };
        if let Some(conn) = retiring {
            conn.close_and_wait(true).await;
            self.inner.active_workers.fetch_sub(1, Ordering::AcqRel);
        }
    }
}

// ============================================================================
// Inbound JSON-RPC 2.0 Frame Demultiplexer
// ============================================================================

fn dispatch_inbound_frame(
    msg: Value,
    pending: &PendingMap,
    listeners: &ListenerMap,
    tool_auths: &ToolAuthMap,
    outbound: &mpsc::UnboundedSender<Value>,
) {
    let has_method = msg.get("method").and_then(Value::as_str).is_some();
    let has_id = msg.get("id").is_some();

    // 1. Response to an outbound host -> worker request
    if !has_method && has_id {
        let key = match msg.get("id") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => return,
        };
        let tx = pending.lock().unwrap().remove(&key);
        let Some(tx) = tx else {
            return;
        };
        if let Some(err) = msg.get("error") {
            let code = err
                .get("code")
                .and_then(Value::as_i64)
                .unwrap_or(rpc_error_codes::INTERNAL_ERROR);
            let message = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Worker RPC failed")
                .to_owned();
            let data = err.get("data").cloned();
            let _ = tx.send(Err(PiError::Rpc {
                code,
                message,
                data,
            }));
        } else {
            let result = msg.get("result").cloned().unwrap_or(Value::Null);
            let _ = tx.send(Ok(result));
        }
        return;
    }

    // 2. Notification from worker (`run.delta`, `run.thinking`, `run.tool_call`, `run.usage`, `run.status`, `run.done`, `run.error`)
    if has_method && !has_id {
        let method = msg
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if method.starts_with("run.")
            && let Some(params) = msg.get("params")
            && let Ok(event) = serde_json::from_value::<RunStreamEvent>(params.clone())
        {
            let run_id = event.run_id().to_owned();
            if let Some(tx) = listeners.lock().unwrap().get(&run_id).cloned() {
                let _ = tx.send(event);
            }
        }
        return;
    }

    // 3. Bidirectional request from worker -> host (`host.tool_call`)
    if has_method && has_id {
        let method = msg
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let req_id = msg.get("id").cloned().unwrap_or(Value::Null);
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        if method != "host.tool_call" {
            let _ = outbound.send(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {
                    "code": rpc_error_codes::METHOD_NOT_FOUND,
                    "message": format!("Method not found: {method}"),
                }
            }));
            return;
        }

        let parsed = match serde_json::from_value::<HostToolCallParams>(params) {
            Ok(p) => p,
            Err(e) => {
                let _ = outbound.send(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {
                        "code": rpc_error_codes::INVALID_PARAMS,
                        "message": format!("Invalid host.tool_call params: {e}"),
                    }
                }));
                return;
            }
        };

        // Constant-time verification of per-run `runToken` before executing any domain tool!
        let authorized_handler = {
            let guard = tool_auths.lock().unwrap();
            guard.get(&parsed.run_id).and_then(|reg| {
                let valid: bool = reg
                    .run_token
                    .as_bytes()
                    .ct_eq(parsed.run_token.as_bytes())
                    .into();
                valid.then(|| reg.handler.clone())
            })
        };

        let out_tx = outbound.clone();
        let Some(handler) = authorized_handler else {
            let _ = out_tx.send(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": HostToolCallResult {
                    ok: false,
                    content: None,
                    content_blocks: None,
                    error: Some("工具调用授权无效或已过期。".into()),
                }
            }));
            return;
        };

        // Spawn async execution so stdout reader never blocks while tools run.
        tokio::spawn(async move {
            let outcome = handler(parsed).await;
            let _ = out_tx.send(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": outcome,
            }));
        });
    }
}
