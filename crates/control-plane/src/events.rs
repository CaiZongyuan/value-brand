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
    sync::watch,
    time::{self, Instant},
};

use crate::{ApiError, AuthSession, Snapshot, UNAUTHORIZED};

const HEARTBEAT: Duration = Duration::from_secs(15);

#[derive(Clone)]
struct Events {
    state: Snapshot,
    changed: Arc<watch::Sender<()>>,
}

// A single sampler sees both local writes and commits on the other SQLite connections.
// Readers consume only the latest sequence, so a stalled stream retains no history.
pub(crate) fn routes(state: &Snapshot) -> Router {
    let events = Events {
        state: state.clone(),
        changed: Arc::new(watch::Sender::new(())),
    };
    let weak = Arc::downgrade(&events.changed);
    let db = state.db.clone();
    tokio::spawn(async move {
        let mut previous = None;
        loop {
            time::sleep(Duration::from_millis(250)).await;
            let Some(changed) = weak.upgrade() else { break };
            if changed.receiver_count() == 0 {
                previous = None;
                continue;
            }
            let Ok(connection) = db.try_lock() else {
                continue;
            };
            let version =
                connection.query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0));
            let current = version.map(|v| (v, connection.total_changes())).ok();
            if previous != current || current.is_none() {
                previous = current;
                changed.send_replace(());
            }
        }
    });
    Router::new()
        .route("/api/realtime/events", get(open))
        .with_state(events)
}

struct Subscription {
    db: Snapshot,
    session: AuthSession,
    changed: watch::Receiver<()>,
    last: Option<i64>,
    refresh: Instant,
}

impl Subscription {
    fn sequence(&mut self) -> Result<i64, ApiError> {
        let db = self.db.connection()?;
        let (seq, remaining) = db
            .prepare_cached(
                "SELECT COALESCE((SELECT max(seq) FROM auth_changes WHERE user_id=s.userId),0),
                max(1, CAST((julianday(s.expiresAt)-julianday('now'))*86400000 AS INTEGER))
             FROM auth_session s JOIN auth_user u ON s.userId=u.id
             WHERE s.id=? AND s.userId=? AND julianday(s.expiresAt)>julianday('now')
             AND (SELECT id FROM instance)=?",
            )?
            .query_row(
                params![
                    self.session.session_id,
                    self.session.user_id,
                    self.session.instance_id
                ],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()?
            .ok_or(UNAUTHORIZED)?;
        self.refresh = Instant::now() + HEARTBEAT.min(Duration::from_millis(remaining as u64));
        Ok(seq)
    }
}

async fn open(
    State(events): State<Events>,
    Extension(session): Extension<AuthSession>,
) -> Result<Response, ApiError> {
    let mut subscriber = Subscription {
        db: events.state,
        session,
        changed: events.changed.subscribe(),
        last: None,
        refresh: Instant::now(),
    };
    subscriber.sequence()?;
    let body = stream::unfold(subscriber, |mut sub| async move {
        loop {
            let seq = sub.sequence().ok()?;
            if sub.last.is_none_or(|last| seq > last) {
                sub.last = Some(seq);
                let event = Event::default()
                    .json_data(serde_json::json!({ "seq": seq }))
                    .ok()?;
                return Some((Ok::<_, Infallible>(event), sub));
            }
            if let Ok(Err(_)) = time::timeout_at(sub.refresh, sub.changed.changed()).await {
                return None;
            }
        }
    });
    Ok((
        [
            ("cache-control", "no-store, no-transform"),
            ("x-accel-buffering", "no"),
        ],
        Sse::new(body).keep_alive(KeepAlive::new().interval(HEARTBEAT).text("keep-alive")),
    )
        .into_response())
}
