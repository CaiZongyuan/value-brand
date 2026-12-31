use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
};

use rusqlite::{Connection, types::FromSql};
use serde_json::{Value, json};
use tempfile::TempDir;

const BIN: &str = env!("CARGO_BIN_EXE_value-brand-control");

struct Writer {
    child: Child,
    lines: std::io::Lines<BufReader<ChildStdout>>,
    id: i64,
}

impl Writer {
    fn start(path: &Path) -> Self {
        let mut child = Command::new(BIN)
            .arg("--space-writer")
            .arg(path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        assert_eq!(lines.next().unwrap().unwrap(), r#"{"ready":1}"#);
        Self {
            child,
            lines,
            id: 100,
        }
    }

    fn send(&mut self, mut request: Value) {
        self.id += 1;
        request["id"] = json!(self.id);
        writeln!(self.child.stdin.as_mut().unwrap(), "{request}").unwrap();
    }

    fn read(&mut self) -> Value {
        let reply: Value = serde_json::from_str(&self.lines.next().unwrap().unwrap()).unwrap();
        assert_eq!(reply["id"], self.id);
        reply
    }

    fn expect(&mut self, actor: &str, command: Value, status: u16) -> Value {
        self.send(request(actor, command));
        let reply = self.read();
        assert_eq!(reply["status"], status, "{reply}");
        if status == 200 {
            assert_eq!(
                reply,
                json!({"id": self.id, "status": 200, "spaceId": "space"})
            );
        } else {
            assert!(reply["error"].is_string());
            assert!(reply.get("spaceId").is_none());
        }
        reply
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        // wait() closes the child's stdin, signaling EOF to the writer.
        let status = self.child.wait().unwrap();
        if !std::thread::panicking() {
            assert!(status.success());
            assert!(self.lines.next().is_none());
        }
    }
}

fn fixture() -> (TempDir, Connection, Writer) {
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let path = dir.path().join("app.sqlite");
    let db = Connection::open(&path).unwrap();
    // Minimal Hono schema with the same account counters and persistent outbox trigger.
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE instance(id TEXT PRIMARY KEY);
         INSERT INTO instance VALUES ('here');
         CREATE TABLE auth_user(id TEXT PRIMARY KEY);
         INSERT INTO auth_user VALUES ('alice'),('bob'),('cara');
         CREATE TABLE auth_session(id TEXT PRIMARY KEY, userId TEXT, expiresAt TEXT);
         INSERT INTO auth_session SELECT 'session-'||id,id,'2099-01-01T00:00:00.000Z' FROM auth_user;
         CREATE TABLE light_app_share_usage(ownerId TEXT PRIMARY KEY, bytes INTEGER, active INTEGER);
         CREATE TABLE light_spaces(
             ownerId TEXT REFERENCES auth_user(id), requestId TEXT, bytes INTEGER, id TEXT UNIQUE,
             kind TEXT, title TEXT, html TEXT, state TEXT, version INTEGER, updatedAt INTEGER,
             fingerprint TEXT, PRIMARY KEY(ownerId,requestId));
         CREATE TRIGGER light_space_insert AFTER INSERT ON light_spaces BEGIN
             INSERT INTO light_app_share_usage VALUES (NEW.ownerId,NEW.bytes,0), ('',NEW.bytes,0)
             ON CONFLICT(ownerId) DO UPDATE SET bytes=bytes+NEW.bytes;
         END;
         CREATE TRIGGER light_space_update AFTER UPDATE OF bytes ON light_spaces BEGIN
             UPDATE light_app_share_usage SET bytes=bytes+NEW.bytes-OLD.bytes WHERE ownerId IN ('',NEW.ownerId);
         END;
         CREATE TABLE light_space_members(
             spaceId TEXT REFERENCES light_spaces(id), requestId TEXT, inviteId TEXT UNIQUE,
             userId TEXT REFERENCES auth_user(id), role TEXT, status TEXT, PRIMARY KEY(spaceId,requestId));
         CREATE UNIQUE INDEX light_space_seat ON light_space_members(spaceId,userId) WHERE status IN ('active','pending');
         CREATE TABLE light_space_edits(
             spaceId TEXT REFERENCES light_spaces(id), userId TEXT, requestId TEXT, version INTEGER,
             fingerprint TEXT, PRIMARY KEY(spaceId,userId,requestId));
         CREATE TABLE auth_changes(user_id TEXT, seq INTEGER, kind TEXT, key TEXT, PRIMARY KEY(user_id,seq));
         CREATE TABLE auth_outbox(user_id TEXT, session_id TEXT DEFAULT '', seq INTEGER, PRIMARY KEY(user_id,session_id));
         CREATE TRIGGER auth_change_pending AFTER INSERT ON auth_changes BEGIN
             INSERT INTO auth_outbox(user_id,seq) VALUES (NEW.user_id,NEW.seq)
             ON CONFLICT(user_id,session_id) DO UPDATE SET seq=excluded.seq;
         END;",
    ).unwrap();
    let writer = Writer::start(&path);
    (dir, db, writer)
}

fn scalar<T: FromSql>(db: &Connection, sql: &str) -> T {
    db.query_row(sql, [], |row| row.get(0)).unwrap()
}

fn notifications(db: &Connection, expected: Value) {
    let changes: Value = scalar(db,
        "SELECT json_group_object(user_id,latest) FROM (
           SELECT user_id,max(seq) AS latest FROM auth_changes WHERE kind='lightSpace' AND key='space' GROUP BY user_id)");
    assert_eq!(changes, expected);
    let outbox: Value = scalar(
        db,
        "SELECT json_group_object(user_id,seq) FROM auth_outbox WHERE session_id=''",
    );
    assert_eq!(outbox, expected);
}

fn request(actor: &str, command: Value) -> Value {
    json!({"instanceId": "here", "userId": actor, "sessionId": format!("session-{actor}"), "command": command})
}

fn create() -> Value {
    json!({"op": "create", "spaceId": "space", "requestId": "create", "kind": "list", "title": "出行",
        "html": null, "content": r#"{"items":[]}"#, "hash": "initial", "bytes": 300, "now": 1234})
}

fn edit(version: i64) -> Value {
    json!({"op": "edit", "spaceId": "space", "requestId": format!("edit-{version}"), "kind": "list",
        "version": version, "content": r#"{"items":[{"id":"a","text":"护照","checked":true}]}"#,
        "hash": format!("hash-{version}")})
}

fn invite(id: &str, recipient: &str, role: &str) -> Value {
    json!({"op": "invite", "spaceId": "space", "requestId": format!("invite-{id}"),
        "inviteId": id, "recipientId": recipient, "role": role, "bytes": 150})
}

fn accept(id: &str) -> Value {
    json!({"op": "accept", "inviteId": id})
}

fn family(writer: &mut Writer) {
    writer.expect("alice", create(), 200);
    writer.expect("alice", invite("one", "bob", "editor"), 200);
    writer.expect("bob", accept("one"), 200);
}

#[test]
fn requires_an_existing_absolute_path() {
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let path = dir.path().join("app.sqlite");
    for file in [&path, Path::new("app.sqlite")] {
        let output = Command::new(BIN)
            .current_dir(dir.path())
            .arg("--space-writer")
            .arg(file)
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(!path.exists());
    }
}

#[test]
fn rejects_bad_commands_and_rechecks_the_session_after_acquiring_the_lock() {
    let (_dir, db, mut writer) = fixture();
    writer.expect("alice", json!({"op": "unknown"}), 400);
    for (field, value) in [
        ("instanceId", "elsewhere"),
        ("userId", "bob"),
        ("sessionId", "absent"),
    ] {
        let mut input = request("alice", create());
        input[field] = json!(value);
        writer.send(input);
        assert_eq!(
            writer.read(),
            json!({"id": writer.id, "status": 401, "error": "请重新登录"})
        );
    }
    writer.expect("alice", create(), 200);
    db.execute_batch("BEGIN IMMEDIATE; DELETE FROM auth_session WHERE userId='alice'")
        .unwrap();
    writer.send(request("alice", create()));
    db.execute_batch("COMMIT").unwrap();
    assert_eq!(writer.read()["status"], 401);
    db.execute(
        "UPDATE auth_session SET expiresAt='2000-01-01T00:00:00.000Z' WHERE userId='bob'",
        [],
    )
    .unwrap();
    writer.expect("bob", create(), 401);
    db.execute("UPDATE instance SET id='other'", []).unwrap();
    writer.expect("cara", create(), 401);
    notifications(&db, json!({"alice": 1}));
}

#[test]
fn replay_checks_identity_kind_grant_and_fingerprint_before_accepting_an_old_version() {
    let (dir, db, mut writer) = fixture();
    writer.expect("alice", create(), 200);
    let mut retry = create();
    retry["spaceId"] = json!("new-uuid");
    writer.expect("alice", retry.clone(), 200);
    retry["hash"] = json!("changed");
    writer.expect("alice", retry, 409);
    let mut first = edit(1);
    first["itemGrant"] = Value::Null;
    writer.expect("alice", first.clone(), 400);
    first["itemGrant"] = json!("space");
    let mut replay = first.clone();
    replay["content"] = Value::Null;
    writer.expect("alice", replay.clone(), 409);
    writer.expect("alice", first.clone(), 200);
    writer.expect("alice", first.clone(), 200);
    writer.expect("alice", edit(2), 200);
    drop(writer);
    let mut restarted = Writer::start(&dir.path().join("app.sqlite"));
    restarted.expect("alice", replay.clone(), 200);
    for (field, value) in [
        ("kind", "widget"),
        ("itemGrant", "old"),
        ("hash", "changed"),
    ] {
        let mut changed = replay.clone();
        changed[field] = json!(value);
        restarted.expect("alice", changed, 409);
    }
    let content = first["content"].as_str().unwrap();
    assert_eq!(
        scalar::<String>(&db, "SELECT state FROM light_spaces"),
        content
    );
    let expected_bytes = 300 + content.len() - r#"{"items":[]}"#.len();
    assert_eq!(
        scalar::<i64>(&db, "SELECT bytes FROM light_spaces"),
        expected_bytes as i64
    );
    notifications(&db, json!({"alice": 3}));
    for version in 3..=65 {
        restarted.expect("alice", edit(version), 200);
    }
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM light_space_edits"),
        64
    );
    restarted.expect("alice", first, 409);
    notifications(&db, json!({"alice": 66}));
}

#[test]
fn invitation_decisions_and_member_permissions_are_scoped_to_the_actor() {
    let (_dir, db, mut writer) = fixture();
    writer.expect("alice", create(), 200);
    let first = invite("one", "bob", "viewer");
    writer.expect("alice", first.clone(), 200);
    writer.expect("alice", first.clone(), 200);
    writer.expect("alice", invite("one", "bob", "editor"), 409);
    writer.expect("alice", invite("two", "bob", "editor"), 409);
    writer.expect("cara", accept("one"), 404);
    writer.expect("bob", edit(1), 404);
    let decline = json!({"op": "decline", "inviteId": "one"});
    writer.expect("bob", decline.clone(), 200);
    writer.expect("bob", decline, 200);
    writer.expect("bob", accept("one"), 409);
    writer.expect("alice", first, 409);
    notifications(&db, json!({"alice": 3, "bob": 2}));

    writer.expect("alice", invite("two", "bob", "viewer"), 200);
    let revoke = json!({"op": "revoke", "spaceId": "space", "inviteId": "two"});
    writer.expect("alice", revoke.clone(), 200);
    writer.expect("alice", revoke, 404);
    writer.expect("bob", accept("two"), 409);
    writer.expect("alice", invite("three", "bob", "viewer"), 200);
    writer.expect("bob", accept("three"), 200);
    writer.expect("bob", accept("three"), 200);
    writer.expect("alice", invite("three", "bob", "viewer"), 200);
    writer.expect("bob", edit(1), 403);
    writer.expect("bob", invite("four", "cara", "editor"), 403);
    writer.expect("bob", json!({"op":"delete", "spaceId":"space"}), 403);
    let remove_owner = json!({"op": "remove", "spaceId":"space", "userId":"alice"});
    writer.expect("bob", remove_owner.clone(), 403);
    writer.expect("alice", remove_owner, 403);
    writer.expect(
        "bob",
        json!({"op": "remove", "spaceId":"space", "userId":"bob"}),
        200,
    );
    writer.expect("bob", edit(2), 404);
    notifications(&db, json!({"alice": 8, "bob": 7}));
    assert_eq!(scalar::<i64>(&db, "SELECT bytes FROM light_spaces"), 750);
}

#[test]
fn removal_invalidates_receipts_versions_and_grants_and_delete_preserves_only_the_key() {
    let (_dir, db, mut writer) = fixture();
    family(&mut writer);
    let mut old = edit(1);
    old["itemGrant"] = json!("one");
    writer.expect("bob", old.clone(), 200);
    let remove = json!({"op": "remove", "spaceId": "space", "userId": "bob"});
    writer.expect("alice", remove.clone(), 200);
    writer.expect("alice", remove, 404);
    writer.expect("bob", old.clone(), 404);
    writer.expect("bob", accept("one"), 409);
    writer.expect("alice", invite("one", "bob", "editor"), 409);
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM light_space_edits"),
        0
    );
    assert_eq!(scalar::<i64>(&db, "SELECT version FROM light_spaces"), 3);
    notifications(&db, json!({"alice":5, "bob":4}));

    writer.expect("alice", invite("two", "bob", "editor"), 200);
    writer.expect("bob", accept("two"), 200);
    writer.expect("bob", old, 409);
    writer.expect("bob", edit(2), 409);
    let mut next = edit(3);
    next["itemGrant"] = json!("one");
    writer.expect("bob", next.clone(), 409);
    next["itemGrant"] = json!("two");
    writer.expect("bob", next.clone(), 200);
    writer.expect("alice", invite("three", "cara", "viewer"), 200);
    notifications(&db, json!({"alice":9, "bob":7, "cara":1}));
    writer.expect("alice", json!({"op":"delete", "spaceId":"space"}), 200);
    writer.expect("alice", create(), 409);
    writer.expect("bob", next, 404);
    writer.expect("cara", accept("three"), 404);
    notifications(&db, json!({"alice":10, "bob":8, "cara":2}));
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM light_space_edits"),
        0
    );
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM light_space_members"),
        0
    );
    assert!(scalar::<bool>(&db,
        "SELECT id IS NULL AND kind IS NULL AND title IS NULL AND html IS NULL AND state IS NULL
         AND version IS NULL AND updatedAt IS NULL AND fingerprint IS NULL AND bytes=11 FROM light_spaces"));
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT bytes FROM light_app_share_usage WHERE ownerId=''"
        ),
        11
    );
}

