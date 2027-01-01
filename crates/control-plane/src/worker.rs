use std::{error::Error, io, process::Stdio, time::Duration};

use axum::{
    Router,
    extract::Request,
    http::{
        Method, Uri,
        header::{AUTHORIZATION, COOKIE},
    },
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    sync::{oneshot, watch},
    task::JoinHandle,
    time::{sleep, timeout},
};
use tower::ServiceExt;

use crate::{AuthSession, Snapshot, compat};

pub(crate) type Endpoint = watch::Receiver<Option<Router>>;

// Keep the complete assistant wake-up transaction on the worker. The selected handler
// rechecks membership and the room audience inside its transaction.
async fn core_message(method: &Method, uri: &Uri, authenticated: bool, state: Snapshot) -> bool {
    let Some(path) = uri.path().strip_prefix("/api/conversations/") else {
        return false;
    };
    let Some((room, action)) = path.split_once('/') else {
        return false;
    };
    if action != "messages" {
        return false;
    }
    if method != Method::POST {
        return true;
    }
    // Reject unauthenticated POSTs on the standby auth layer without acquiring SQLite.
    if !authenticated {
        return true;
    }
    let query = uri.query().unwrap_or_default();
    if form_urlencoded::parse(query.as_bytes()).any(|(key, _)| key == "localApp") {
        return true;
    }
    let Ok(room) = percent_encoding::percent_decode_str(room).decode_utf8() else {
        return true;
    };
    let room = room.into_owned();
    tokio::task::spawn_blocking(move || human_only(&state, &room))
        .await
        .unwrap_or(true)
}

fn human_only(state: &Snapshot, room: &str) -> bool {
    let Ok(db) = state.read_connection() else {
        return true;
    };
    db.prepare_cached(
        "SELECT 1 FROM chat_rooms r WHERE r.id=? AND r.kind IN ('direct','group')
         AND NOT EXISTS (SELECT 1 FROM chat_members m WHERE m.roomId=r.id
            AND m.kind='agent' AND m.endSeq IS NULL)",
    )
    .and_then(|mut statement| statement.exists([room]))
    .unwrap_or(true)
}

// Choose a single owner before dispatch. An interrupted write is never replayed on the other router.
pub(crate) fn fallback(endpoint: Option<Endpoint>, standby: Router, state: Snapshot) -> Router {
    let Some(endpoint) = endpoint else {
        return standby;
    };
    Router::new().fallback(move |request: Request| {
        let proxy = endpoint.borrow().clone();
        let standby = standby.clone();
        let state = state.clone();
        async move {
            let authenticated = request.headers().contains_key(COOKIE)
                || request.headers().contains_key(AUTHORIZATION)
                || request.extensions().get::<AuthSession>().is_some();
            let target = match proxy {
                Some(proxy)
                    if !core_message(request.method(), request.uri(), authenticated, state)
                        .await =>
                {
                    proxy
                }
                _ => standby,
            };
            target.oneshot(request).await
        }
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

#[tokio::test]
async fn dispatch_keeps_the_selected_worker_and_recovers_on_the_next_request() {
    use axum::{body::Body, http::StatusCode};

    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE instance(id TEXT);
         INSERT INTO instance VALUES('here');
         CREATE TABLE chat_rooms(id TEXT,kind TEXT);
         INSERT INTO chat_rooms VALUES('trip','group');
         CREATE TABLE chat_members(roomId TEXT,kind TEXT,endSeq INTEGER);
         INSERT INTO chat_members VALUES('trip','agent',NULL);",
    )
    .unwrap();
    let state = Snapshot::from_connection(db, false).unwrap();
    let handler = |status: StatusCode| Router::new().fallback(move || async move { status });
    let (publish, endpoint) = watch::channel(Some(handler(StatusCode::SERVICE_UNAVAILABLE)));
    let app = fallback(Some(endpoint), handler(StatusCode::CREATED), state.clone());
    let send = || {
        app.clone().oneshot(
            Request::post("/api/conversations/trip/messages")
                .header(AUTHORIZATION, "Bearer test")
                .body(Body::empty())
                .unwrap(),
        )
    };

    // Unauthenticated POSTs route directly to standby without touching the SQLite mutex.
    {
        let (locked, ready) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let held = state.clone();
        let holder = tokio::task::spawn_blocking(move || {
            let _guard = held.connection().unwrap();
            locked.send(()).unwrap();
            wait.recv_timeout(Duration::from_secs(2))
        });
        ready.await.unwrap();
        let unauth = timeout(
            Duration::from_secs(1),
            app.clone().oneshot(
                Request::post("/api/conversations/trip/messages")
                    .body(Body::empty())
                    .unwrap(),
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(unauth.status(), StatusCode::CREATED);
        release.send(()).unwrap();
        holder.await.unwrap().unwrap();
    }

    // A failed worker response must never cause a second dispatch to the standby.
    assert_eq!(
        send().await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    publish.send_replace(None);
    assert_eq!(send().await.unwrap().status(), StatusCode::CREATED);
    publish.send_replace(Some(handler(StatusCode::ACCEPTED)));
    assert_eq!(send().await.unwrap().status(), StatusCode::ACCEPTED);
    state
        .connection()
        .unwrap()
        .execute_batch("UPDATE chat_members SET endSeq=1")
        .unwrap();
    assert_eq!(send().await.unwrap().status(), StatusCode::CREATED);
}
