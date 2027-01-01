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
use rusqlite::{OptionalExtension, params};
use tokio::{
    sync::{Mutex, watch},
    task::spawn_blocking,
    time::{self, Instant},
};

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED};

const HEARTBEAT: Duration = Duration::from_secs(15);

struct Events {
    state: Snapshot,
    changed: watch::Sender<()>,
}

pub(crate) fn routes(state: &Snapshot) -> Router {
    let events = Events {
        state: state.clone(),
        changed: watch::Sender::new(()),
    };
    Router::new()
        .route("/api/realtime/events", get(open))
        .with_state(Arc::new(Mutex::new(events)))
}

// One sampler per active set of streams. A fresh channel on reconnect keeps the
// previous sampler's closed() signal permanent, even during a rapid reconnect.
async fn sample(state: Snapshot, changed: watch::Sender<()>) {
    let mut previous = None;
    loop {
        tokio::select! {
            _ = changed.closed() => return,
            _ = time::sleep(Duration::from_millis(250)) => {}
        }
        let db = state.db.clone();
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
        // Always signal the first sample to cover commits since the initial frame.
        if previous != current || current.is_none() {
            previous = current;
            changed.send_replace(());
        }
    }
}

impl Events {
    fn subscribe(&mut self) -> watch::Receiver<()> {
        // Pin the channel before counting so the last other stream can safely drop.
        let receiver = self.changed.subscribe();
        if self.changed.receiver_count() > 1 {
            return receiver;
        }
        let (changed, receiver) = watch::channel(());
        self.changed = changed.clone();
        tokio::spawn(sample(self.state.clone(), changed));
        receiver
    }

    fn sequence(&self, session: &AuthSession) -> Result<(i64, Instant), ApiError> {
        let db = self.state.connection()?;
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
}

struct Subscription {
    events: Arc<Mutex<Events>>,
    session: AuthSession,
    changed: watch::Receiver<()>,
    refresh: Instant,
}

impl Subscription {
    async fn sequence(&mut self) -> Result<i64, ApiError> {
        // Queue readers asynchronously so one change cannot tie up a blocking
        // thread per stream waiting for the same SQLite connection.
        let events = self.events.clone().lock_owned().await;
        let session = self.session.clone();
        let (seq, refresh) = spawn_blocking(move || events.sequence(&session))
            .await
            .map_err(|_| INTERNAL_ERROR)??;
        self.refresh = refresh;
        Ok(seq)
    }
}

async fn open(
    State(events): State<Arc<Mutex<Events>>>,
    Extension(session): Extension<AuthSession>,
) -> Result<Response, ApiError> {
    let changed = events.lock().await.subscribe();
    let mut subscriber = Subscription {
        events,
        session,
        changed,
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
                if let Ok(Err(_)) = time::timeout_at(sub.refresh, sub.changed.changed()).await {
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
