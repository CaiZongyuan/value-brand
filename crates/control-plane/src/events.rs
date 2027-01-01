use std::{convert::Infallible, sync::Arc, time::Duration};

use axum::{
    Extension, Router,
    extract::State,
    response::{
        IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
    routing::get,
};
use futures_util::stream;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use tokio::{
    sync::{Mutex, broadcast, watch},
    task::spawn_blocking,
    time::{self, Instant},
};

use crate::{
    ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED,
    dataspace::{SpaceHint, SpaceNotifier},
};

const HEARTBEAT: Duration = Duration::from_secs(15);

struct Events {
    state: Snapshot,
    changed: watch::Sender<()>,
    notifier: Arc<SpaceNotifier>,
}

pub(crate) fn routes(state: &Snapshot) -> Router {
    routes_with_notifier(state, SpaceNotifier::shared())
}

pub(crate) fn routes_with_notifier(state: &Snapshot, notifier: Arc<SpaceNotifier>) -> Router {
    let events = Events {
        state: state.clone(),
        changed: watch::Sender::new(()),
        notifier,
    };
    Router::new()
        .route("/api/realtime/events", get(open))
        .with_state(Arc::new(Mutex::new(events)))
}

// One sampler per active set of streams. A fresh channel on reconnect keeps the
// previous sampler's closed() signal permanent, even during a rapid reconnect.
async fn sample(state: Snapshot, changed: watch::Sender<()>) {
    // On file-backed WAL databases, poll PRAGMA data_version on a private RO connection so
    // the sampler never contends with the writer mutex.
    let ro_sampler = state.db.path().and_then(|path| {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
        conn.execute_batch("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;")
            .ok()?;
        Some(Arc::new(std::sync::Mutex::new(conn)))
    });
    let mut previous = None;
    loop {
        tokio::select! {
            _ = changed.closed() => return,
            _ = time::sleep(Duration::from_millis(250)) => {}
        }
        let current = if let Some(sampler) = &ro_sampler {
            let sampler = sampler.clone();
            let Ok(sample) = spawn_blocking(move || {
                let conn = sampler.lock().ok()?;
                let version = conn
                    .query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0))
                    .ok()?;
                Some((version, 0u64))
            })
            .await
            else {
                continue;
            };
            sample
        } else {
            let db = state.db.writer().clone();
            let Ok(Some(current)) = spawn_blocking(move || {
                let connection = db.try_lock().ok()?;
                let version =
                    connection.query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0));
                Some(version.map(|v| (v, connection.total_changes())).ok())
            })
            .await
            else {
                continue;
            };
            current
        };
        // Always signal the first sample to cover commits since the initial frame.
        if previous != current || current.is_none() {
            previous = current;
            changed.send_replace(());
        }
    }
}

