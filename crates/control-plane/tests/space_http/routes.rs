use std::{
    io::{Read, Write},
    net::TcpStream,
    sync::{Arc, Mutex},
};

use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::Request,
    routing::get,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

use crate::{AuthSession, Snapshot, VerifiedIdentity};

const BASE: &str = "/api/light-apps/spaces";
const REQUEST: &str = "F8854C05-91E5-489A-8AB7-5D809FDF08C2";

struct Fixture {
    state: Snapshot,
    app: Router,
}

impl Fixture {
    fn new() -> Self {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE instance(id TEXT PRIMARY KEY);
             INSERT INTO instance VALUES ('here');
             CREATE TABLE auth_user(id TEXT PRIMARY KEY,name TEXT,email TEXT,role TEXT);
             INSERT INTO auth_user VALUES ('alice','Alice','a@example.test','user'),
                 ('bob','Bob','b@example.test','user'),('cara','Cara','c@example.test','admin');
             CREATE TABLE auth_session(id TEXT PRIMARY KEY,userId TEXT,expiresAt TEXT);
             INSERT INTO auth_session SELECT 'session-'||id,id,'2099-01-01T00:00:00.000Z' FROM auth_user;
             CREATE TABLE light_app_share_usage(ownerId TEXT PRIMARY KEY,bytes INTEGER,active INTEGER);
             CREATE TABLE light_spaces(ownerId TEXT,requestId TEXT,bytes INTEGER,id TEXT UNIQUE,
                 kind TEXT,title TEXT,html TEXT,state TEXT,version INTEGER,updatedAt INTEGER,
                 fingerprint TEXT,PRIMARY KEY(ownerId,requestId));
             CREATE TRIGGER light_space_insert AFTER INSERT ON light_spaces BEGIN
                 INSERT INTO light_app_share_usage VALUES (NEW.ownerId,NEW.bytes,0),('',NEW.bytes,0)
                 ON CONFLICT(ownerId) DO UPDATE SET bytes=bytes+NEW.bytes;
             END;
             CREATE TRIGGER light_space_update AFTER UPDATE OF bytes ON light_spaces BEGIN
                 UPDATE light_app_share_usage SET bytes=bytes+NEW.bytes-OLD.bytes WHERE ownerId IN ('',NEW.ownerId);
             END;
             CREATE TABLE light_space_members(spaceId TEXT,requestId TEXT,inviteId TEXT UNIQUE,
                 userId TEXT,role TEXT,status TEXT,PRIMARY KEY(spaceId,requestId));
             CREATE TABLE light_space_edits(spaceId TEXT,userId TEXT,requestId TEXT,version INTEGER,
                 fingerprint TEXT,PRIMARY KEY(spaceId,userId,requestId));
             CREATE TABLE auth_changes(user_id TEXT,seq INTEGER,kind TEXT,key TEXT,PRIMARY KEY(user_id,seq));
             CREATE TABLE auth_outbox(user_id TEXT PRIMARY KEY,seq INTEGER);
             CREATE TRIGGER auth_change_pending AFTER INSERT ON auth_changes BEGIN
                 INSERT INTO auth_outbox VALUES (NEW.user_id,NEW.seq)
                 ON CONFLICT(user_id) DO UPDATE SET seq=excluded.seq;
             END;",
        ).unwrap();
        let state = Snapshot {
            db: Arc::new(Mutex::new(db)),
            instance_id: "here".into(),
            community: false,
        };
        let app = super::routes()
            .route("/api/sync", get(crate::sync::page))
            .with_state(state.clone());
        Self { state, app }
    }

    fn sql(&self, sql: &str) {
        self.state.connection().unwrap().execute_batch(sql).unwrap();
    }

    fn scalar<T: rusqlite::types::FromSql>(&self, sql: &str) -> T {
        self.state
            .connection()
            .unwrap()
            .query_row(sql, [], |row| row.get(0))
            .unwrap()
    }

    async fn send(
        &self,
        user: &str,
        method: &str,
        path: &str,
        body: Value,
        expected: u16,
    ) -> Value {
        let url = if path.starts_with("/api/") {
            path.to_owned()
        } else {
            format!("{BASE}{path}")
        };
        let request = Request::builder()
            .method(method)
            .uri(url)
            .header("x-user-id", "alice")
            .header("x-role", "owner")
            .extension(identity(user))
            .extension(session(user))
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(status, expected, "{user} {method} {path}: {body:?}");
        if expected == 204 {
            assert!(body.is_empty());
            return Value::Null;
        }
        let body: Value = serde_json::from_slice(&body).unwrap();
        if expected >= 400 {
            assert!(body["error"].is_string());
        }
        body
    }

    async fn get(&self, user: &str, path: &str) -> Value {
        self.send(user, "GET", path, Value::Null, 200).await
    }

    async fn post(&self, user: &str, path: &str, body: Value) -> Value {
        self.send(user, "POST", path, body, 200).await
    }

    async fn invite(&self, space: &str, recipient: &str, role: &str) -> String {
        let input = json!({"requestId": request_id(), "recipientId": recipient, "role": role});
        self.post("alice", &format!("{space}/invites"), input).await;
        let entry = &self.get(recipient, "/invites").await[0];
        assert_eq!(
            entry,
            &json!({"id": entry["id"], "spaceId": &space[1..], "title":"行李", "role": role, "ownerName":"Alice"})
        );
        entry["id"].as_str().unwrap().to_owned()
    }
}

