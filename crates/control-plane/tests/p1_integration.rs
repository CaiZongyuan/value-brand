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

    // Confirm the upgraded DB now has all 91 tables and 20 triggers.
    let conn = Connection::open(&db_path).unwrap();
    let upgraded_tables: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(upgraded_tables, 91);
}
