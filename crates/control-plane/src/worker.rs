use std::{error::Error, io, process::Stdio, time::Duration};

use axum::{Router, extract::Request, http::Method};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    sync::{oneshot, watch},
    task::JoinHandle,
    time::{sleep, timeout},
};
use tower::ServiceExt;

use crate::{Snapshot, compat};

pub(crate) type Endpoint = watch::Receiver<Option<Router>>;

// Keep the complete assistant wake-up transaction on the worker. The selected handler
// rechecks membership and the room audience inside its transaction.
fn core_message(request: &Request, state: &Snapshot) -> bool {
    let Some(path) = request.uri().path().strip_prefix("/api/conversations/") else {
        return false;
    };
    let Some((room, action)) = path.split_once('/') else {
        return false;
    };
    if action == "read" {
        return true;
    }
    if action != "messages" {
        return false;
    }
    if request.method() != Method::POST {
        return true;
    }
    let query = request.uri().query().unwrap_or_default();
    if form_urlencoded::parse(query.as_bytes()).any(|(key, _)| key == "localApp") {
        return true;
    }
    let Ok(room) = percent_encoding::percent_decode_str(room).decode_utf8() else {
        return true;
    };
    let Ok(db) = state.connection() else {
        return true;
    };
    db.prepare_cached(
        "SELECT 1 FROM chat_rooms r WHERE r.id=? AND r.kind IN ('direct','group')
         AND NOT EXISTS (SELECT 1 FROM chat_members m WHERE m.roomId=r.id
            AND m.kind='agent' AND m.endSeq IS NULL)",
    )
    .and_then(|mut statement| statement.exists([room.as_ref()]))
    .unwrap_or(true)
}

// Choose a single owner before dispatch. An interrupted write is never replayed on the other router.
pub(crate) fn fallback(endpoint: Option<Endpoint>, standby: Router, state: Snapshot) -> Router {
    let Some(endpoint) = endpoint else {
        return standby;
    };
    Router::new().fallback(move |request: Request| {
        let target = match endpoint.borrow().as_ref() {
            Some(proxy) if !core_message(&request, &state) => proxy.clone(),
            _ => standby.clone(),
        };
        target.oneshot(request)
    })
}

fn command() -> Command {
    let mut child = Command::new("node");
    child
        .args(["--import", "tsx", "apps/server/start.ts"])
        .kill_on_drop(true);
    child
}

pub(crate) async fn legacy() -> Result<(), Box<dyn Error>> {
    let mut cmd = command();
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(cmd.as_std_mut().exec().into())
    }
    #[cfg(not(unix))]
    {
        if cmd.status().await?.success() {
            Ok(())
        } else {
            Err("Hono exited with an error".into())
        }
    }
}

async fn launch() -> io::Result<(Child, Router)> {
    let mut child = command()
        .arg("--private")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut lines = BufReader::new(child.stdout.take().expect("piped stdout")).lines();
    let port = timeout(Duration::from_secs(90), async {
        while let Some(line) = lines.next_line().await? {
            if let Some(value) = line.strip_prefix("FIOLY_WORKER_PORT=") {
                return value
                    .parse::<u16>()
                    .ok()
                    .filter(|&p| p != 0)
                    .ok_or_else(|| io::Error::other("invalid worker address"));
            }
            eprintln!("{line}");
        }
        Err(io::Error::other(
            "application worker exited before initialization",
        ))
    })
    .await??;
    tokio::spawn(async move {
        while let Ok(Some(line)) = lines.next_line().await {
            eprintln!("{line}");
        }
    });
    Ok((child, compat::routes(port)))
}

pub(crate) struct Worker {
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

impl Worker {
    pub(crate) async fn close(self) {
        let _ = self.stop.send(());
        let _ = self.task.await;
    }
}

pub(crate) async fn start() -> io::Result<(Endpoint, Worker)> {
    let (mut child, proxy) = launch().await?;
    let (publish, endpoint) = watch::channel(Some(proxy));
    let (stop, mut stopping) = oneshot::channel();
    let task = tokio::spawn(async move {
        loop {
            // Child::wait closes stdin by default. Keep our liveness pipe until shutdown.
            let liveness = child.stdin.take();
            tokio::select! {
                _ = &mut stopping => {
                    // Closing stdin drains the worker on Windows as well as Unix.
                    drop(liveness);
                    if timeout(Duration::from_secs(45), child.wait()).await.is_err() {
                        let _ = child.kill().await;
                    }
                    return;
                }
                _ = child.wait() => { publish.send_replace(None); }
            }
            eprintln!("Application worker exited. Serving core routes during recovery.");
            let mut delay = 1;
            loop {
                tokio::select! {
                    _ = &mut stopping => return,
                    result = async { sleep(Duration::from_secs(delay)).await; launch().await } => {
                        if let Ok((next, proxy)) = result {
                            child = next;
                            publish.send_replace(Some(proxy));
                            break;
                        }
                        delay = (delay * 2).min(30);
                    }
                }
            }
        }
    });
    Ok((endpoint, Worker { stop, task }))
}

pub(crate) async fn shutdown() {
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