fn identity(user: &str) -> VerifiedIdentity {
    VerifiedIdentity {
        instance_id: "here".into(),
        user_id: user.into(),
    }
}

fn session(user: &str) -> AuthSession {
    AuthSession {
        instance_id: "here".into(),
        user_id: user.into(),
        session_id: format!("session-{user}"),
        expires_at: "2099-01-01T00:00:00.000Z".into(),
        role: "user".into(),
    }
}

fn request_id() -> String {
    Uuid::new_v4().to_string()
}

fn list() -> Value {
    json!({"requestId": REQUEST, "title":"行李", "kind":"list",
        "state":{"items":[{"checked":false, "text":"雨伞", "id":"a"}]}})
}

#[tokio::test]
async fn live_http_uses_injected_identity_and_rechecks_session_in_sqlite() {
    let fixture = Fixture::new();
    let app = fixture
        .app
        .clone()
        .layer(Extension(identity("alice")))
        .layer(Extension(session("alice")));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let post = move || {
        tokio::task::spawn_blocking(move || {
            let mut socket = TcpStream::connect(address).unwrap();
            let body = list().to_string();
            write!(socket,
                "POST {BASE}?userId=bob HTTP/1.1\r\nHost: localhost\r\nX-User-Id: bob\r\n\
                 Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len(),
            ).unwrap();
            let mut response = String::new();
            socket.read_to_string(&mut response).unwrap();
            response
        })
    };
    let response = post().await.unwrap();
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    let (_, body) = response.split_once("\r\n\r\n").unwrap();
    let detail: Value = serde_json::from_str(body).unwrap();
    assert_eq!(
        detail["members"],
        json!([{"id":"alice", "name":"Alice", "role":"owner"}])
    );
    assert_eq!(detail["id"], detail["itemGrant"]);
    fixture.sql("DELETE FROM auth_session WHERE userId='alice'");
    assert!(post().await.unwrap().starts_with("HTTP/1.1 401"));
    fixture.send("alice", "GET", "", Value::Null, 401).await;
    server.abort();
}

