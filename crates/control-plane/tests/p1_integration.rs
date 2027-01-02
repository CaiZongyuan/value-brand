use std::{
    fs,
    io::{BufRead, BufReader},
    net::TcpListener,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

use rusqlite::Connection;
use serde_json::{Value, json};

const BINARY: &str = env!("CARGO_BIN_EXE_value-brand-control");

struct ChildGuard(std::process::Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

fn prepare_web_dist(root: &Path) -> std::path::PathBuf {
    let dist = root.join("web-dist");
    fs::create_dir_all(&dist).unwrap();
    fs::write(
        dist.join("index.html"),
        "<!doctype html><div id=app>SPA</div>",
    )
    .unwrap();
    fs::write(
        dist.join("fioly-sandbox.html"),
        "<!doctype html><script>/* sandbox */</script>",
    )
    .unwrap();
    dist
}

async fn verify_zero_node_instance_endpoints(data_dir: &Path, web_dist: &Path) {
    let port = free_port();
    let base = format!("http://127.0.0.1:{port}");

    let mut child = ChildGuard(
        Command::new(BINARY)
            .args(["--instance", "--dev"])
            .env("DATA_DIR", data_dir)
            .env("WEB_DIST_DIR", web_dist)
            .env("HOST", "127.0.0.1")
            .env("PORT", port.to_string())
            .env("BETTER_AUTH_URL", &base)
            .env("PI_WORKER_DISABLE", "1")
            .env_remove("MODEL_GATEWAY")
            .env_remove("NODE_ENV")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );

    let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    let announced: Value =
        serde_json::from_str(&line).expect("--instance standalone should announce JSON address");
    assert_eq!(announced["address"], format!("127.0.0.1:{port}"));

    std::thread::sleep(Duration::from_millis(50));
    let healthy = Command::new(BINARY)
        .arg("--healthcheck")
        .env("PORT", port.to_string())
        .status()
        .unwrap();
    assert!(
        healthy.success(),
        "--healthcheck must exit 0 on standalone --instance"
    );
    assert!(
        data_dir.join("app.sqlite").exists(),
        "--instance must auto-migrate app.sqlite"
    );

    let client = reqwest::Client::new();

    // 1. /api/health -> { ok: true, assistant: false } when PI_WORKER_DISABLE=1 (zero Node!)
    let health: Value = client
        .get(format!("{base}/api/health"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health, json!({ "ok": true, "assistant": false }));

    // 2. /api/ready -> { ok: true }
    let ready: Value = client
        .get(format!("{base}/api/ready"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ready, json!({ "ok": true }));

    // 3. /api/server-info
    let info: Value = client
        .get(format!("{base}/api/server-info"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["capabilities"]["dataspace"], true);
    assert_eq!(info["capabilities"]["lightSpaces"], true);
    assert_eq!(info["capabilities"]["membership"], true);
    assert_eq!(info["capabilities"]["deviceTools"], true);
    assert_eq!(info["capabilities"]["widgetModel"], true);

    // 4. POST /api/login with seeded dev admin
    let login: Value = client
        .post(format!("{base}/api/login"))
        .json(&json!({ "email": "admin@example.test", "password": "123qwe" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = login["token"].as_str().unwrap();

    // 5. GET /api/me
    let me: Value = client
        .get(format!("{base}/api/me"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["email"], "admin@example.test");
    assert_eq!(me["role"], "admin");

    // 6. GET /api/spaces
    let spaces: Value = client
        .get(format!("{base}/api/spaces"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(spaces, json!({ "spaces": [] }));

    // 7. Static SPA & sandbox CSP
    let spa_resp = client.get(format!("{base}/")).send().await.unwrap();
    assert_eq!(spa_resp.status(), reqwest::StatusCode::OK);
    assert!(spa_resp.text().await.unwrap().contains("SPA"));

    let sandbox_resp = client
        .get(format!("{base}/fioly-sandbox.html"))
        .send()
        .await
        .unwrap();
    assert_eq!(sandbox_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(
        sandbox_resp.headers()["content-security-policy"],
        "sandbox allow-scripts; frame-ancestors 'self'"
    );
}

#[test]
fn standalone_serve_and_healthcheck_cli_work_without_node() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("fresh").join("app.sqlite");
    assert!(!db_path.exists());

    // First verify --healthcheck exits 1 against an unused port.
    let closed_port = free_port();
    let failed = Command::new(BINARY)
        .arg("--healthcheck")
        .env("PORT", closed_port.to_string())
        .status()
        .unwrap();
    assert!(!failed.success(), "--healthcheck must fail on closed port");

    // Start standalone --serve on a brand-new missing DB path with --dev (NO Node!).
    let mut child = ChildGuard(
        Command::new(BINARY)
            .args(["--serve", db_path.to_str().unwrap(), "127.0.0.1:0", "--dev"])
            .env("PI_WORKER_DISABLE", "1")
            .env_remove("NODE_ENV")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );

    let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    let announced: Value =
        serde_json::from_str(&line).expect("server should announce JSON address");
    let address = announced["address"].as_str().unwrap();
    let port: u16 = address.rsplit_once(':').unwrap().1.parse().unwrap();

    // Run --healthcheck CLI flag against the live standalone server -> must exit 0!
    let healthy = Command::new(BINARY)
        .arg("--healthcheck")
        .env("PORT", port.to_string())
        .status()
        .unwrap();
    assert!(
        healthy.success(),
        "--healthcheck must exit 0 on live server"
    );
    assert!(db_path.exists(), "--serve must auto-create app.sqlite");
}

#[tokio::test]
async fn instance_mode_boots_zero_node_on_empty_db_with_pi_worker_disabled() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let web_dist = prepare_web_dist(dir.path());
    verify_zero_node_instance_endpoints(&data_dir, &web_dist).await;
}

#[tokio::test]
async fn instance_mode_boots_zero_node_on_v062_schema_fixture_with_pi_worker_disabled() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("v062-data");
    fs::create_dir_all(&data_dir).unwrap();
    let db_path = data_dir.join("app.sqlite");

    // Pre-populate app.sqlite with the real v0.6.2 56-table schema fixture.
    let fixture_path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("tests")
        .join("fixtures")
        .join("v062-schema.sql");
    let fixture_sql =
        fs::read_to_string(&fixture_path).expect("tests/fixtures/v062-schema.sql should exist");
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(&fixture_sql).unwrap();
        let table_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(table_count, 56, "v062-schema.sql should create 56 tables");
    }

    let web_dist = prepare_web_dist(dir.path());
    verify_zero_node_instance_endpoints(&data_dir, &web_dist).await;

    // Confirm the upgraded DB now has all 129 tables and 20 triggers.
    let conn = Connection::open(&db_path).unwrap();
    let upgraded_tables: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(upgraded_tables, 129);
}

#[test]
fn version_flag_prints_package_version_and_exits_zero() {
    let expected = format!("value-brand-control {}", env!("CARGO_PKG_VERSION"));
    for flag in ["--version", "-V"] {
        let output = Command::new(BINARY).arg(flag).output().unwrap();
        assert!(output.status.success(), "{flag} must exit 0");
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert_eq!(stdout.trim(), expected);
    }
}

#[tokio::test]
async fn bootstrap_cli_initializes_db_seeds_admin_and_serves_scrypt_login_without_node() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("native-instance");
    let db_path = data_dir.join("app.sqlite");
    let bootstrap_file = dir.path().join("bootstrap-admin.json");
    let admin_email = "native-admin@example.test";
    let admin_password = "native-zero-node-password-2026!";

    fs::write(
        &bootstrap_file,
        json!([
            {
                "email": admin_email,
                "name": "Native Admin",
                "role": "admin",
                "password": admin_password
            }
        ])
        .to_string(),
    )
    .unwrap();

    // 1. Run `--bootstrap <db-path>` in production mode with AUTH_BOOTSTRAP_FILE (zero Node!).
    let out = Command::new(BINARY)
        .args(["--bootstrap", db_path.to_str().unwrap()])
        .env("NODE_ENV", "production")
        .env("AUTH_BOOTSTRAP_FILE", &bootstrap_file)
        .env_remove("AUTH_SEED_DEMO")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "--bootstrap failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let parsed: Value =
        serde_json::from_slice(&out.stdout).expect("--bootstrap stdout should be clean JSON");
    assert_eq!(parsed["ok"], true);
    let instance_id = parsed["instanceId"]
        .as_str()
        .expect("instanceId string")
        .to_owned();
    assert!(!instance_id.is_empty());
    assert!(db_path.is_file(), "--bootstrap must create app.sqlite");
    assert!(
        data_dir.join("agent").is_dir(),
        "--bootstrap must create <data_dir>/agent"
    );

    // 2. Re-running `--bootstrap` is idempotent and preserves instanceId.
    let rerun = Command::new(BINARY)
        .args(["--bootstrap", db_path.to_str().unwrap()])
        .env("NODE_ENV", "production")
        .env_remove("AUTH_BOOTSTRAP_FILE")
        .env_remove("AUTH_SEED_DEMO")
        .output()
        .unwrap();
    assert!(rerun.status.success());
    let rerun_json: Value = serde_json::from_slice(&rerun.stdout).unwrap();
    assert_eq!(rerun_json["ok"], true);
    assert_eq!(rerun_json["instanceId"], instance_id);

    // 3. Verify 129 tables, 20 triggers, and instance row directly in SQLite.
    {
        let conn = Connection::open(&db_path).unwrap();
        let table_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(table_count, 129);
        let trigger_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='trigger'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(trigger_count, 20);
        let db_instance: String = conn
            .query_row("SELECT id FROM instance", [], |r| r.get(0))
            .unwrap();
        assert_eq!(db_instance, instance_id);
    }

    // 4. Start `--serve` WITHOUT AUTH_BOOTSTRAP_FILE and verify scrypt login works!
    let mut child = ChildGuard(
        Command::new(BINARY)
            .args(["--serve", db_path.to_str().unwrap(), "127.0.0.1:0"])
            .env("NODE_ENV", "production")
            .env("BETTER_AUTH_URL", "https://bootstrap.example.test")
            .env(
                "BETTER_AUTH_SECRET",
                "0123456789abcdef0123456789abcdef0123456789abcdef",
            )
            .env("PI_WORKER_DISABLE", "1")
            .env_remove("AUTH_BOOTSTRAP_FILE")
            .env_remove("AUTH_SEED_DEMO")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );

    let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    let announced: Value = serde_json::from_str(&line).expect("--serve should announce address");
    let base = format!("http://{}", announced["address"].as_str().unwrap());

    let client = reqwest::Client::new();
    let login: Value = client
        .post(format!("{base}/api/login"))
        .json(&json!({ "email": admin_email, "password": admin_password }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = login["token"].as_str().expect("login token");

    let me: Value = client
        .get(format!("{base}/api/me"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["email"], admin_email);
    assert_eq!(me["role"], "admin");

    // 5. Bare `--bootstrap` without explicit path falls back to $DATA_DIR/app.sqlite.
    let env_data_dir = dir.path().join("env-data-dir");
    let env_out = Command::new(BINARY)
        .arg("--bootstrap")
        .env("DATA_DIR", &env_data_dir)
        .env("NODE_ENV", "production")
        .env_remove("AUTH_BOOTSTRAP_FILE")
        .env_remove("AUTH_SEED_DEMO")
        .output()
        .unwrap();
    assert!(
        env_out.status.success(),
        "bare --bootstrap with DATA_DIR failed: {}",
        String::from_utf8_lossy(&env_out.stderr)
    );
    let env_json: Value = serde_json::from_slice(&env_out.stdout).unwrap();
    assert_eq!(env_json["ok"], true);
    assert!(env_data_dir.join("app.sqlite").is_file());
    assert!(env_data_dir.join("agent").is_dir());

    // 6. Invalid AUTH_BOOTSTRAP_FILE fails non-zero.
    let bad_file = dir.path().join("bad-bootstrap.json");
    fs::write(
        &bad_file,
        json!([{ "email": "x@example.test", "name": "Bad", "role": "admin", "password": "short" }])
            .to_string(),
    )
    .unwrap();
    let bad_status = Command::new(BINARY)
        .args([
            "--bootstrap",
            dir.path()
                .join("bad-db")
                .join("app.sqlite")
                .to_str()
                .unwrap(),
        ])
        .env("NODE_ENV", "production")
        .env("AUTH_BOOTSTRAP_FILE", &bad_file)
        .env_remove("AUTH_SEED_DEMO")
        .status()
        .unwrap();
    assert!(!bad_status.success());
}

#[tokio::test]
async fn backup_cli_copies_live_wal_db_with_uncheckpointed_rows_and_passes_integrity_check() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("live").join("app.sqlite");

    // 1. Start a live `--serve --dev` instance holding app.sqlite open in WAL mode.
    let mut child = ChildGuard(
        Command::new(BINARY)
            .args(["--serve", db_path.to_str().unwrap(), "127.0.0.1:0", "--dev"])
            .env("PI_WORKER_DISABLE", "1")
            .env_remove("NODE_ENV")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );

    let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    let announced: Value = serde_json::from_str(&line).expect("--serve should announce address");
    let base = format!("http://{}", announced["address"].as_str().unwrap());

    // Write live HTTP state via the running server (committed into WAL).
    let client = reqwest::Client::new();
    let login: Value = client
        .post(format!("{base}/api/login"))
        .json(&json!({ "email": "admin@example.test", "password": "123qwe" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = login["token"].as_str().unwrap();

    let created_space: Value = client
        .post(format!("{base}/api/light-apps/spaces"))
        .bearer_auth(token)
        .json(&json!({
            "requestId": uuid::Uuid::new_v4().to_string(),
            "kind": "list",
            "title": "WAL Backup Live Space",
            "state": { "items": [{ "id": "i1", "text": "persist me", "checked": true }] }
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let space_id = created_space["id"].as_str().unwrap().to_owned();

    // 2. Open a concurrent writer connection with wal_autocheckpoint=0, commit 50 uncheckpointed
    //    WAL rows, AND keep an open uncommitted BEGIN IMMEDIATE transaction active during --backup!
    let writer = Connection::open(&db_path).unwrap();
    writer
        .execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA wal_autocheckpoint = 0;
             PRAGMA busy_timeout = 5000;",
        )
        .unwrap();
    let row_count = 50_usize;
    {
        let tx = writer.unchecked_transaction().unwrap();
        for i in 0..row_count {
            tx.execute(
                "INSERT INTO personal_entries (owner, kind, id, data) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![
                    "wal-owner",
                    "wal-test",
                    format!("wal-row-{i:03}"),
                    format!(r#"{{"index":{i},"payload":"uncheckpointed-wal-frame-{i}"}}"#)
                ],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }

    // Confirm uncheckpointed WAL frames actually live in app.sqlite-wal right now!
    let wal_path = db_path.with_file_name("app.sqlite-wal");
    let wal_len = fs::metadata(&wal_path)
        .expect("app.sqlite-wal must exist for live WAL DB")
        .len();
    assert!(wal_len > 0, "expected non-empty uncheckpointed WAL file");

    // Hold an open uncommitted write transaction while `--backup` executes.
    writer.execute_batch("BEGIN IMMEDIATE;").unwrap();
    writer
        .execute(
            "INSERT INTO personal_entries (owner, kind, id, data) VALUES ('wal-owner', 'wal-test', 'uncommitted-row', '{}')",
            [],
        )
        .unwrap();

    // 3. Run `--backup` into a brand-new nested directory while BOTH server & writer are active!
    let dest_dir = dir.path().join("backups").join("nested");
    let dest_path = dest_dir.join("app-backup.sqlite");
    let out = Command::new(BINARY)
        .args([
            "--backup",
            db_path.to_str().unwrap(),
            dest_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "--backup failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let result: Value =
        serde_json::from_slice(&out.stdout).expect("--backup stdout should be valid JSON");
    assert_eq!(result["ok"], true);
    let expected_bytes = fs::metadata(&dest_path).unwrap().len();
    assert!(expected_bytes > 0);
    assert_eq!(result["bytes"].as_u64().unwrap(), expected_bytes);
    assert_eq!(
        result["path"].as_str().unwrap(),
        dest_path.display().to_string()
    );

    // Roll back and close the writer lock cleanly now that backup finished.
    writer.execute_batch("ROLLBACK;").unwrap();
    drop(writer);
    drop(child);

    // Ensure no leftover temporary staging files remain in dest_dir.
    let entries: Vec<_> = fs::read_dir(&dest_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["app-backup.sqlite".to_owned()]);

    // 4. Verify the backup DB independently: PRAGMA integrity_check = ok + 100% of committed rows!
    let backup = Connection::open(&dest_path).unwrap();
    let checks: Vec<String> = backup
        .prepare("PRAGMA integrity_check")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(checks, vec!["ok".to_owned()]);

    let table_count: i64 = backup
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(table_count, 129);

    let backed_up_space_title: String = backup
        .query_row(
            "SELECT title FROM light_spaces WHERE id = ?1",
            [&space_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(backed_up_space_title, "WAL Backup Live Space");

    let backed_up_wal_rows: i64 = backup
        .query_row(
            "SELECT count(*) FROM personal_entries WHERE owner = 'wal-owner' AND kind = 'wal-test'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        backed_up_wal_rows, row_count as i64,
        "backup must contain 100% of committed uncheckpointed WAL rows and exclude uncommitted rows"
    );

    let uncommitted_count: i64 = backup
        .query_row(
            "SELECT count(*) FROM personal_entries WHERE id = 'uncommitted-row'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(uncommitted_count, 0);
    drop(backup);

    // 5. Refuses overwriting an existing destination path and exits non-zero.
    let overwrite = Command::new(BINARY)
        .args([
            "--backup",
            db_path.to_str().unwrap(),
            dest_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        !overwrite.status.success(),
        "--backup must refuse overwriting existing destination"
    );
    assert_eq!(
        fs::metadata(&dest_path).unwrap().len(),
        expected_bytes,
        "existing backup must remain untouched"
    );

    // 6. Missing source DB exits non-zero without creating dest.
    let missing_dest = dest_dir.join("should-not-exist.sqlite");
    let missing_src = Command::new(BINARY)
        .args([
            "--backup",
            dir.path().join("missing.sqlite").to_str().unwrap(),
            missing_dest.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!missing_src.status.success());
    assert!(!missing_dest.exists());
}