fn read_sequence(state: &Snapshot, session: &AuthSession) -> Result<(i64, Instant), ApiError> {
    let db = state.read_connection()?;
    let (seq, remaining) = db
        .prepare_cached(
            "SELECT COALESCE((SELECT max(seq) FROM auth_changes WHERE user_id=s.userId),0),
            max(1, CAST((julianday(s.expiresAt)-julianday('now'))*86400000 AS INTEGER))
         FROM auth_session s JOIN auth_user u ON s.userId=u.id
         WHERE s.id=? AND s.userId=? AND julianday(s.expiresAt)>julianday('now')
         AND (SELECT id FROM instance)=?",
        )?
        .query_row(
            params![session.session_id, session.user_id, session.instance_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional()?
        .ok_or(UNAUTHORIZED)?;
    Ok((
        seq,
        Instant::now() + HEARTBEAT.min(Duration::from_millis(remaining as u64)),
    ))
}

fn check_space_hint(
    state: &Snapshot,
    session: &AuthSession,
    hint: &SpaceHint,
) -> Result<bool, ApiError> {
    let db = state.read_connection()?;
    // Verify the session is still live before forwarding any realtime space hint.
    let session_valid: bool = db
        .prepare_cached(
            "SELECT 1 FROM auth_session s JOIN auth_user u ON s.userId=u.id
             WHERE s.id=? AND s.userId=? AND julianday(s.expiresAt)>julianday('now')
             AND (SELECT id FROM instance)=?",
        )?
        .exists(params![
            session.session_id,
            session.user_id,
            session.instance_id
        ])?;
    if !session_valid {
        return Err(UNAUTHORIZED);
    }
    // Minimal test schemas may not include DataSpace tables; treat missing table as not a member.
    let mut stmt = match db.prepare_cached(
        "SELECT m.subject_id
         FROM data_space_members m
         JOIN data_spaces s ON s.space_id = m.space_id
         WHERE m.space_id = ?1 AND m.user_id = ?2
           AND m.revoked_at IS NULL AND s.deleted_at IS NULL",
    ) {
        Ok(stmt) => stmt,
        Err(rusqlite::Error::SqliteFailure(_, Some(ref msg)))
            if msg.contains("no such table") =>
        {
            return Ok(false);
        }
        Err(err) => return Err(err.into()),
    };
    let member_subject: Option<Option<String>> = stmt
        .query_row(params![hint.space_id, session.user_id], |row| row.get(0))
        .optional()?;
    let Some(member_subject) = member_subject else {
        return Ok(false);
    };
    match (member_subject, &hint.subject_id) {
        // Space-wide member sees all hints for this space.
        (None, _) => Ok(true),
        // Subject-scoped member sees space-wide hints and hints for their own subject only.
        (Some(_), None) => Ok(true),
        (Some(m_subj), Some(h_subj)) => Ok(&m_subj == h_subj),
    }
}

impl Events {
    fn subscribe(&mut self) -> (watch::Receiver<()>, broadcast::Receiver<SpaceHint>) {
        let space_rx = self.notifier.subscribe();
        // Pin the channel before counting so the last other stream can safely drop.
        let receiver = self.changed.subscribe();
        if self.changed.receiver_count() > 1 {
            return (receiver, space_rx);
        }
        let (changed, receiver) = watch::channel(());
        self.changed = changed.clone();
        tokio::spawn(sample(self.state.clone(), changed));
        (receiver, space_rx)
    }
}

struct Subscription {
    events: Arc<Mutex<Events>>,
    state: Snapshot,
    session: AuthSession,
    changed: watch::Receiver<()>,
    space_rx: broadcast::Receiver<SpaceHint>,
    refresh: Instant,
}

impl Subscription {
    async fn sequence(&mut self) -> Result<i64, ApiError> {
        let session = self.session.clone();
        let (seq, refresh) = if self.state.db.path().is_some() {
            // File-backed WAL DB: fan out concurrently across the read-only pool.
            let state = self.state.clone();
            spawn_blocking(move || read_sequence(&state, &session))
                .await
                .map_err(|_| INTERNAL_ERROR)??
        } else {
            // Single-connection in-memory DB: queue readers asynchronously so one change
            // cannot tie up a blocking thread per stream waiting for the same SQLite lock.
            let events = self.events.clone().lock_owned().await;
            spawn_blocking(move || read_sequence(&events.state, &session))
                .await
                .map_err(|_| INTERNAL_ERROR)??
        };
        self.refresh = refresh;
        Ok(seq)
    }

    async fn authorize_space_hint(&self, hint: SpaceHint) -> Result<bool, ApiError> {
        let session = self.session.clone();
        if self.state.db.path().is_some() {
            let state = self.state.clone();
            spawn_blocking(move || check_space_hint(&state, &session, &hint))
                .await
                .map_err(|_| INTERNAL_ERROR)?
        } else {
            let events = self.events.clone().lock_owned().await;
            spawn_blocking(move || check_space_hint(&events.state, &session, &hint))
                .await
                .map_err(|_| INTERNAL_ERROR)?
        }
    }
}

async fn open(
    State(events): State<Arc<Mutex<Events>>>,
    Extension(session): Extension<AuthSession>,
) -> Result<Response, ApiError> {
    let ((changed, space_rx), state) = {
        let mut guard = events.lock().await;
        (guard.subscribe(), guard.state.clone())
    };
    let mut subscriber = Subscription {
        events,
        state,
        session,
        changed,
        space_rx,
        refresh: Instant::now(),
    };
    let initial = subscriber.sequence().await?;
    let body = stream::unfold(
        (subscriber, Some(initial), initial),
        |(mut sub, pending, mut last)| async move {
            if let Some(seq) = pending {
                let event = Event::default()
                    .json_data(serde_json::json!({ "seq": seq }))
                    .ok()?;
                return Some((Ok::<_, Infallible>(event), (sub, None, seq)));
            }
            loop {
                tokio::select! {
                    wake = time::timeout_at(sub.refresh, sub.changed.changed()) => {
                        if let Ok(Err(_)) = wake {
                            return None;
                        }
                        let seq = sub.sequence().await.ok()?;
                        if seq > last {
                            last = seq;
                            let event = Event::default()
                                .json_data(serde_json::json!({ "seq": seq }))
                                .ok()?;
                            return Some((Ok::<_, Infallible>(event), (sub, None, last)));
                        }
                    }
                    hint = sub.space_rx.recv() => {
                        match hint {
                            Ok(hint) => match sub.authorize_space_hint(hint.clone()).await {
                                Ok(true) => {
                                    let event = Event::default()
                                        .event("space")
                                        .json_data(&hint)
                                        .ok()?;
                                    return Some((Ok::<_, Infallible>(event), (sub, None, last)));
                                }
                                Ok(false) => {}
                                Err(_) => return None,
                            },
                            Err(broadcast::error::RecvError::Lagged(_)) => {
                                if sub.sequence().await.is_err() {
                                    return None;
                                }
                                let event = Event::default()
                                    .event("space")
                                    .json_data(serde_json::json!({ "kind": "resync" }))
                                    .ok()?;
                                return Some((Ok::<_, Infallible>(event), (sub, None, last)));
                            }
                            Err(broadcast::error::RecvError::Closed) => {
                                // Detach a closed test notifier without terminating auth_changes.
                                sub.space_rx = SpaceNotifier::new(16).subscribe();
                            }
                        }
                    }
                }
            }
        },
    );
    Ok((
        [
            ("cache-control", "no-store, no-transform"),
            ("x-accel-buffering", "no"),
        ],
        Sse::new(body).keep_alive(KeepAlive::new().interval(HEARTBEAT).text("keep-alive")),
    )
        .into_response())
}

#[cfg(test)]
mod tests;