#[tokio::test]
async fn forged_missing_and_mismatched_credentials_fail_before_access() {
    let fixture = Fixture::new();
    let request = || {
        Request::get(BASE)
            .header("authorization", "Bearer forged")
            .header("x-user-id", "alice")
    };
    let mut mismatched = session("alice");
    mismatched.session_id = "session-bob".into();
    let mut foreign = session("alice");
    foreign.instance_id = "other".into();
    for builder in [
        request(),
        request().extension(identity("alice")),
        request().extension(identity("alice")).extension(mismatched),
        request().extension(identity("alice")).extension(foreign),
        request()
            .extension(identity("alice"))
            .extension(session("bob")),
        request()
            .extension(identity("alice"))
            .extension(session("alice"))
            .header("x-expected-user", "bob"),
        request()
            .extension(identity("alice"))
            .extension(session("alice"))
            .header("x-expected-user", "alice")
            .header("x-expected-user", "bob"),
    ] {
        let response = fixture
            .app
            .clone()
            .oneshot(builder.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), 401);
    }
    fixture.sql("UPDATE auth_session SET expiresAt='2000-01-01T00:00:00.000Z'");
    fixture.send("alice", "POST", "", list(), 401).await;
    assert_eq!(
        fixture.scalar::<i64>("SELECT count(*) FROM light_spaces"),
        0
    );
}

#[tokio::test]
async fn membership_grants_receipts_and_sync_follow_the_current_account() {
    let db = Fixture::new();
    assert_eq!(
        db.get("alice", "/contacts").await,
        json!([{"id":"bob", "name":"Bob"},{"id":"cara", "name":"Cara"}])
    );
    let created = db.post("alice", "", list()).await;
    let id = created["id"].as_str().unwrap();
    let path = format!("/{id}");
    let items = format!("{path}/items");
    let invites = format!("{path}/invites");
    let grant = db.invite(&path, "bob", "editor").await;
    assert_eq!(
        db.get("alice", &invites).await,
        json!([{"id":grant,"recipientId":"bob","name":"Bob","role":"editor"}])
    );
    assert_eq!(db.get("bob", "").await, json!([]));
    db.send("bob", "GET", &path, Value::Null, 404).await;
    let accept = format!("/invites/{grant}/accept");
    db.send("cara", "POST", &accept, json!({}), 404).await;
    db.send("bob", "POST", &accept, json!({"role":"owner"}), 400)
        .await;
    assert_eq!(db.post("bob", &accept, json!({})).await, json!({"ok":true}));
    db.send("bob", "GET", &invites, Value::Null, 403).await;
    let viewer = db.invite(&path, "cara", "viewer").await;
    db.post("cara", &format!("/invites/{viewer}/accept"), json!({}))
        .await;
    let mut edit = json!({"requestId": request_id(), "version": 1, "itemGrant": viewer,
        "change":{"checked":true, "itemId":"a", "op":"check"}});
    db.send("cara", "POST", &items, edit.clone(), 403).await;
    db.send("bob", "POST", &items, edit.clone(), 409).await;
    edit["itemGrant"] = json!(grant);
    let first = db.post("bob", &items, edit.clone()).await;
    assert_eq!(first["version"], 2);
    assert_eq!(first["state"]["items"][0]["checked"], true);
    assert_eq!(first["itemGrant"], grant);
    let cursor = db.get("bob", "/api/sync").await["cursor"].as_i64().unwrap();
    assert_eq!(db.post("bob", &items, edit.clone()).await, first);
    assert_eq!(db.get("bob", "/api/sync").await["cursor"], cursor);
    let mut altered = edit.clone();
    altered["change"] = json!({"op":"remove","itemId":"a"});
    db.send("bob", "POST", &items, altered, 409).await;
    db.send(
        "alice",
        "DELETE",
        &format!("{path}/members/bob"),
        Value::Null,
        204,
    )
    .await;
    db.send("bob", "POST", &items, edit.clone(), 404).await;
    let page = db.get("bob", &format!("/api/sync?after={cursor}")).await;
    assert_eq!(
        page["changes"],
        json!([{"seq":cursor+1,"kind":"lightSpace","key":id}])
    );
    assert_eq!(
        db.scalar::<i64>("SELECT seq FROM auth_outbox WHERE user_id='bob'"),
        cursor + 1
    );
    let new_grant = db.invite(&path, "bob", "editor").await;
    db.post("bob", &format!("/invites/{new_grant}/accept"), json!({}))
        .await;
    edit["version"] = json!(3);
    db.send("bob", "POST", &items, edit.clone(), 409).await;
    edit["itemGrant"] = json!(new_grant);
    assert_eq!(db.post("bob", &items, edit).await["version"], 4);
    db.send(
        "cara",
        "DELETE",
        &format!("{path}/members/cara"),
        Value::Null,
        204,
    )
    .await;
    db.send("bob", "DELETE", &path, Value::Null, 403).await;
    db.send("alice", "DELETE", &path, Value::Null, 204).await;
    db.send("alice", "POST", "", list(), 409).await;
}

