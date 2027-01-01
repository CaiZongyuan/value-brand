use std::pin::pin;

use axum::{
    body::{Body, BodyDataStream},
    http::Request,
};
use futures_util::{StreamExt, poll};
use rusqlite::Connection;
use tokio::{runtime::Handle, sync::oneshot};
use tower::ServiceExt;

use super::*;

fn database() -> Snapshot {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE instance(id TEXT);
         INSERT INTO instance VALUES('here');
         CREATE TABLE auth_user(id TEXT);
         INSERT INTO auth_user VALUES('alice');
         CREATE TABLE auth_session(id TEXT,userId TEXT,expiresAt TEXT);
         INSERT INTO auth_session VALUES('phone','alice','2099-01-01');
         CREATE TABLE auth_changes(user_id TEXT,seq INTEGER);",
    )
    .unwrap();
    Snapshot::from_connection(db, false).unwrap()
}

async fn connect(app: &Router) -> BodyDataStream {
    let request = Request::get("/api/realtime/events")
        .extension(AuthSession {
            instance_id: "here".into(),
            user_id: "alice".into(),
            session_id: "phone".into(),
            expires_at: "2099-01-01".into(),
            role: "user".into(),
        })
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), 200);
    response.into_body().into_data_stream()
}

async fn frame(stream: &mut BodyDataStream, seq: i64) {
    let next = time::timeout(Duration::from_secs(2), stream.next())
        .await
        .unwrap();
    assert_eq!(
        next.unwrap().unwrap(),
        format!("data: {{\"seq\":{seq}}}\n\n")
    );
}

#[tokio::test]
async fn one_sampler_only_while_subscribed_including_immediate_reconnect() {
    let state = database();
    let app = routes(&state);
    let metrics = Handle::current().metrics();
    let commit = |sql| state.connection().unwrap().execute_batch(sql).unwrap();
    assert_eq!(metrics.num_alive_tasks(), 0);
    let mut first = connect(&app).await;
    let mut second = connect(&app).await;
    frame(&mut first, 0).await;
    frame(&mut second, 0).await;
    assert_eq!(metrics.num_alive_tasks(), 1);
    drop(first);
    commit("INSERT INTO auth_changes VALUES('alice',1)");
    frame(&mut second, 1).await;
    drop(second);

    let mut again = connect(&app).await;
    frame(&mut again, 1).await;
    // A commit between the initial frame and the new sampler's first tick must be visible.
    commit("INSERT INTO auth_changes VALUES('alice',2)");
    frame(&mut again, 2).await;
    drop(again);
    tokio::task::yield_now().await;
    assert_eq!(metrics.num_alive_tasks(), 0);

    commit("INSERT INTO auth_changes VALUES('alice',3)");
    let mut resumed = connect(&app).await;
    frame(&mut resumed, 3).await;
    commit("DELETE FROM auth_session");
    assert!(
        time::timeout(Duration::from_secs(2), resumed.next())
            .await
            .unwrap()
            .is_none()
    );
    tokio::task::yield_now().await;
    assert_eq!(metrics.num_alive_tasks(), 0);
}

#[tokio::test]
async fn opening_and_reading_streams_yield_while_writer_owns_connection() {
    let state = database();
    let app = routes(&state);
    let mut existing = connect(&app).await;
    let mut probe = connect(&app).await;
    let mut buffered = connect(&app).await;
    frame(&mut existing, 0).await;
    frame(&mut probe, 0).await;
    state
        .connection()
        .unwrap()
        .execute_batch("INSERT INTO auth_changes VALUES('alice',1)")
        .unwrap();
    // Wait until the shared sampler has signaled changed so existing will query SQLite immediately.
    frame(&mut probe, 1).await;
    drop(probe);
    let (locked, ready) = oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel();
    let writer = tokio::task::spawn_blocking(move || {
        let _guard = state.connection().unwrap();
        locked.send(()).unwrap();
        wait.recv_timeout(Duration::from_secs(2))
    });
    ready.await.unwrap();
    // The initial frame captured in open() must emit without re-querying SQLite.
    frame(&mut buffered, 0).await;
    let mut stream = pin!(connect(&app));
    assert!(poll!(&mut stream).is_pending());
    assert!(poll!(existing.next()).is_pending());
    release.send(()).unwrap();
    writer.await.unwrap().unwrap();
    frame(&mut existing, 1).await;
    frame(&mut stream.await, 1).await;
}
