use axum::{body::Body, http::Request};
use tower::ServiceExt;

use super::*;

fn seed(path: &Path) {
    Connection::open(path).unwrap().execute_batch(
        "CREATE TABLE instance(id TEXT);
         INSERT INTO instance VALUES ('here');
         CREATE TABLE auth_user(id TEXT, name TEXT, email TEXT, role TEXT);
         INSERT INTO auth_user VALUES ('alice', 'Alice', 'alice@example.test', 'admin');
         CREATE TABLE chat_rooms(id TEXT, kind TEXT, ownerId TEXT, closed INTEGER);
         INSERT INTO chat_rooms VALUES ('ops', 'ops', 'alice', 0);
         CREATE TABLE chat_members(roomId TEXT, participantId TEXT, kind TEXT, startSeq INTEGER, endSeq INTEGER);
         INSERT INTO chat_members VALUES ('ops', 'alice', 'human', 1, NULL);",
    ).unwrap();
}

#[test]
fn opens_an_existing_file_read_only() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snapshot.sqlite");
    assert!(router(&path, false).is_err());
    assert!(!path.exists());
    seed(&path);
    let state = Snapshot::open(&path, false).unwrap();
    let db = state.connection().unwrap();
    assert!(db.is_readonly("main").unwrap());
    assert!(db.execute("DELETE FROM instance", []).is_err());
}

fn identity(instance: &str, user: &str) -> VerifiedIdentity {
    VerifiedIdentity {
        instance_id: instance.into(),
        user_id: user.into(),
    }
}

#[tokio::test]
async fn only_trusts_a_verified_account_from_this_instance() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snapshot.sqlite");
    seed(&path);
    let app = router(&path, true).unwrap();
    for (principal, expected) in [
        (None, 401),
        (Some(identity("elsewhere", "alice")), 401),
        (Some(identity("here", "missing")), 401),
        (Some(identity("here", "alice")), 200),
    ] {
        let mut request = Request::get("/api/me?userId=alice")
            .header("x-user-id", "alice")
            .header("x-role", "admin")
            .header("x-expected-user", "alice")
            .header("authorization", "Bearer forged")
            .body(Body::empty())
            .unwrap();
        if let Some(principal) = principal {
            request.extensions_mut().insert(principal);
        }
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), expected);
        assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
    }
}

#[tokio::test]
async fn disabling_community_blocks_the_ops_owner_before_message_lookup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snapshot.sqlite");
    seed(&path);
    let request = Request::post("/api/conversations/ops/message-receipt")
        .extension(identity("here", "alice"))
        .body(Body::from(r#"{"clientMessageId":"first"}"#))
        .unwrap();
    let response = router(&path, false)
        .unwrap()
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}
