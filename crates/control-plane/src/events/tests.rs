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

#[tokio::test]
async fn space_notifier_delivers_large_space_hints_with_acl_and_subject_isolation() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE instance(id TEXT);
         INSERT INTO instance VALUES('here');
         CREATE TABLE auth_user(id TEXT);
         INSERT INTO auth_user VALUES('coach'), ('member1'), ('member2'), ('outsider'), ('revoked');
         CREATE TABLE auth_session(id TEXT,userId TEXT,expiresAt TEXT);
         INSERT INTO auth_session VALUES
           ('s-coach','coach','2099-01-01'),
           ('s-m1','member1','2099-01-01'),
           ('s-m2','member2','2099-01-01'),
           ('s-out','outsider','2099-01-01'),
           ('s-rev','revoked','2099-01-01');
         CREATE TABLE auth_changes(user_id TEXT,seq INTEGER);
         CREATE TABLE data_spaces(space_id TEXT, deleted_at INTEGER);
         INSERT INTO data_spaces VALUES('club-100', NULL);
         CREATE TABLE data_space_members(space_id TEXT, user_id TEXT, subject_id TEXT, revoked_at INTEGER);
         INSERT INTO data_space_members VALUES
           ('club-100', 'coach', NULL, NULL),
           ('club-100', 'member1', 'subj-1', NULL),
           ('club-100', 'member2', 'subj-2', NULL),
           ('club-100', 'revoked', NULL, 1700000000000);",
    )
    .unwrap();
    let state = Snapshot::from_connection(db, false).unwrap();
    let notifier = Arc::new(SpaceNotifier::new(64));
    let app = routes_with_notifier(&state, notifier.clone());

    let connect_user = |uid: &str, sid: &str| {
        let app = app.clone();
        let uid = uid.to_owned();
        let sid = sid.to_owned();
        async move {
            let req = Request::get("/api/realtime/events")
                .extension(AuthSession {
                    instance_id: "here".into(),
                    user_id: uid,
                    session_id: sid,
                    expires_at: "2099-01-01".into(),
                    role: "user".into(),
                })
                .body(Body::empty())
                .unwrap();
            let resp = app.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), 200);
            resp.into_body().into_data_stream()
        }
    };

    let mut s_coach = connect_user("coach", "s-coach").await;
    let mut s_m1 = connect_user("member1", "s-m1").await;
    let mut s_m2 = connect_user("member2", "s-m2").await;
    let mut s_out = connect_user("outsider", "s-out").await;
    let mut s_rev = connect_user("revoked", "s-rev").await;

    frame(&mut s_coach, 0).await;
    frame(&mut s_m1, 0).await;
    frame(&mut s_m2, 0).await;
    frame(&mut s_out, 0).await;
    frame(&mut s_rev, 0).await;

    // 1. Space-wide hint (simulating >32 member fan-out with zero auth_changes writes).
    notifier.publish(SpaceHint {
        space_id: "club-100".into(),
        head_seq: 42,
        subject_id: None,
        kind: "dataSpace".into(),
    });

    for stream in [&mut s_coach, &mut s_m1, &mut s_m2] {
        let raw = time::timeout(Duration::from_secs(2), stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let text = String::from_utf8(raw.to_vec()).unwrap();
        assert!(text.contains("event: space\n"), "got: {text}");
        assert!(text.contains("\"spaceId\":\"club-100\""), "got: {text}");
        assert!(text.contains("\"headSeq\":42"), "got: {text}");
    }

    // Outsider and revoked member must NOT receive space hint.
    assert!(
        time::timeout(Duration::from_millis(120), s_out.next())
            .await
            .is_err()
    );
    assert!(
        time::timeout(Duration::from_millis(120), s_rev.next())
            .await
            .is_err()
    );

    // 2. Subject-scoped hint for subj-1: coach and member1 receive it; member2 does NOT!
    notifier.publish(SpaceHint {
        space_id: "club-100".into(),
        head_seq: 43,
        subject_id: Some("subj-1".into()),
        kind: "dataSpace".into(),
    });
    for stream in [&mut s_coach, &mut s_m1] {
        let raw = time::timeout(Duration::from_secs(2), stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let text = String::from_utf8(raw.to_vec()).unwrap();
        assert!(text.contains("\"headSeq\":43"), "got: {text}");
        assert!(text.contains("\"subjectId\":\"subj-1\""), "got: {text}");
    }
    assert!(
        time::timeout(Duration::from_millis(120), s_m2.next())
            .await
            .is_err()
    );

    // 3. Revoking member1's session immediately closes stream upon next hint.
    state
        .connection()
        .unwrap()
        .execute("DELETE FROM auth_session WHERE id = 's-m1'", [])
        .unwrap();
    notifier.publish(SpaceHint {
        space_id: "club-100".into(),
        head_seq: 44,
        subject_id: Some("subj-1".into()),
        kind: "dataSpace".into(),
    });
    assert!(
        time::timeout(Duration::from_secs(2), s_m1.next())
            .await
            .unwrap()
            .is_none()
    );
}