#[tokio::test]
async fn item_writes_respect_quota_and_version_before_modifying_fields() {
    let db = Fixture::new();
    let created = db.post("alice", "", list()).await;
    let path = format!("/{}/items", created["id"].as_str().unwrap());
    let command = |version: i64, change: Value| {
        json!({
            "requestId": request_id(), "version": version, "itemGrant": created["itemGrant"], "change": change,
        })
    };
    let add = command(
        1,
        json!({"op":"add", "item":{"checked":true,"text":"雨伞","id":"b"}}),
    );
    let mut invalid = add.clone();
    invalid["change"]["item"]["private"] = json!(true);
    db.send("alice", "POST", &path, invalid, 400).await;
    db.sql("UPDATE light_app_share_usage SET bytes=2097152 WHERE ownerId='alice'");
    db.send("alice", "POST", &path, add.clone(), 413).await;
    assert_eq!(
        db.scalar::<i64>("SELECT count(*) FROM light_space_edits"),
        0
    );
    assert_eq!(db.get("alice", "/api/sync").await["cursor"], 1);
    db.sql("UPDATE light_app_share_usage SET bytes=0 WHERE ownerId='alice'");
    let added = db.post("alice", &path, add.clone()).await;
    assert_eq!(added["state"]["items"].as_array().unwrap().len(), 2);
    let stale = command(1, json!({"op":"remove", "itemId":"a"}));
    db.send("alice", "POST", &path, stale, 409).await;
    let rename = command(2, json!({"op":"rename", "itemId":"b", "text":"伞"}));
    db.post("alice", &path, rename).await;
    let remove = command(3, json!({"op":"remove", "itemId":"a"}));
    let current = db.post("alice", &path, remove).await;
    assert_eq!(
        current["state"],
        json!({"items":[{"id":"b","text":"伞","checked":true}]})
    );
    assert_eq!(current["version"], 4);
    assert_eq!(db.post("alice", &path, add).await, current);
}

#[tokio::test]
async fn declining_or_revoking_an_invite_prevents_acceptance() {
    let db = Fixture::new();
    let created = db.post("alice", "", list()).await;
    let path = format!("/{}", created["id"].as_str().unwrap());
    let first = db.invite(&path, "bob", "editor").await;
    db.post("bob", &format!("/invites/{first}/decline"), json!({}))
        .await;
    db.send(
        "bob",
        "POST",
        &format!("/invites/{first}/accept"),
        json!({}),
        409,
    )
    .await;
    let second = db.invite(&path, "bob", "viewer").await;
    db.send(
        "alice",
        "DELETE",
        &format!("{path}/invites/{second}"),
        Value::Null,
        204,
    )
    .await;
    db.send(
        "bob",
        "POST",
        &format!("/invites/{second}/accept"),
        json!({}),
        409,
    )
    .await;
    assert_eq!(db.get("bob", "/invites").await, json!([]));
}