#[test]
fn shared_quota_is_charged_to_the_owner_and_allows_replay_and_shrinking() {
    let (_dir, db, mut writer) = fixture();
    let mut widget = create();
    widget["kind"] = json!("widget");
    widget["html"] = json!("<output>合计</output>");
    writer.expect("alice", widget.clone(), 200);
    writer.expect("alice", invite("one", "bob", "editor"), 200);
    writer.expect("bob", accept("one"), 200);
    db.execute(
        "UPDATE light_app_share_usage SET bytes=2097152,active=1 WHERE ownerId='alice'",
        [],
    )
    .unwrap();
    writer.expect("alice", widget, 200);
    writer.expect("alice", invite("two", "cara", "viewer"), 413);
    let mut update = edit(1);
    update["kind"] = json!("widget");
    assert_eq!(
        writer.expect("bob", update.clone(), 413)["error"],
        "所有者的轻应用空间已满，请先清理空间或分享"
    );
    update["content"] = json!("{}");
    update["itemGrant"] = json!("one");
    writer.expect("bob", update.clone(), 409);
    update.as_object_mut().unwrap().remove("itemGrant");
    writer.expect("bob", update, 200);
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT bytes FROM light_app_share_usage WHERE ownerId='alice' AND active=1"
        ),
        2097142
    );
    db.execute(
        "UPDATE light_app_share_usage SET bytes=134217728 WHERE ownerId=''",
        [],
    )
    .unwrap();
    assert_eq!(
        writer.expect("cara", create(), 413)["error"],
        "实例轻应用空间不足，请联系管理员"
    );
    notifications(&db, json!({"alice":4, "bob":3}));
}

