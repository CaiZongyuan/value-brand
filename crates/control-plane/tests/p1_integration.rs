use std::{
    io::{BufRead, BufReader},
    net::TcpListener,
    process::{Command, Stdio},
    time::Duration,
};

use serde_json::Value;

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
            .env_remove("NODE_ENV")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );

    let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    let announced: Value = serde_json::from_str(&line).expect("server should announce JSON address");
    let address = announced["address"].as_str().unwrap();
    let port: u16 = address.rsplit_once(':').unwrap().1.parse().unwrap();

    // Run --healthcheck CLI flag against the live standalone server -> must exit 0!
    let healthy = Command::new(BINARY)
        .arg("--healthcheck")
        .env("PORT", port.to_string())
        .status()
        .unwrap();
    assert!(healthy.success(), "--healthcheck must exit 0 on live server");
    assert!(db_path.exists(), "--serve must auto-create app.sqlite");
}

#[test]
fn instance_mode_runs_standalone_when_legacy_worker_disabled() {
    let dir = tempfile::tempdir().unwrap();
    let port = free_port();

    let mut child = ChildGuard(
        Command::new(BINARY)
            .args(["--instance", "--dev"])
            .env("DATA_DIR", dir.path())
            .env("HOST", "127.0.0.1")
            .env("PORT", port.to_string())
            .env("VALUE_BRAND_NO_LEGACY_WORKER", "1")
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

    // Give runtime a moment and verify --healthcheck returns 0.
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
        dir.path().join("app.sqlite").exists(),
        "--instance must auto-migrate app.sqlite"
    );
}