#[tokio::test]
async fn fingerprints_match_hono_across_retries_and_legacy_puts() {
    let db = Fixture::new();
    let created = db.post("alice", "", list()).await;
    let path = format!("/{}", created["id"].as_str().unwrap());
    // Values generated with Node's JSON.stringify and createHash on the same inputs.
    assert_eq!(
        db.scalar::<String>("SELECT fingerprint FROM light_spaces"),
        "2b1674912767cec4596bb4a65a1de498a06c6a447dbd39b3cd09c9a5bc4a2f80"
    );
    let mut retry = list();
    retry["requestId"] = json!(REQUEST.to_lowercase());
    assert_eq!(db.post("alice", "", retry).await, created);
    let put = json!({"requestId":request_id(), "version":1.0, "state":list()["state"]});
    let updated = db.send("alice", "PUT", &path, put.clone(), 200).await;
    assert_eq!(db.send("alice", "PUT", &path, put, 200).await, updated);
    assert_eq!(
        db.scalar::<String>("SELECT fingerprint FROM light_space_edits"),
        "e39fb300d07ba4b283912bfd56ba93d271335bfa0427ddea113728562fb7e9cf"
    );
    let widget = json!({"requestId":request_id(),"kind":"widget","title":"预算","html":"<output>42</output>",
        "state":{"zz":1.0,"aa":{"10":"ten","2":"two","x":1.43e-5},"z":[1e-7,1e20,1e21,-0.0]}});
    let saved = db.post("alice", "", widget).await;
    assert!(saved.get("itemGrant").is_none());
    assert_eq!(
        db.scalar::<String>("SELECT fingerprint FROM light_spaces WHERE kind='widget'"),
        "1371b9c2848ae694f0de69ab7552a1e28977fbe5f7eb9c248e57a04e87ad54a9"
    );
    assert_eq!(
        db.scalar::<String>("SELECT state FROM light_spaces WHERE kind='widget'"),
        r#"{"zz":1,"aa":{"2":"two","10":"ten","x":0.0000143},"z":[1e-7,100000000000000000000,1e+21,0]}"#
    );
}

#[tokio::test]
async fn rejects_unknown_fields_positional_arrays_bad_items_and_unsafe_widget_data() {
    let db = Fixture::new();
    for (key, value) in [
        ("requestId", json!("not-a-uuid")),
        ("title", json!("🧳".repeat(41))),
        ("title", json!("\u{feff}")),
        ("title", json!("a\0b")),
        ("html", Value::Null),
        ("ownerId", json!("bob")),
        ("bytes", json!(1)),
        ("hash", json!("forged")),
        ("state", json!({"items":[["a","text",true]]})),
        ("state", json!({"items":[],"draft":"private"})),
        (
            "state",
            json!({"items":[{"id":"a","text":"item","checked":true,"draft":"private"}]}),
        ),
        (
            "state",
            json!({"items":[list()["state"]["items"][0],list()["state"]["items"][0]]}),
        ),
    ] {
        let mut body = list();
        body[key] = value;
        db.send("alice", "POST", "", body, 400).await;
    }
    let mut body = json!({"requestId":REQUEST,"kind":"widget","title":"预算","html":"<div>Budget</div>","state":{}});
    let mut deep = Value::Null;
    for _ in 0..32 {
        deep = json!([deep]);
    }
    let invalid = [
        json!([]),
        Value::Null,
        json!({"x":deep}),
        json!({"a":[{"__proto__":"x"}]}),
        json!({"prototype":1}),
        json!({"x":{"constructor":null}}),
    ];
    for state in &invalid {
        body["state"] = state.clone();
        db.send("alice", "POST", "", body.clone(), 400).await;
    }
    body["state"] = json!({"n":"行".repeat(22000)});
    db.send("alice", "POST", "", body.clone(), 413).await;
    body["state"] = json!({});
    for size in [128 * 1024 + 1, 896 * 1024 + 1] {
        body["html"] = json!("a".repeat(size));
        db.send("alice", "POST", "", body.clone(), 413).await;
    }
    body["html"] = json!("a".repeat(128 * 1024));
    body["state"] = json!({"n":"x".repeat(64 * 1024 - 8)});
    let created = db.post("alice", "", body).await;
    let path = format!("/{}", created["id"].as_str().unwrap());
    for state in invalid {
        db.send(
            "alice",
            "PUT",
            &path,
            json!({"requestId":request_id(),"state":state,"version":1}),
            400,
        )
        .await;
    }
    assert_eq!(db.get("alice", &path).await, created);
}