#[test]
fn a_failed_outbox_update_rolls_back_state_receipt_quota_and_changes() {
    let (_dir, db, mut writer) = fixture();
    family(&mut writer);
    db.execute_batch(
        "CREATE TRIGGER fail_outbox AFTER UPDATE ON auth_outbox WHEN NEW.user_id='bob' BEGIN
             SELECT raise(ABORT,'injected outbox failure');
         END;",
    )
    .unwrap();
    let failure = writer.expect("bob", edit(1), 500);
    assert_eq!(failure["error"], "服务暂时无法完成请求，请稍后重试");
    assert_eq!(scalar::<i64>(&db, "SELECT version FROM light_spaces"), 1);
    assert_eq!(
        scalar::<String>(&db, "SELECT state FROM light_spaces"),
        r#"{"items":[]}"#
    );
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM light_space_edits"),
        0
    );
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT bytes FROM light_app_share_usage WHERE ownerId=''"
        ),
        450
    );
    notifications(&db, json!({"alice":3, "bob":2}));
    db.execute_batch("DROP TRIGGER fail_outbox").unwrap();
    writer.expect("bob", edit(1), 200);
    notifications(&db, json!({"alice":4, "bob":3}));
}

#[test]
fn two_processes_racing_on_one_version_commit_one_edit_and_one_set_of_notifications() {
    let (dir, db, mut first) = fixture();
    family(&mut first);
    let mut second = Writer::start(&dir.path().join("app.sqlite"));
    db.execute(
        "INSERT INTO auth_changes VALUES ('alice',40,'other','key')",
        [],
    )
    .unwrap();
    let mut alternate = edit(1);
    alternate["hash"] = json!("alternate");
    alternate["content"] = json!(r#"{"items":[]}"#);
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    first.send(request("alice", edit(1)));
    second.send(request("bob", alternate.clone()));
    db.execute_batch("COMMIT").unwrap();
    let a = first.read();
    let b = second.read();
    let mut statuses = [a["status"].as_i64().unwrap(), b["status"].as_i64().unwrap()];
    statuses.sort();
    assert_eq!(statuses, [200, 409]);
    let winner = if a["status"] == 200 {
        edit(1)
    } else {
        alternate
    };
    assert_eq!(
        scalar::<String>(&db, "SELECT state FROM light_spaces"),
        winner["content"]
    );
    assert_eq!(scalar::<i64>(&db, "SELECT version FROM light_spaces"), 2);
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM light_space_edits"),
        1
    );
    notifications(&db, json!({"alice":41, "bob":3}));
}
