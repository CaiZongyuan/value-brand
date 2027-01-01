//! Canonical Rust SQLite schema migrator and startup seeder for app.sqlite.
use std::{
    collections::HashSet,
    env,
    error::Error,
    fs, io,
    path::{Path, PathBuf},
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::auth::credentials::hash_password;

const BOOTSTRAP_ERROR: &str =
    "AUTH_BOOTSTRAP_FILE 需要唯一邮箱、姓名、user 或 admin 角色和 12 至 128 位密码";

#[derive(Clone, Debug)]
pub struct InitOptions {
    pub production: bool,
    pub seed_demo: bool,
    pub bootstrap_file: Option<PathBuf>,
}

impl InitOptions {
    pub fn from_env(dev_flag: bool) -> Self {
        let node_env = env::var("NODE_ENV").ok();
        let production = node_env.as_deref() == Some("production");
        let development = dev_flag || node_env.as_deref() == Some("development");
        let seed_flag = env::var("AUTH_SEED_DEMO").ok().as_deref() == Some("1");
        let seed_demo = !production && (development || seed_flag);
        let bootstrap_file = env::var_os("AUTH_BOOTSTRAP_FILE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        Self {
            production,
            seed_demo,
            bootstrap_file,
        }
    }
}

/// Initialize or upgrade `app.sqlite` idempotently using environment defaults.
/// Returns the instance ID.
pub fn initialize(path: &Path) -> Result<String, Box<dyn Error>> {
    initialize_with_options(path, InitOptions::from_env(false))
}

/// Initialize or upgrade `app.sqlite` idempotently with explicit options.
/// Runs before opening runtime connections or spawning any worker.
pub fn initialize_with_options(
    path: &Path,
    options: InitOptions,
) -> Result<String, Box<dyn Error>> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
        fs::create_dir_all(parent.join("agent"))?;
    }
    let mut db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    if db.is_readonly("main")? {
        return Err(format!("database is read-only: {}", path.display()).into());
    }
    // PRAGMAs that alter journal/FK mode must run outside any transaction.
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA wal_autocheckpoint = 0;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )?;

    let instance_id = {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        create_existing_tables(&tx)?;
        apply_column_upgrades(&tx)?;
        create_existing_indexes(&tx)?;
        create_persistent_triggers(&tx)?;
        create_dataspace_and_jobs_tables(&tx)?;
        create_business_and_cscap_tables(&tx)?;
        create_business_definition_and_rules_tables(&tx)?;
        create_file_catalogue_knowledge_and_analytics_tables(&tx)?;
        create_business_assistant_tables(&tx)?;
        create_upload_session_tables(&tx)?;
        let instance_id = seed_metadata(&tx, &options)?;
        tx.commit()?;
        instance_id
    };

    seed_accounts(&mut db, &options)?;
    Ok(instance_id)
}

/// Run zero-Node schema bootstrap/migration and verify the `instance` row exists.
pub fn bootstrap(path: &Path) -> Result<String, Box<dyn Error>> {
    let instance_id = initialize_with_options(path, InitOptions::from_env(false))?;
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.execute_batch("PRAGMA busy_timeout = 5000;")?;
    let verified: Option<String> = db
        .query_row(
            "SELECT id FROM instance WHERE id = ?1",
            [&instance_id],
            |row| row.get(0),
        )
        .optional()?;
    match verified {
        Some(id) if !id.is_empty() => Ok(id),
        _ => Err(format!("instance row missing after bootstrap: {}", path.display()).into()),
    }
}

struct TempBackupGuard {
    path: PathBuf,
    armed: bool,
}

impl TempBackupGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempBackupGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let _ = fs::remove_file(&self.path);
        for suffix in ["-journal", "-wal", "-shm"] {
            let mut sidecar = self.path.as_os_str().to_os_string();
            sidecar.push(suffix);
            let _ = fs::remove_file(PathBuf::from(sidecar));
        }
    }
}

fn publish_new_file(tmp: &Path, dest: &Path) -> io::Result<()> {
    match fs::hard_link(tmp, dest) {
        Ok(()) => {
            let _ = fs::remove_file(tmp);
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("backup destination already exists: {}", dest.display()),
        )),
        Err(_) => {
            if fs::symlink_metadata(dest).is_ok() {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    format!("backup destination already exists: {}", dest.display()),
                ));
            }
            fs::rename(tmp, dest)
        }
    }
}

/// Perform a consistent, WAL-safe online SQLite backup to a new destination file.
///
/// Uses SQLite's built-in `VACUUM INTO` (atomic MVCC read snapshot, including all
/// committed uncheckpointed WAL frames), verifies `PRAGMA integrity_check = ok` on
/// the staged file, fsyncs it, and atomically publishes it without overwriting an
/// existing destination. Returns the final backup size in bytes.
pub fn backup_sqlite(src: &Path, dest: &Path) -> Result<u64, Box<dyn Error>> {
    let src_meta =
        fs::metadata(src).map_err(|_| format!("source database not found: {}", src.display()))?;
    if !src_meta.is_file() {
        return Err(format!("source database is not a file: {}", src.display()).into());
    }
    let file_name = dest
        .file_name()
        .ok_or_else(|| format!("invalid backup destination path: {}", dest.display()))?;
    if fs::symlink_metadata(dest).is_ok() {
        return Err(format!("backup destination already exists: {}", dest.display()).into());
    }
    let parent = dest.parent().unwrap_or_else(|| Path::new(""));
    if !parent.as_os_str().is_empty() {
        fs::create_dir_all(parent)?;
    }

    let mut tmp_name = file_name.to_os_string();
    tmp_name.push(format!(
        ".{}.{}.tmp",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    let tmp_path = if parent.as_os_str().is_empty() {
        PathBuf::from(tmp_name)
    } else {
        parent.join(tmp_name)
    };
    let tmp_str = tmp_path
        .to_str()
        .ok_or("backup destination path must be valid UTF-8")?;
    let mut guard = TempBackupGuard::new(tmp_path.clone());

    {
        let src_conn = Connection::open_with_flags(src, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .or_else(|_| Connection::open_with_flags(src, OpenFlags::SQLITE_OPEN_READ_ONLY))?;
        src_conn.execute_batch("PRAGMA busy_timeout = 5000;")?;
        src_conn.execute("VACUUM INTO ?1", [tmp_str])?;
    }

    {
        let verify = Connection::open_with_flags(&tmp_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        verify.execute_batch("PRAGMA busy_timeout = 5000;")?;
        let mut stmt = verify.prepare("PRAGMA integrity_check")?;
        let checks: Vec<String> = stmt
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        if checks.len() != 1 || checks[0] != "ok" {
            return Err(format!("backup integrity_check failed: {}", checks.join("; ")).into());
        }
    }

    {
        let file = fs::OpenOptions::new().write(true).open(&tmp_path)?;
        file.sync_all()?;
    }

    publish_new_file(&tmp_path, dest)?;
    guard.disarm();

    let bytes = fs::metadata(dest)?.len();
    Ok(bytes)
}

fn has_column(tx: &Transaction<'_>, table: &str, column: &str) -> rusqlite::Result<bool> {
    let sql = format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name = ?1");
    tx.prepare(&sql)?.exists([column])
}

fn add_column_if_missing(
    tx: &Transaction<'_>,
    table: &str,
    column: &str,
    definition: &str,
) -> rusqlite::Result<bool> {
    if has_column(tx, table, column)? {
        return Ok(false);
    }
    tx.execute_batch(&format!(
        "ALTER TABLE {table} ADD COLUMN {column} {definition};"
    ))?;
    Ok(true)
}

fn logical_run(run_id: &str) -> &str {
    if !run_id.starts_with("plan:") {
        return run_id;
    }
    // Matches `runId.replace(/:(?:retry|refresh):\d+$/, '')` from packages/model-gateway/settlement.ts.
    let Some((prefix, digits)) = run_id.rsplit_once(':') else {
        return run_id;
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return run_id;
    }
    if let Some(base) = prefix
        .strip_suffix(":retry")
        .or_else(|| prefix.strip_suffix(":refresh"))
    {
        base
    } else {
        run_id
    }
}

fn sha256_base64url(data: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(data))
}

fn logical_call(run_id: &str, subject: &str, turn: &str) -> String {
    let payload = serde_json::to_vec(&[subject, logical_run(run_id), turn])
        .expect("serializing string slice array never fails");
    sha256_base64url(&payload)
}

fn apply_column_upgrades(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    // 1. files_attachments (v0.6.2 -> v0.7.0 object storage migration columns)
    add_column_if_missing(
        tx,
        "files_attachments",
        "storage",
        "TEXT NOT NULL DEFAULT 'sqlite'",
    )?;
    add_column_if_missing(
        tx,
        "files_attachments",
        "digest",
        "TEXT NOT NULL DEFAULT ''",
    )?;
    add_column_if_missing(
        tx,
        "files_attachments",
        "state",
        "TEXT NOT NULL DEFAULT 'ready'",
    )?;
    add_column_if_missing(tx, "files_attachments", "due_at", "INTEGER DEFAULT 0")?;

    // 2. chat_messages & chat_runs
    add_column_if_missing(
        tx,
        "chat_messages",
        "voiceCall",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(
        tx,
        "chat_messages",
        "localApp",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(tx, "chat_runs", "contextPolicy", "TEXT")?;

    // 3. device_registrations & device_dispatch
    add_column_if_missing(
        tx,
        "device_registrations",
        "localOnly",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(tx, "device_dispatch", "origin", "TEXT")?;

    // 4. agent_model_calls settlement columns + legacy row backfill
    let settlement_columns = [
        ("costMicros", "INTEGER"),
        ("reservedMicros", "INTEGER NOT NULL DEFAULT 0"),
        ("pricing", "TEXT"),
        ("logicalRun", "TEXT"),
        ("callId", "TEXT"),
        ("attemptId", "TEXT"),
        ("mode", "TEXT"),
        ("model", "TEXT"),
        ("channelId", "TEXT"),
        ("channel", "TEXT"),
        ("upstream", "TEXT"),
        ("api", "TEXT"),
        ("priceVersion", "TEXT"),
        ("hasResult", "INTEGER NOT NULL DEFAULT 0"),
        ("receiptId", "TEXT"),
        ("review", "TEXT"),
        ("reviewedBy", "TEXT"),
        ("reviewedAt", "INTEGER"),
        ("deviceStep", "TEXT"),
    ];
    let mut added_has_result = false;
    for (col, def) in settlement_columns {
        let added = add_column_if_missing(tx, "agent_model_calls", col, def)?;
        if col == "hasResult" && added {
            added_has_result = true;
        }
    }

    let legacy_rows: Vec<(i64, String, String, String, Option<String>)> = {
        let mut stmt = tx.prepare(
            "SELECT id, runId, subject, turn, pricing FROM agent_model_calls WHERE attemptId IS NULL",
        )?;
        stmt.query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })?
        .collect::<rusqlite::Result<_>>()?
    };
    if !legacy_rows.is_empty() {
        let mut update = tx.prepare(
            "UPDATE agent_model_calls SET logicalRun=?1, callId=?2, attemptId=?3, priceVersion=?4 WHERE id=?5",
        )?;
        for (id, run_id, subject, turn, pricing) in legacy_rows {
            let lrun = logical_run(&run_id);
            let lcall = logical_call(&run_id, &subject, &turn);
            let attempt = Uuid::new_v4().to_string();
            let price_ver = pricing.as_deref().map(|p| sha256_base64url(p.as_bytes()));
            update.execute(params![lrun, lcall, attempt, price_ver, id])?;
        }
    }
    if added_has_result {
        tx.execute_batch(
            "UPDATE agent_model_calls AS c SET hasResult=1 WHERE state IN ('unknown','reserved') AND EXISTS (
               SELECT 1 FROM agent_runs r, json_each(r.progress,'$.rounds') AS round
               WHERE r.runId=c.runId AND r.subject=c.subject AND json_valid(r.progress)
                 AND json_extract(round.value,'$.callId')=c.id AND json_extract(round.value,'$.status')='done'
             );",
        )?;
    }
    tx.execute_batch(
        "UPDATE agent_model_calls SET state='unknown' WHERE state='reserved';
         DELETE FROM auth_outbox WHERE expires_at <= unixepoch() * 1000;",
    )?;

    Ok(())
}

fn seed_metadata(tx: &Transaction<'_>, options: &InitOptions) -> rusqlite::Result<String> {
    let generated_instance = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO instance(id) SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM instance)",
        [&generated_instance],
    )?;
    let instance_id: String = tx.query_row("SELECT id FROM instance", [], |row| row.get(0))?;

    tx.execute(
        "INSERT OR IGNORE INTO auth_registration_settings(instanceId) VALUES (?1)",
        [&instance_id],
    )?;
    tx.execute_batch(
        "INSERT OR IGNORE INTO agent_direct_settings(id, version, preferred) VALUES (1, 0, NULL);
         INSERT OR IGNORE INTO community_appointment_plugin(id, enabled, contentVersion, start) VALUES (1, 0, 0, NULL);",
    )?;

    let has_usage_total: bool = tx
        .prepare("SELECT 1 FROM light_app_share_usage WHERE ownerId = ''")?
        .exists([])?;
    if !has_usage_total {
        tx.execute_batch(
            "INSERT OR IGNORE INTO light_app_share_usage(ownerId, bytes, active)
             SELECT ownerId, sum(bytes), sum(active) FROM (
               SELECT ownerId, bytes, CASE WHEN id IS NOT NULL THEN 1 ELSE 0 END AS active FROM light_app_shares
               UNION ALL SELECT ownerId, bytes, 0 FROM light_spaces
               UNION ALL SELECT ownerId, bytes, 0 FROM light_project_functions
               UNION ALL SELECT ownerId, bytes, 0 FROM light_project_sync
             ) GROUP BY ownerId
             UNION ALL
             SELECT '', coalesce(sum(bytes), 0), coalesce(sum(active), 0) FROM (
               SELECT bytes, CASE WHEN id IS NOT NULL THEN 1 ELSE 0 END AS active FROM light_app_shares
               UNION ALL SELECT bytes, 0 FROM light_spaces
               UNION ALL SELECT bytes, 0 FROM light_project_functions
               UNION ALL SELECT bytes, 0 FROM light_project_sync
             );",
        )?;
    }

    if !options.production {
        let mut raw = [0u8; 32];
        getrandom::fill(&mut raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
        let secret = URL_SAFE_NO_PAD.encode(raw);
        tx.execute(
            "INSERT OR IGNORE INTO auth_local(id, secret, demo) VALUES (1, ?1, 0)",
            [&secret],
        )?;
        if options.seed_demo {
            tx.execute("UPDATE auth_local SET demo = 1 WHERE id = 1", [])?;
        }
    }

    Ok(instance_id)
}

#[derive(Deserialize)]
struct RawBootstrapAccount {
    email: String,
    name: String,
    role: String,
    password: String,
}

struct SeedAccount {
    email: String,
    name: String,
    role: String,
    password: String,
}

fn valid_email(email: &str) -> bool {
    if email.is_empty()
        || email.len() > 254
        || email.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return false;
    }
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
}

fn load_bootstrap_accounts(path: &Path) -> Result<Vec<SeedAccount>, Box<dyn Error>> {
    let contents = fs::read_to_string(path)?;
    let raw: Vec<RawBootstrapAccount> =
        serde_json::from_str(contents.trim()).map_err(|_| BOOTSTRAP_ERROR)?;
    let mut seen = HashSet::with_capacity(raw.len());
    let mut accounts = Vec::with_capacity(raw.len());
    for entry in raw {
        let email = entry.email.trim().to_lowercase();
        let name = entry.name.trim().to_owned();
        let pw_units = entry.password.encode_utf16().count();
        if !valid_email(&email)
            || name.is_empty()
            || !matches!(entry.role.as_str(), "user" | "admin")
            || !(12..=128).contains(&pw_units)
            || !seen.insert(email.clone())
        {
            return Err(BOOTSTRAP_ERROR.into());
        }
        accounts.push(SeedAccount {
            email,
            name,
            role: entry.role,
            password: entry.password,
        });
    }
    Ok(accounts)
}

fn demo_accounts() -> Vec<SeedAccount> {
    vec![
        SeedAccount {
            email: "user1@example.test".into(),
            name: "安然".into(),
            role: "user".into(),
            password: "123qwe".into(),
        },
        SeedAccount {
            email: "user2@example.test".into(),
            name: "小夏".into(),
            role: "user".into(),
            password: "123qwe".into(),
        },
        SeedAccount {
            email: "admin@example.test".into(),
            name: "林顾问".into(),
            role: "admin".into(),
            password: "123qwe".into(),
        },
    ]
}

fn seed_accounts(db: &mut Connection, options: &InitOptions) -> Result<(), Box<dyn Error>> {
    let candidates = if options.seed_demo && !options.production {
        demo_accounts()
    } else if let Some(file) = &options.bootstrap_file {
        load_bootstrap_accounts(file)?
    } else {
        return Ok(());
    };

    let mut missing = Vec::new();
    for account in candidates {
        let exists: Option<i64> = db
            .query_row(
                "SELECT 1 FROM auth_user WHERE email = ?1",
                [&account.email],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            missing.push(account);
        }
    }
    if missing.is_empty() {
        return Ok(());
    }

    // Hash scrypt passwords outside any SQLite write transaction.
    let mut prepared = Vec::with_capacity(missing.len());
    for account in missing {
        let password_hash = hash_password(&account.password)
            .map_err(|_| "failed to hash bootstrap account password")?;
        prepared.push((account, password_hash));
    }

    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
        row.get(0)
    })?;
    for (account, password_hash) in prepared {
        let user_id = Uuid::new_v4().simple().to_string();
        let inserted = tx.execute(
            "INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt, role)
             VALUES (?1, ?2, ?3, 0, ?4, ?4, ?5) ON CONFLICT(email) DO NOTHING",
            params![user_id, account.name, account.email, now, account.role],
        )?;
        if inserted == 1 {
            let account_id = Uuid::new_v4().simple().to_string();
            tx.execute(
                "INSERT INTO auth_account (id, userId, accountId, providerId, password, createdAt, updatedAt)
                 VALUES (?1, ?2, ?2, 'credential', ?3, ?4, ?4)",
                params![account_id, user_id, password_hash, now],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO membership_users (userId) VALUES (?1)",
                [&user_id],
            )?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// All 80 existing app.sqlite tables (exact schema parity with apps/server, packages/*, modules/community).
fn create_existing_tables(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        r#"
        -- Group A: Instance & Auth (11 tables)
        CREATE TABLE IF NOT EXISTS instance (
            id TEXT PRIMARY KEY
        );
        CREATE TABLE IF NOT EXISTS auth_local (
            id INTEGER PRIMARY KEY,
            secret TEXT,
            demo INTEGER
        );
        CREATE TABLE IF NOT EXISTS "auth_user" (
            "id" text not null primary key,
            "name" text not null,
            "email" text not null unique,
            "emailVerified" integer not null,
            "image" text,
            "createdAt" date not null,
            "updatedAt" date not null,
            "role" text not null
        );
        CREATE TABLE IF NOT EXISTS "auth_session" (
            "id" text not null primary key,
            "expiresAt" date not null,
            "token" text not null unique,
            "createdAt" date not null,
            "updatedAt" date not null,
            "ipAddress" text,
            "userAgent" text,
            "userId" text not null references "auth_user" ("id") on delete cascade
        );
        CREATE TABLE IF NOT EXISTS "auth_account" (
            "id" text not null primary key,
            "accountId" text not null,
            "providerId" text not null,
            "userId" text not null references "auth_user" ("id") on delete cascade,
            "accessToken" text,
            "refreshToken" text,
            "idToken" text,
            "accessTokenExpiresAt" date,
            "refreshTokenExpiresAt" date,
            "scope" text,
            "password" text,
            "createdAt" date not null,
            "updatedAt" date not null
        );
        CREATE TABLE IF NOT EXISTS "auth_verification" (
            "id" text not null primary key,
            "identifier" text not null,
            "value" text not null,
            "expiresAt" date not null,
            "createdAt" date not null,
            "updatedAt" date not null
        );
        CREATE TABLE IF NOT EXISTS auth_outbox (
            user_id TEXT NOT NULL,
            session_id TEXT NOT NULL DEFAULT '',
            seq INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0,
            retry_at INTEGER NOT NULL DEFAULT 0,
            expires_at INTEGER,
            PRIMARY KEY (user_id, session_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS auth_changes (
            user_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            kind TEXT NOT NULL,
            key TEXT NOT NULL,
            PRIMARY KEY (user_id, seq)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS auth_member_invites (
            id TEXT PRIMARY KEY,
            instanceId TEXT NOT NULL,
            createdBy TEXT NOT NULL,
            codeHash TEXT NOT NULL UNIQUE,
            createdAt INTEGER NOT NULL,
            expiresAt INTEGER NOT NULL,
            revokedAt INTEGER,
            claimedAt INTEGER,
            claimedBy TEXT,
            claimRequestId TEXT
        );
        CREATE TABLE IF NOT EXISTS auth_registration_settings (
            instanceId TEXT PRIMARY KEY,
            mode TEXT NOT NULL DEFAULT 'invite' CHECK(mode IN ('invite','open')),
            version INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS auth_registrations (
            requestId TEXT PRIMARY KEY,
            userId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE
        );

        -- Group B: Mobile Push (2 tables)
        CREATE TABLE IF NOT EXISTS mobile_push_targets (
            sessionId TEXT PRIMARY KEY REFERENCES auth_session(id) ON DELETE CASCADE,
            registrationId TEXT NOT NULL UNIQUE,
            platform TEXT NOT NULL,
            token TEXT NOT NULL,
            generation TEXT NOT NULL,
            locale TEXT NOT NULL,
            UNIQUE(platform, token)
        );
        CREATE TABLE IF NOT EXISTS mobile_push_pending (
            registrationId TEXT NOT NULL REFERENCES mobile_push_targets(registrationId) ON DELETE CASCADE,
            roomId TEXT NOT NULL,
            seq INTEGER NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            due INTEGER NOT NULL,
            expires INTEGER NOT NULL,
            PRIMARY KEY(registrationId, roomId)
        ) WITHOUT ROWID;

        -- Group C: Files & Speech (2 tables)
        CREATE TABLE IF NOT EXISTS files_attachments (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            name TEXT NOT NULL,
            mime TEXT NOT NULL,
            size INTEGER NOT NULL,
            data BLOB NOT NULL,
            created_at INTEGER NOT NULL,
            generation TEXT UNIQUE,
            storage TEXT NOT NULL DEFAULT 'sqlite',
            digest TEXT NOT NULL DEFAULT '',
            state TEXT NOT NULL DEFAULT 'ready',
            due_at INTEGER DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS speech_voices (
            userId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
            id TEXT NOT NULL,
            name TEXT NOT NULL,
            transcript TEXT NOT NULL,
            sample BLOB NOT NULL,
            PRIMARY KEY(userId, id)
        );

        -- Group D: Messaging (12 tables)
        CREATE TABLE IF NOT EXISTS chat_rooms (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            title TEXT NOT NULL,
            ownerId TEXT NOT NULL,
            uniqueKey TEXT UNIQUE,
            updatedAt INTEGER NOT NULL,
            audienceVersion INTEGER NOT NULL DEFAULT 1,
            lastSeq INTEGER NOT NULL DEFAULT 0,
            closed INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS chat_context (
            roomId TEXT PRIMARY KEY REFERENCES chat_rooms,
            historyLimit INTEGER NOT NULL,
            memoryEnabled INTEGER NOT NULL,
            afterSeq INTEGER NOT NULL,
            version INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chat_members (
            roomId TEXT NOT NULL REFERENCES chat_rooms,
            participantId TEXT NOT NULL,
            kind TEXT NOT NULL,
            startSeq INTEGER NOT NULL,
            endSeq INTEGER,
            readSeq INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chat_invitations (
            id TEXT PRIMARY KEY,
            conversationId TEXT NOT NULL REFERENCES chat_rooms,
            participantId TEXT NOT NULL,
            recipientId TEXT,
            inviter TEXT NOT NULL,
            inviterId TEXT NOT NULL,
            actorId TEXT NOT NULL,
            status TEXT NOT NULL,
            expiresAt INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chat_messages (
            id TEXT PRIMARY KEY,
            conversationId TEXT NOT NULL REFERENCES chat_rooms,
            seq INTEGER NOT NULL,
            senderId TEXT NOT NULL,
            sender TEXT NOT NULL,
            createdAt INTEGER NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            text TEXT NOT NULL,
            status TEXT NOT NULL,
            mentions TEXT NOT NULL,
            attachments TEXT NOT NULL,
            replyTo TEXT REFERENCES chat_messages,
            runId TEXT UNIQUE,
            clientId TEXT,
            fingerprint TEXT,
            voiceCall INTEGER NOT NULL DEFAULT 0,
            localApp INTEGER NOT NULL DEFAULT 0,
            UNIQUE(conversationId, seq),
            UNIQUE(conversationId, senderId, clientId)
        );
        CREATE TABLE IF NOT EXISTS chat_execution (
            sourceId TEXT PRIMARY KEY REFERENCES chat_messages,
            deviceId TEXT NOT NULL,
            allowHandoff INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS attachment_access (
            attachment_id TEXT,
            user_id TEXT,
            room_id TEXT,
            PRIMARY KEY(attachment_id, user_id, room_id)
        );
        CREATE TABLE IF NOT EXISTS chat_runs (
            id TEXT PRIMARY KEY,
            roomId TEXT NOT NULL REFERENCES chat_rooms,
            requesterId TEXT NOT NULL,
            agentId TEXT NOT NULL,
            sourceId TEXT NOT NULL REFERENCES chat_messages,
            replyId TEXT NOT NULL UNIQUE REFERENCES chat_messages,
            audienceVersion INTEGER NOT NULL,
            status TEXT NOT NULL,
            retryOf TEXT REFERENCES chat_runs,
            historyIds TEXT,
            claim TEXT,
            contextPolicy TEXT
        );
        CREATE TABLE IF NOT EXISTS chat_tool_steps (
            runId TEXT NOT NULL REFERENCES chat_runs,
            taskId INTEGER NOT NULL,
            name TEXT NOT NULL,
            status TEXT NOT NULL,
            PRIMARY KEY(runId, taskId)
        );
        CREATE TABLE IF NOT EXISTS chat_group_proposals (
            id TEXT PRIMARY KEY REFERENCES chat_runs,
            roomId TEXT NOT NULL REFERENCES chat_rooms,
            ownerId TEXT NOT NULL,
            title TEXT NOT NULL,
            members TEXT NOT NULL,
            firstMessage TEXT NOT NULL,
            expiresAt INTEGER NOT NULL,
            status TEXT NOT NULL,
            groupId TEXT REFERENCES chat_rooms
        );
        CREATE TABLE IF NOT EXISTS chat_collaborations (
            rootId TEXT PRIMARY KEY REFERENCES chat_runs,
            summaryId TEXT NOT NULL UNIQUE REFERENCES chat_runs,
            CHECK (rootId <> summaryId)
        );
        CREATE TABLE IF NOT EXISTS chat_commands (
            actorId TEXT NOT NULL,
            action TEXT NOT NULL,
            requestId TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            resultId TEXT NOT NULL,
            PRIMARY KEY(actorId, action, requestId)
        );

        -- Group E: Personal (2 tables)
        CREATE TABLE IF NOT EXISTS personal_entries (
            owner TEXT NOT NULL,
            kind TEXT NOT NULL,
            id TEXT NOT NULL,
            data TEXT NOT NULL,
            PRIMARY KEY(owner, kind, id)
        );
        CREATE TABLE IF NOT EXISTS personal_requests (
            owner TEXT NOT NULL,
            request TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            outcome TEXT NOT NULL,
            PRIMARY KEY(owner, request)
        );

        -- Group F: Membership (3 tables)
        CREATE TABLE IF NOT EXISTS membership_policy (
            id INTEGER PRIMARY KEY CHECK(id=1),
            policy TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS membership_users (
            userId TEXT PRIMARY KEY,
            level TEXT NOT NULL DEFAULT 'free',
            expiresAt INTEGER,
            version INTEGER NOT NULL DEFAULT 0,
            enrolled INTEGER NOT NULL DEFAULT 1,
            pending TEXT
        );
        CREATE TABLE IF NOT EXISTS membership_operations (
            id TEXT PRIMARY KEY,
            actor TEXT NOT NULL,
            request TEXT NOT NULL,
            result TEXT NOT NULL
        );

        -- Group G: Agent, Model Gateway & New API (14 tables)
        CREATE TABLE IF NOT EXISTS agent_device_steps (
            runId TEXT NOT NULL,
            step TEXT NOT NULL,
            result TEXT,
            PRIMARY KEY(runId, step)
        );
        CREATE TABLE IF NOT EXISTS agent_runs (
            runId TEXT PRIMARY KEY,
            requester TEXT NOT NULL,
            subject TEXT NOT NULL,
            mode TEXT NOT NULL,
            startedAt INTEGER NOT NULL,
            binding TEXT NOT NULL,
            progress TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_round_content (
            runId TEXT NOT NULL,
            position INTEGER NOT NULL,
            request BLOB NOT NULL,
            response BLOB,
            thinking TEXT,
            PRIMARY KEY(runId, position)
        );
        CREATE TABLE IF NOT EXISTS agent_preferences (
            userId TEXT PRIMARY KEY,
            model TEXT NOT NULL,
            reasoning TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_policies (
            subject TEXT PRIMARY KEY,
            policy TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_policy_changes (
            operationId TEXT PRIMARY KEY,
            subject TEXT NOT NULL,
            actor TEXT NOT NULL,
            mode TEXT NOT NULL,
            request TEXT NOT NULL,
            createdAt INTEGER NOT NULL,
            result TEXT
        );
        CREATE TABLE IF NOT EXISTS agent_pending_revocations (
            operationId TEXT PRIMARY KEY,
            subject TEXT NOT NULL UNIQUE,
            actor TEXT NOT NULL,
            request TEXT NOT NULL,
            createdAt INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_model_calls (
            id INTEGER PRIMARY KEY,
            runId TEXT NOT NULL,
            subject TEXT NOT NULL,
            period TEXT NOT NULL,
            version INTEGER NOT NULL,
            startedAt INTEGER NOT NULL,
            turn TEXT NOT NULL,
            state TEXT NOT NULL,
            reserved INTEGER NOT NULL,
            inputTokens INTEGER,
            outputTokens INTEGER,
            totalTokens INTEGER,
            costMicros INTEGER,
            reservedMicros INTEGER NOT NULL DEFAULT 0,
            pricing TEXT,
            logicalRun TEXT,
            callId TEXT,
            attemptId TEXT,
            mode TEXT,
            model TEXT,
            channelId TEXT,
            channel TEXT,
            upstream TEXT,
            api TEXT,
            priceVersion TEXT,
            hasResult INTEGER NOT NULL DEFAULT 0,
            receiptId TEXT,
            review TEXT,
            reviewedBy TEXT,
            reviewedAt INTEGER,
            deviceStep TEXT
        );
        CREATE TABLE IF NOT EXISTS agent_direct_channels (
            id TEXT PRIMARY KEY,
            config TEXT NOT NULL,
            credential BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_direct_settings (
            id INTEGER PRIMARY KEY,
            version INTEGER NOT NULL,
            preferred TEXT
        );
        CREATE TABLE IF NOT EXISTS new_api_accounts (
            subject TEXT PRIMARY KEY,
            username TEXT UNIQUE NOT NULL,
            user_id INTEGER UNIQUE,
            secrets BLOB NOT NULL,
            token_id INTEGER,
            models TEXT NOT NULL DEFAULT '',
            current_operation TEXT
        );
        CREATE TABLE IF NOT EXISTS new_api_operations (
            operation_id TEXT PRIMARY KEY,
            subject TEXT NOT NULL REFERENCES new_api_accounts(subject),
            policy TEXT NOT NULL,
            phase TEXT NOT NULL DEFAULT 'pending',
            started_at INTEGER NOT NULL,
            quota_before INTEGER,
            request_id TEXT,
            completed_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS new_api_catalog (
            origin TEXT PRIMARY KEY,
            autoSync INTEGER NOT NULL,
            preferred TEXT,
            models TEXT,
            syncedAt INTEGER
        );
        CREATE TABLE IF NOT EXISTS new_api_channel_operations (
            operation TEXT PRIMARY KEY,
            fingerprint TEXT NOT NULL,
            channel_id INTEGER,
            phase TEXT NOT NULL,
            expected TEXT NOT NULL
        );

        -- Group H: Devices (5 tables)
        CREATE TABLE IF NOT EXISTS device_registrations (
            id TEXT PRIMARY KEY,
            userId TEXT NOT NULL,
            sessionId TEXT UNIQUE NOT NULL REFERENCES auth_session(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            platform TEXT NOT NULL,
            tools TEXT NOT NULL,
            lastSeen INTEGER NOT NULL,
            presence TEXT NOT NULL,
            localOnly INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS device_dispatch (
            runId TEXT PRIMARY KEY,
            deviceId TEXT NOT NULL,
            state TEXT NOT NULL,
            receipt TEXT,
            origin TEXT
        );
        CREATE TABLE IF NOT EXISTS community_devices (
            deviceId TEXT PRIMARY KEY,
            communityId TEXT NOT NULL,
            name TEXT NOT NULL,
            adminId TEXT NOT NULL,
            agentId TEXT NOT NULL,
            tool TEXT NOT NULL,
            data TEXT NOT NULL,
            eventId TEXT NOT NULL,
            account TEXT NOT NULL,
            pairHash TEXT NOT NULL UNIQUE,
            pairUntil INTEGER NOT NULL,
            tokenHash TEXT UNIQUE,
            state TEXT NOT NULL DEFAULT 'pairing',
            version INTEGER NOT NULL DEFAULT 1,
            lastSeen INTEGER,
            expiresAt INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS community_device_jobs (
            runId TEXT PRIMARY KEY REFERENCES chat_runs,
            communityId TEXT NOT NULL,
            eventId TEXT NOT NULL,
            title TEXT NOT NULL,
            account TEXT,
            deadline INTEGER NOT NULL,
            retryAt INTEGER NOT NULL,
            attempt INTEGER NOT NULL DEFAULT 0,
            remaining INTEGER,
            receivedAt INTEGER
        );
        CREATE TABLE IF NOT EXISTS community_device_attempts (
            runId TEXT NOT NULL REFERENCES community_device_jobs,
            attempt INTEGER NOT NULL,
            deviceId TEXT NOT NULL REFERENCES community_devices,
            version INTEGER NOT NULL,
            lease TEXT NOT NULL UNIQUE,
            leaseUntil INTEGER NOT NULL,
            receivedAt INTEGER,
            result TEXT,
            late INTEGER,
            PRIMARY KEY(runId, attempt)
        );

        -- Group I: Light Apps (11 tables)
        CREATE TABLE IF NOT EXISTS light_app_share_usage (
            ownerId TEXT PRIMARY KEY,
            bytes INTEGER NOT NULL,
            active INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS light_app_shares (
            ownerId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
            requestId TEXT NOT NULL,
            bytes INTEGER NOT NULL,
            id TEXT,
            kind TEXT,
            title TEXT,
            expiresAt INTEGER,
            items TEXT,
            fingerprint TEXT,
            PRIMARY KEY(ownerId, requestId)
        );
        CREATE TABLE IF NOT EXISTS light_spaces (
            ownerId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
            requestId TEXT NOT NULL,
            bytes INTEGER NOT NULL,
            id TEXT UNIQUE,
            kind TEXT,
            title TEXT,
            html TEXT,
            state TEXT,
            version INTEGER,
            updatedAt INTEGER,
            fingerprint TEXT,
            PRIMARY KEY(ownerId, requestId)
        );
        CREATE TABLE IF NOT EXISTS light_space_members (
            spaceId TEXT NOT NULL REFERENCES light_spaces(id) ON DELETE CASCADE,
            requestId TEXT NOT NULL,
            inviteId TEXT UNIQUE,
            userId TEXT REFERENCES auth_user(id) ON DELETE CASCADE,
            role TEXT,
            status TEXT NOT NULL,
            PRIMARY KEY(spaceId, requestId)
        );
        CREATE TABLE IF NOT EXISTS light_space_edits (
            spaceId TEXT NOT NULL REFERENCES light_spaces(id) ON DELETE CASCADE,
            userId TEXT NOT NULL,
            requestId TEXT NOT NULL,
            version INTEGER NOT NULL,
            fingerprint TEXT NOT NULL,
            PRIMARY KEY(spaceId, userId, requestId)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS light_project_functions (
            ownerId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
            projectId TEXT NOT NULL,
            name TEXT NOT NULL,
            revision TEXT NOT NULL,
            state TEXT NOT NULL,
            receipts TEXT NOT NULL,
            bytes INTEGER NOT NULL,
            PRIMARY KEY(ownerId, projectId, name)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS light_project_function_job (
            slot INTEGER PRIMARY KEY CHECK(slot=1),
            token TEXT NOT NULL,
            expiresAt INTEGER NOT NULL,
            ownerId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
            projectId TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS light_project_sync (
            ownerId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
            projectId TEXT NOT NULL,
            part TEXT NOT NULL,
            version INTEGER NOT NULL,
            grant INTEGER NOT NULL,
            updatedAt INTEGER NOT NULL,
            value TEXT,
            digest TEXT,
            receipts TEXT NOT NULL,
            bytes INTEGER NOT NULL,
            PRIMARY KEY(ownerId, projectId, part)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS light_watch_devices (
            deviceId TEXT PRIMARY KEY REFERENCES device_registrations(id) ON DELETE CASCADE,
            localGrant TEXT NOT NULL,
            remoteGrant TEXT
        );
        CREATE TABLE IF NOT EXISTS light_watches (
            id TEXT PRIMARY KEY,
            owner TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
            requestId TEXT NOT NULL,
            data TEXT NOT NULL,
            wakeAt INTEGER,
            retireAt INTEGER,
            UNIQUE(owner, requestId)
        );
        CREATE TABLE IF NOT EXISTS light_watch_usage (
            owner TEXT NOT NULL,
            kind TEXT NOT NULL,
            at INTEGER NOT NULL
        );

        -- Group J: Community (18 tables)
        CREATE TABLE IF NOT EXISTS community_members (
            userId TEXT PRIMARY KEY,
            groupName TEXT NOT NULL,
            advisorId TEXT,
            version INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS community_assistants (
            scope TEXT NOT NULL,
            target TEXT NOT NULL,
            assistant TEXT NOT NULL,
            tone TEXT NOT NULL,
            instructions TEXT NOT NULL,
            groups TEXT NOT NULL,
            version INTEGER NOT NULL,
            PRIMARY KEY(scope, target)
        );
        CREATE TABLE IF NOT EXISTS community_usage (
            runId TEXT PRIMARY KEY,
            finishedAt INTEGER NOT NULL,
            model TEXT NOT NULL,
            status TEXT NOT NULL,
            inputTokens INTEGER,
            outputTokens INTEGER,
            totalTokens INTEGER,
            cost REAL
        );
        CREATE TABLE IF NOT EXISTS community_entries (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            audience TEXT NOT NULL,
            groupName TEXT NOT NULL DEFAULT '',
            version INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS community_events (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            category TEXT NOT NULL,
            start INTEGER NOT NULL,
            location TEXT NOT NULL,
            description TEXT NOT NULL,
            capacity INTEGER NOT NULL CHECK(capacity > 0),
            checkedIn INTEGER CHECK(checkedIn >= 0),
            version INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS community_bookings (
            eventId TEXT REFERENCES community_events(id),
            userId TEXT,
            seats INTEGER NOT NULL CHECK(seats >= 0),
            version INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY(eventId, userId)
        );
        CREATE TABLE IF NOT EXISTS community_checkins (
            eventId TEXT NOT NULL,
            userId TEXT NOT NULL,
            attendees INTEGER NOT NULL DEFAULT 1 CHECK(attendees > 0),
            adminId TEXT NOT NULL,
            checkedAt INTEGER NOT NULL,
            PRIMARY KEY(eventId, userId),
            FOREIGN KEY(eventId, userId) REFERENCES community_bookings(eventId, userId)
        );
        CREATE TABLE IF NOT EXISTS community_event_plans (
            eventId TEXT NOT NULL REFERENCES community_events(id),
            adminId TEXT NOT NULL,
            revision TEXT NOT NULL,
            plan TEXT NOT NULL,
            confirmedAt INTEGER NOT NULL,
            PRIMARY KEY(eventId, adminId, revision)
        );
        CREATE TABLE IF NOT EXISTS community_requests (
            id TEXT PRIMARY KEY,
            memberId TEXT NOT NULL,
            advisorId TEXT NOT NULL,
            share TEXT NOT NULL,
            createdAt INTEGER NOT NULL,
            roomId TEXT,
            status TEXT NOT NULL DEFAULT '待接手',
            version INTEGER NOT NULL DEFAULT 1,
            draft TEXT
        );
        CREATE TABLE IF NOT EXISTS community_replies (
            requestId TEXT REFERENCES community_requests(id),
            version INTEGER,
            text TEXT NOT NULL,
            confirmedAt INTEGER NOT NULL,
            sentAt INTEGER,
            PRIMARY KEY(requestId, version)
        );
        CREATE TABLE IF NOT EXISTS community_poll_drafts (
            id TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            runId TEXT NOT NULL,
            spec TEXT NOT NULL,
            createdAt INTEGER NOT NULL,
            dismissed INTEGER NOT NULL DEFAULT 0,
            UNIQUE(owner, runId, spec)
        );
        CREATE TABLE IF NOT EXISTS community_polls (
            id TEXT PRIMARY KEY,
            roomId TEXT NOT NULL,
            messageSeq INTEGER NOT NULL,
            messageId TEXT NOT NULL UNIQUE,
            creatorId TEXT NOT NULL,
            requestId TEXT NOT NULL,
            request TEXT NOT NULL,
            eventId TEXT,
            question TEXT NOT NULL,
            options TEXT NOT NULL,
            minutes INTEGER NOT NULL,
            closesAt INTEGER NOT NULL,
            closedAt INTEGER,
            wakeAt INTEGER,
            UNIQUE(creatorId, requestId)
        );
        CREATE TABLE IF NOT EXISTS community_votes (
            pollId TEXT NOT NULL REFERENCES community_polls(id),
            userId TEXT NOT NULL,
            choice INTEGER NOT NULL,
            version INTEGER NOT NULL,
            PRIMARY KEY(pollId, userId)
        );
        CREATE TABLE IF NOT EXISTS community_vote_receipts (
            pollId TEXT NOT NULL REFERENCES community_polls(id),
            userId TEXT NOT NULL,
            requestId TEXT NOT NULL,
            choice INTEGER NOT NULL,
            version INTEGER NOT NULL,
            PRIMARY KEY(pollId, userId, requestId)
        );
        CREATE TABLE IF NOT EXISTS community_appointment_plugin (
            id INTEGER PRIMARY KEY CHECK(id=1),
            enabled INTEGER NOT NULL,
            contentVersion INTEGER NOT NULL,
            start INTEGER
        );
        CREATE TABLE IF NOT EXISTS community_appointment_grants (
            memberId TEXT PRIMARY KEY,
            coachId TEXT,
            grantId TEXT UNIQUE NOT NULL,
            version INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS community_appointments (
            id TEXT PRIMARY KEY,
            grantId TEXT NOT NULL,
            memberId TEXT NOT NULL,
            coachId TEXT NOT NULL,
            start INTEGER NOT NULL,
            contentVersion INTEGER NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'pending',
            appliedAt INTEGER NOT NULL,
            approvedAt INTEGER
        );
        CREATE TABLE IF NOT EXISTS community_appointment_operations (
            requestId TEXT PRIMARY KEY,
            actorId TEXT NOT NULL,
            sessionId TEXT NOT NULL,
            source TEXT NOT NULL,
            scope TEXT NOT NULL,
            expiresAt INTEGER NOT NULL,
            receipt TEXT
        );
        "#,
    )
}

fn create_existing_indexes(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        r#"
        -- Auth & Push
        CREATE INDEX IF NOT EXISTS "auth_session_userId_idx" ON "auth_session" ("userId");
        CREATE INDEX IF NOT EXISTS "auth_account_userId_idx" ON "auth_account" ("userId");
        CREATE INDEX IF NOT EXISTS "auth_verification_identifier_idx" ON "auth_verification" ("identifier");
        CREATE INDEX IF NOT EXISTS auth_outbox_due ON auth_outbox (retry_at);
        CREATE INDEX IF NOT EXISTS mobile_push_due ON mobile_push_pending(due);

        -- Files
        CREATE INDEX IF NOT EXISTS files_owner ON files_attachments(owner_id, size);
        CREATE INDEX IF NOT EXISTS files_due ON files_attachments(due_at) WHERE due_at IS NOT NULL;

        -- Messaging
        CREATE UNIQUE INDEX IF NOT EXISTS chat_active ON chat_members(roomId, participantId) WHERE endSeq IS NULL;
        CREATE INDEX IF NOT EXISTS chat_inbox ON chat_members(participantId) WHERE endSeq IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS chat_pending ON chat_invitations(conversationId, participantId)
            WHERE status='pending';
        CREATE UNIQUE INDEX IF NOT EXISTS chat_wake ON chat_runs(sourceId, agentId) WHERE retryOf IS NULL;
        CREATE INDEX IF NOT EXISTS chat_queue ON chat_runs(status, roomId, agentId);
        CREATE INDEX IF NOT EXISTS chat_proposals_by_room ON chat_group_proposals(roomId, ownerId);

        -- Personal
        CREATE UNIQUE INDEX IF NOT EXISTS personal_slot ON personal_entries(
            owner, json_extract(data,'$.planId'), json_extract(data,'$.scheduled')
        ) WHERE kind='run' AND json_extract(data,'$.manual')=0;
        CREATE INDEX IF NOT EXISTS personal_due ON personal_entries(kind, json_extract(data,'$.next'));
        CREATE INDEX IF NOT EXISTS personal_retry ON personal_entries(kind, json_extract(data,'$.retryAt'));

        -- Agent, Model Gateway & New API
        CREATE UNIQUE INDEX IF NOT EXISTS agent_pending_change ON agent_policy_changes(subject) WHERE result IS NULL;
        CREATE INDEX IF NOT EXISTS agent_by_month ON agent_model_calls(subject, period);
        CREATE INDEX IF NOT EXISTS agent_by_start ON agent_model_calls(subject, startedAt);
        CREATE INDEX IF NOT EXISTS agent_by_run ON agent_model_calls(runId);
        CREATE INDEX IF NOT EXISTS agent_active_by_subject ON agent_model_calls(subject) WHERE state='reserved';
        CREATE UNIQUE INDEX IF NOT EXISTS agent_attempt ON agent_model_calls(attemptId);
        CREATE UNIQUE INDEX IF NOT EXISTS agent_receipt ON agent_model_calls(receiptId) WHERE receiptId IS NOT NULL;
        CREATE INDEX IF NOT EXISTS agent_logical_call ON agent_model_calls(callId);
        CREATE INDEX IF NOT EXISTS agent_logical_run ON agent_model_calls(logicalRun, subject);
        CREATE INDEX IF NOT EXISTS agent_unresolved ON agent_model_calls(state) WHERE state='unknown';
        CREATE INDEX IF NOT EXISTS new_api_pending ON new_api_operations(subject) WHERE phase IN ('issuing','adjusting');
        CREATE INDEX IF NOT EXISTS new_api_daily ON new_api_operations(subject, json_extract(policy,'$.day'))
            WHERE phase='done' AND operation_id LIKE 'member/%';
        CREATE INDEX IF NOT EXISTS new_api_channel_history ON new_api_channel_operations(channel_id);

        -- Devices
        CREATE INDEX IF NOT EXISTS device_owner ON device_registrations(userId);
        CREATE INDEX IF NOT EXISTS device_pending ON device_dispatch(deviceId) WHERE state IN ('waiting','handoff');
        CREATE INDEX IF NOT EXISTS community_attempts_by_device ON community_device_attempts(deviceId, leaseUntil);
        CREATE INDEX IF NOT EXISTS community_attempts_by_time ON community_device_attempts(receivedAt);
        CREATE INDEX IF NOT EXISTS community_waiting ON community_device_jobs(deadline) WHERE remaining IS NULL;

        -- Light Apps
        CREATE UNIQUE INDEX IF NOT EXISTS light_app_share_link ON light_app_shares(id) WHERE id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS light_app_share_expiry ON light_app_shares(expiresAt) WHERE expiresAt IS NOT NULL;
        CREATE INDEX IF NOT EXISTS light_app_share_owner ON light_app_shares(ownerId, expiresAt) WHERE expiresAt IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS light_space_seat ON light_space_members(spaceId, userId)
            WHERE status IN ('active','pending');
        CREATE INDEX IF NOT EXISTS light_space_inbox ON light_space_members(userId, status);
        CREATE INDEX IF NOT EXISTS light_space_changes ON auth_changes(user_id, key, seq) WHERE kind='lightSpace';
        CREATE INDEX IF NOT EXISTS light_watch_wake ON light_watches(wakeAt) WHERE wakeAt IS NOT NULL;
        CREATE INDEX IF NOT EXISTS light_watch_retire ON light_watches(retireAt) WHERE retireAt IS NOT NULL;
        CREATE INDEX IF NOT EXISTS light_watch_usage_time ON light_watch_usage(at);

        -- Community
        CREATE INDEX IF NOT EXISTS community_usage_finished ON community_usage(finishedAt);
        CREATE INDEX IF NOT EXISTS community_event_start ON community_events(start);
        CREATE INDEX IF NOT EXISTS community_poll_room ON community_polls(roomId, messageSeq);
        CREATE INDEX IF NOT EXISTS community_poll_event ON community_polls(eventId) WHERE eventId IS NOT NULL;
        CREATE INDEX IF NOT EXISTS community_poll_wake ON community_polls(wakeAt) WHERE wakeAt IS NOT NULL;
        CREATE INDEX IF NOT EXISTS community_coach ON community_appointment_grants(coachId);
        CREATE INDEX IF NOT EXISTS community_member_appointments ON community_appointments(memberId, start);
        CREATE INDEX IF NOT EXISTS community_coach_appointments ON community_appointments(coachId, start);
        CREATE UNIQUE INDEX IF NOT EXISTS community_appointment_member_slot ON community_appointments(memberId, start)
            WHERE status IN ('pending','approved');
        CREATE UNIQUE INDEX IF NOT EXISTS community_appointment_coach_slot ON community_appointments(coachId, start)
            WHERE status='approved';
        CREATE INDEX IF NOT EXISTS community_pending_appointments ON community_appointment_operations(expiresAt)
            WHERE receipt IS NULL;
        "#,
    )
}

/// All 18 existing persistent triggers + 2 permanent mobile_push triggers (replacing Node TEMP triggers).
fn create_persistent_triggers(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        r#"
        -- Auth outbox & changes (2)
        CREATE TRIGGER IF NOT EXISTS auth_session_removed AFTER DELETE ON auth_session BEGIN
            INSERT OR IGNORE INTO auth_outbox (user_id, session_id, expires_at)
            VALUES (OLD.userId, OLD.id, (unixepoch() + 90) * 1000);
        END;
        CREATE TRIGGER IF NOT EXISTS auth_change_pending AFTER INSERT ON auth_changes BEGIN
            INSERT INTO auth_outbox (user_id, seq) VALUES (NEW.user_id, NEW.seq)
            ON CONFLICT (user_id, session_id) DO UPDATE SET seq = excluded.seq;
        END;

        -- Device restrictions (1)
        CREATE TRIGGER IF NOT EXISTS device_restrict AFTER UPDATE OF localOnly, presence ON device_registrations
        WHEN (OLD.localOnly=0 AND NEW.localOnly=1) OR NEW.presence='disabled' BEGIN
            UPDATE device_dispatch SET origin=NULL WHERE deviceId=NEW.id AND state IN ('waiting','handoff')
                AND (origin='remote' OR NEW.presence='disabled');
        END;

        -- Light app shares usage (3)
        CREATE TRIGGER IF NOT EXISTS light_app_share_insert AFTER INSERT ON light_app_shares BEGIN
            INSERT INTO light_app_share_usage VALUES (NEW.ownerId, NEW.bytes, 1), ('', NEW.bytes, 1)
                ON CONFLICT(ownerId) DO UPDATE SET bytes=bytes+NEW.bytes, active=active+1;
        END;
        CREATE TRIGGER IF NOT EXISTS light_app_share_update AFTER UPDATE ON light_app_shares BEGIN
            UPDATE light_app_share_usage SET bytes=bytes+NEW.bytes-OLD.bytes,
                active=active+(NEW.id IS NOT NULL)-(OLD.id IS NOT NULL) WHERE ownerId IN ('', NEW.ownerId);
        END;
        CREATE TRIGGER IF NOT EXISTS light_app_share_delete AFTER DELETE ON light_app_shares BEGIN
            UPDATE light_app_share_usage SET bytes=bytes-OLD.bytes, active=active-(OLD.id IS NOT NULL)
                WHERE ownerId IN ('', OLD.ownerId);
            DELETE FROM light_app_share_usage WHERE ownerId=OLD.ownerId AND bytes=0;
        END;

        -- Light spaces usage & change compaction (4)
        CREATE TRIGGER IF NOT EXISTS light_space_insert AFTER INSERT ON light_spaces BEGIN
            INSERT INTO light_app_share_usage VALUES (NEW.ownerId, NEW.bytes, 0), ('', NEW.bytes, 0)
                ON CONFLICT(ownerId) DO UPDATE SET bytes=bytes+NEW.bytes;
        END;
        CREATE TRIGGER IF NOT EXISTS light_space_update AFTER UPDATE OF bytes ON light_spaces BEGIN
            UPDATE light_app_share_usage SET bytes=bytes+NEW.bytes-OLD.bytes WHERE ownerId IN ('', NEW.ownerId);
        END;
        CREATE TRIGGER IF NOT EXISTS light_space_delete AFTER DELETE ON light_spaces BEGIN
            UPDATE light_app_share_usage SET bytes=bytes-OLD.bytes WHERE ownerId IN ('', OLD.ownerId);
            DELETE FROM light_app_share_usage WHERE ownerId=OLD.ownerId AND bytes=0;
        END;
        CREATE TRIGGER IF NOT EXISTS light_space_compact AFTER INSERT ON auth_changes WHEN NEW.kind='lightSpace' BEGIN
            DELETE FROM auth_changes WHERE user_id=NEW.user_id AND key=NEW.key AND kind='lightSpace' AND seq <= (
                SELECT seq FROM auth_changes WHERE user_id=NEW.user_id AND key=NEW.key AND kind='lightSpace'
                ORDER BY seq DESC LIMIT 1 OFFSET 64
            );
        END;

        -- Light project functions usage (3)
        CREATE TRIGGER IF NOT EXISTS light_function_insert AFTER INSERT ON light_project_functions BEGIN
            INSERT INTO light_app_share_usage VALUES (NEW.ownerId, NEW.bytes, 0), ('', NEW.bytes, 0)
                ON CONFLICT(ownerId) DO UPDATE SET bytes=bytes+NEW.bytes;
        END;
        CREATE TRIGGER IF NOT EXISTS light_function_update AFTER UPDATE OF bytes ON light_project_functions BEGIN
            UPDATE light_app_share_usage SET bytes=bytes+NEW.bytes-OLD.bytes WHERE ownerId IN ('', NEW.ownerId);
        END;
        CREATE TRIGGER IF NOT EXISTS light_function_delete AFTER DELETE ON light_project_functions BEGIN
            UPDATE light_app_share_usage SET bytes=bytes-OLD.bytes WHERE ownerId IN ('', OLD.ownerId);
            DELETE FROM light_app_share_usage WHERE ownerId=OLD.ownerId AND bytes=0;
        END;

        -- Light project sync usage (3)
        CREATE TRIGGER IF NOT EXISTS light_project_sync_insert AFTER INSERT ON light_project_sync BEGIN
            INSERT INTO light_app_share_usage VALUES (NEW.ownerId, NEW.bytes, 0), ('', NEW.bytes, 0)
                ON CONFLICT(ownerId) DO UPDATE SET bytes=bytes+NEW.bytes;
        END;
        CREATE TRIGGER IF NOT EXISTS light_project_sync_update AFTER UPDATE OF bytes ON light_project_sync BEGIN
            UPDATE light_app_share_usage SET bytes=bytes+NEW.bytes-OLD.bytes WHERE ownerId IN ('', NEW.ownerId);
        END;
        CREATE TRIGGER IF NOT EXISTS light_project_sync_delete AFTER DELETE ON light_project_sync BEGIN
            UPDATE light_app_share_usage SET bytes=bytes-OLD.bytes WHERE ownerId IN ('', OLD.ownerId);
            DELETE FROM light_app_share_usage WHERE ownerId=OLD.ownerId AND bytes=0;
        END;

        -- Light watches device triggers (2)
        CREATE TRIGGER IF NOT EXISTS light_watch_restrict AFTER UPDATE OF localOnly ON device_registrations
        WHEN NEW.localOnly=1 AND OLD.localOnly=0 BEGIN
            UPDATE light_watch_devices SET remoteGrant=NULL WHERE deviceId=NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS light_watch_disable AFTER UPDATE OF presence ON device_registrations
        WHEN NEW.presence='disabled' BEGIN
            DELETE FROM light_watch_devices WHERE deviceId=NEW.id;
        END;

        -- Permanent mobile push triggers (2, replacing Node's connection-local TEMP triggers)
        CREATE TRIGGER IF NOT EXISTS mobile_push_insert AFTER INSERT ON chat_messages
        WHEN NEW.status='sent' BEGIN
            INSERT INTO mobile_push_pending(registrationId, roomId, seq, due, expires)
                SELECT t.registrationId, NEW.conversationId, NEW.seq, unixepoch()*1000+3000, unixepoch()*1000+600000
                FROM chat_members m
                JOIN auth_session s ON s.userId=m.participantId
                JOIN mobile_push_targets t ON t.sessionId=s.id
                JOIN chat_rooms r ON r.id=m.roomId
                WHERE m.roomId=NEW.conversationId AND m.kind='human' AND m.endSeq IS NULL
                    AND m.participantId<>NEW.senderId AND r.kind<>'ops' AND r.closed=0
                    AND NEW.seq>=m.startSeq AND NEW.seq>m.readSeq
                    AND julianday(s.expiresAt)>julianday('now')
            ON CONFLICT(registrationId, roomId) DO UPDATE SET seq=excluded.seq, attempts=0,
                due=min(mobile_push_pending.due, excluded.due), expires=excluded.expires
                WHERE excluded.seq>mobile_push_pending.seq;
        END;
        CREATE TRIGGER IF NOT EXISTS mobile_push_finish AFTER UPDATE OF status ON chat_messages
        WHEN NEW.status='sent' BEGIN
            INSERT INTO mobile_push_pending(registrationId, roomId, seq, due, expires)
                SELECT t.registrationId, NEW.conversationId, NEW.seq, unixepoch()*1000+3000, unixepoch()*1000+600000
                FROM chat_members m
                JOIN auth_session s ON s.userId=m.participantId
                JOIN mobile_push_targets t ON t.sessionId=s.id
                JOIN chat_rooms r ON r.id=m.roomId
                WHERE m.roomId=NEW.conversationId AND m.kind='human' AND m.endSeq IS NULL
                    AND m.participantId<>NEW.senderId AND r.kind<>'ops' AND r.closed=0
                    AND NEW.seq>=m.startSeq AND NEW.seq>m.readSeq
                    AND julianday(s.expiresAt)>julianday('now')
            ON CONFLICT(registrationId, roomId) DO UPDATE SET seq=excluded.seq, attempts=0,
                due=min(mobile_push_pending.due, excluded.due), expires=excluded.expires
                WHERE excluded.seq>mobile_push_pending.seq;
        END;
        "#,
    )
}

/// 11 new unified DataSpace & Durable Job tables + 8 verified indexes.
fn create_dataspace_and_jobs_tables(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS app_packages (
            app_id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_releases (
            release_id TEXT PRIMARY KEY,
            app_id TEXT NOT NULL,
            version TEXT NOT NULL,
            sdk_version INTEGER NOT NULL DEFAULT 1,
            react_runtime_version TEXT,
            content_digest TEXT NOT NULL,
            manifest_json TEXT NOT NULL,
            html_bundle BLOB NOT NULL,
            source_json TEXT,
            size_bytes INTEGER NOT NULL,
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            revoked_at INTEGER
        );

        CREATE TABLE IF NOT EXISTS app_installations (
            installation_id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            app_id TEXT NOT NULL,
            release_id TEXT NOT NULL,
            space_id TEXT NOT NULL,
            mode TEXT NOT NULL DEFAULT 'local',
            pinned_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS data_spaces (
            space_id TEXT PRIMARY KEY,
            app_id TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            mode TEXT NOT NULL,
            title TEXT NOT NULL,
            head_seq INTEGER NOT NULL DEFAULT 0,
            min_retained_seq INTEGER NOT NULL DEFAULT 0,
            schema_version INTEGER NOT NULL DEFAULT 1,
            mergeable_fields_json TEXT NOT NULL DEFAULT '[]',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            deleted_at INTEGER
        );

        CREATE TABLE IF NOT EXISTS data_space_members (
            space_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            role TEXT NOT NULL,
            grant_id TEXT NOT NULL,
            subject_id TEXT,
            joined_seq INTEGER NOT NULL DEFAULT 0,
            invited_by TEXT,
            created_at INTEGER NOT NULL,
            revoked_at INTEGER,
            PRIMARY KEY(space_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS data_space_invites (
            invite_id TEXT PRIMARY KEY,
            space_id TEXT NOT NULL,
            role TEXT NOT NULL,
            subject_id TEXT,
            created_by TEXT NOT NULL,
            max_uses INTEGER NOT NULL DEFAULT 1,
            uses INTEGER NOT NULL DEFAULT 0,
            expires_at INTEGER NOT NULL,
            revoked_at INTEGER,
            created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_records (
            space_id TEXT NOT NULL,
            collection TEXT NOT NULL,
            record_id TEXT NOT NULL,
            subject_id TEXT,
            unique_key TEXT,
            revision INTEGER NOT NULL DEFAULT 1,
            body_json TEXT NOT NULL,
            updated_by TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            deleted_at INTEGER,
            PRIMARY KEY(space_id, collection, record_id)
        );
        CREATE INDEX IF NOT EXISTS idx_app_records_list_all
            ON app_records(space_id, collection, updated_at DESC, record_id DESC)
            WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_app_records_list_subject
            ON app_records(space_id, collection, subject_id, updated_at DESC, record_id DESC)
            WHERE deleted_at IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_app_records_unique_key
            ON app_records(space_id, collection, unique_key)
            WHERE deleted_at IS NULL AND unique_key IS NOT NULL;

        CREATE TABLE IF NOT EXISTS app_changes (
            space_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            collection TEXT NOT NULL,
            record_id TEXT NOT NULL,
            subject_id TEXT,
            op TEXT NOT NULL,
            revision INTEGER NOT NULL,
            actor_id TEXT NOT NULL,
            body_json TEXT,
            created_at INTEGER NOT NULL,
            PRIMARY KEY(space_id, seq)
        );
        CREATE INDEX IF NOT EXISTS idx_app_changes_subject_seq
            ON app_changes(space_id, subject_id, seq);

        CREATE TABLE IF NOT EXISTS app_op_receipts (
            space_id TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            grant_id TEXT NOT NULL,
            op_id TEXT NOT NULL,
            payload_hash TEXT NOT NULL,
            status INTEGER NOT NULL,
            result_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY(space_id, actor_id, grant_id, op_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_app_op_receipts_created
            ON app_op_receipts(space_id, actor_id, grant_id, created_at);

        CREATE TABLE IF NOT EXISTS app_abuse_reports (
            report_id TEXT PRIMARY KEY,
            release_id TEXT NOT NULL,
            reporter_id TEXT NOT NULL,
            reason TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'open',
            created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS durable_jobs (
            job_id TEXT PRIMARY KEY,
            space_id TEXT NOT NULL,
            account_id TEXT NOT NULL,
            action TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            trigger_kind TEXT NOT NULL,
            due_at INTEGER NOT NULL,
            state TEXT NOT NULL DEFAULT 'queued',
            attempt INTEGER NOT NULL DEFAULT 0,
            max_attempts INTEGER NOT NULL DEFAULT 5,
            lease_owner TEXT,
            lease_until INTEGER,
            fencing_token INTEGER NOT NULL DEFAULT 0,
            deadline_at INTEGER,
            idempotency_key TEXT NOT NULL,
            quota_reservation_id TEXT,
            result_json TEXT,
            last_error TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE(space_id, idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS idx_jobs_due_queued
            ON durable_jobs(due_at, job_id)
            WHERE state = 'queued';
        CREATE INDEX IF NOT EXISTS idx_jobs_leased_expiry
            ON durable_jobs(lease_until)
            WHERE state IN ('leased', 'running');
        CREATE INDEX IF NOT EXISTS idx_jobs_space_inflight
            ON durable_jobs(space_id)
            WHERE state IN ('leased', 'running');
        "#,
    )
}

/// 16 additive Business SaaS Core & CSCAP Approval Protocol tables (ADRs 0027 & 0028).
fn create_business_and_cscap_tables(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS business_teams (
            team_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
            revision INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS business_employees (
            employee_id TEXT PRIMARY KEY,
            account_id TEXT UNIQUE,
            name TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'staff',
            team_id TEXT REFERENCES business_teams(team_id) ON DELETE SET NULL,
            phone TEXT NOT NULL DEFAULT '',
            email TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'inactive', 'archived')),
            custom_json TEXT NOT NULL DEFAULT '{}',
            revision INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_business_employees_status_name
            ON business_employees(status, name);
        CREATE INDEX IF NOT EXISTS idx_business_employees_team
            ON business_employees(team_id) WHERE team_id IS NOT NULL;

        -- Strictly decoupled from LLM quota table `membership_users`; `account_id` is nullable.
        CREATE TABLE IF NOT EXISTS business_members (
            member_id TEXT PRIMARY KEY,
            account_id TEXT UNIQUE,
            name TEXT NOT NULL,
            phone TEXT NOT NULL DEFAULT '',
            email TEXT NOT NULL DEFAULT '',
            tier TEXT NOT NULL DEFAULT 'standard',
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'paused', 'expired', 'archived')),
            owner_employee_id TEXT REFERENCES business_employees(employee_id) ON DELETE SET NULL,
            expires_on TEXT,
            notes TEXT NOT NULL DEFAULT '',
            custom_json TEXT NOT NULL DEFAULT '{}',
            revision INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_business_members_status_name
            ON business_members(status, name);
        CREATE INDEX IF NOT EXISTS idx_business_members_owner
            ON business_members(owner_employee_id) WHERE owner_employee_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_business_members_tier_status
            ON business_members(tier, status);
        CREATE INDEX IF NOT EXISTS idx_business_members_phone
            ON business_members(phone) WHERE phone <> '';

        CREATE TABLE IF NOT EXISTS business_role_bindings (
            binding_id TEXT PRIMARY KEY,
            subject_kind TEXT NOT NULL CHECK(subject_kind IN ('user', 'employee')),
            subject_id TEXT NOT NULL,
            role TEXT NOT NULL,
            scope_type TEXT NOT NULL DEFAULT 'global',
            scope_id TEXT NOT NULL DEFAULT '',
            grant_epoch INTEGER NOT NULL DEFAULT 1,
            granted_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            revoked_at INTEGER,
            UNIQUE(subject_kind, subject_id, role, scope_type, scope_id)
        );
        CREATE INDEX IF NOT EXISTS idx_business_role_bindings_subject
            ON business_role_bindings(subject_kind, subject_id) WHERE revoked_at IS NULL;

        CREATE TABLE IF NOT EXISTS business_services (
            service_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            name_en TEXT NOT NULL DEFAULT '',
            module_key TEXT NOT NULL DEFAULT 'general',
            description TEXT NOT NULL DEFAULT '',
            unit_minutes INTEGER NOT NULL DEFAULT 60 CHECK(unit_minutes > 0),
            default_capacity INTEGER NOT NULL DEFAULT 1 CHECK(default_capacity > 0),
            price_cents INTEGER NOT NULL DEFAULT 0 CHECK(price_cents >= 0),
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
            universal_id TEXT,
            origin TEXT NOT NULL DEFAULT 'custom' CHECK(origin IN ('template', 'custom')),
            custom_json TEXT NOT NULL DEFAULT '{}',
            revision INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_business_services_status
            ON business_services(status, name);

        CREATE TABLE IF NOT EXISTS business_appointments (
            appointment_id TEXT PRIMARY KEY,
            service_id TEXT NOT NULL REFERENCES business_services(service_id),
            member_id TEXT NOT NULL REFERENCES business_members(member_id),
            coach_employee_id TEXT NOT NULL REFERENCES business_employees(employee_id),
            start_at INTEGER NOT NULL,
            end_at INTEGER NOT NULL,
            capacity INTEGER NOT NULL DEFAULT 1 CHECK(capacity > 0),
            seats_booked INTEGER NOT NULL DEFAULT 1 CHECK(seats_booked > 0),
            status TEXT NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled', 'completed', 'cancelled', 'no_show')),
            notes TEXT NOT NULL DEFAULT '',
            cancel_reason TEXT,
            revision INTEGER NOT NULL DEFAULT 1,
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            CHECK(end_at > start_at)
        );
        CREATE INDEX IF NOT EXISTS idx_business_appointments_coach_time
            ON business_appointments(coach_employee_id, start_at, end_at)
            WHERE status = 'scheduled';
        CREATE INDEX IF NOT EXISTS idx_business_appointments_member_time
            ON business_appointments(member_id, start_at, end_at)
            WHERE status = 'scheduled';
        CREATE INDEX IF NOT EXISTS idx_business_appointments_service_time
            ON business_appointments(service_id, start_at, end_at)
            WHERE status = 'scheduled';

        CREATE TABLE IF NOT EXISTS business_tasks (
            task_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'in_progress', 'completed', 'cancelled')),
            priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low', 'normal', 'high', 'urgent')),
            assignee_employee_id TEXT REFERENCES business_employees(employee_id) ON DELETE SET NULL,
            member_id TEXT REFERENCES business_members(member_id) ON DELETE SET NULL,
            due_at INTEGER,
            completed_at INTEGER,
            completed_by TEXT,
            revision INTEGER NOT NULL DEFAULT 1,
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_business_tasks_status_due
            ON business_tasks(status, due_at);
        CREATE INDEX IF NOT EXISTS idx_business_tasks_assignee
            ON business_tasks(assignee_employee_id, status) WHERE assignee_employee_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS business_definitions (
            definition_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            current_revision INTEGER NOT NULL DEFAULT 1,
            definition_json TEXT NOT NULL,
            updated_by TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS business_definition_revisions (
            definition_id TEXT NOT NULL REFERENCES business_definitions(definition_id) ON DELETE CASCADE,
            revision INTEGER NOT NULL,
            definition_json TEXT NOT NULL,
            digest TEXT NOT NULL,
            change_summary TEXT NOT NULL DEFAULT '',
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY(definition_id, revision)
        );

        CREATE TABLE IF NOT EXISTS business_template_installs (
            install_id TEXT PRIMARY KEY,
            template_id TEXT NOT NULL,
            template_version TEXT NOT NULL,
            definition_revision INTEGER NOT NULL,
            manifest_json TEXT NOT NULL,
            installed_by TEXT NOT NULL,
            installed_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_business_template_installs_template
            ON business_template_installs(template_id, installed_at DESC);

        CREATE TABLE IF NOT EXISTS approval_intents (
            approval_id TEXT PRIMARY KEY,
            instance_id TEXT NOT NULL,
            command_id TEXT NOT NULL,
            risk_tier TEXT NOT NULL CHECK(risk_tier IN ('R2', 'R3')),
            proposer_user_id TEXT NOT NULL,
            proposer_principal TEXT NOT NULL,
            approver_user_id TEXT,
            source TEXT NOT NULL DEFAULT 'api',
            idempotency_key TEXT,
            input_hash TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'consumed', 'cancelled', 'expired')),
            canonical_plan_json TEXT NOT NULL,
            plan_digest TEXT NOT NULL,
            base_state_spec_json TEXT NOT NULL,
            base_state_hash TEXT NOT NULL,
            preview_json TEXT NOT NULL,
            spoken_summary TEXT NOT NULL DEFAULT '',
            server_nonce_hash TEXT NOT NULL DEFAULT '',
            challenge_issued_at INTEGER,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            consumed_at INTEGER,
            consumed_by TEXT,
            cancelled_at INTEGER,
            cancelled_by TEXT,
            receipt_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_approval_intents_status_expires
            ON approval_intents(status, expires_at);
        CREATE INDEX IF NOT EXISTS idx_approval_intents_proposer
            ON approval_intents(proposer_user_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS auth_agent_tokens (
            token_id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
            label TEXT NOT NULL,
            token_prefix TEXT NOT NULL,
            token_hash TEXT NOT NULL UNIQUE,
            max_risk_tier TEXT NOT NULL DEFAULT 'R2_PROPOSE' CHECK(max_risk_tier IN ('R0', 'R1', 'R2_PROPOSE')),
            created_by_session_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            revoked_at INTEGER,
            last_used_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_auth_agent_tokens_user
            ON auth_agent_tokens(user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_auth_agent_tokens_hash
            ON auth_agent_tokens(token_hash) WHERE revoked_at IS NULL;

        CREATE TABLE IF NOT EXISTS auth_approval_keys (
            key_id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
            device_label TEXT NOT NULL,
            key_format TEXT NOT NULL DEFAULT 'spki_pem' CHECK(key_format IN ('spki_pem', 'sec1_hex', 'sec1_b64', 'spki_der_b64')),
            public_key_pem TEXT NOT NULL,
            public_key_sec1_hex TEXT NOT NULL,
            fingerprint_sha256 TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            revoked_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_auth_approval_keys_user
            ON auth_approval_keys(user_id) WHERE revoked_at IS NULL;

        CREATE TABLE IF NOT EXISTS business_audit_log (
            audit_id TEXT PRIMARY KEY,
            command_id TEXT NOT NULL,
            risk_tier TEXT NOT NULL,
            actor_user_id TEXT NOT NULL,
            principal_kind TEXT NOT NULL,
            source TEXT NOT NULL,
            approval_id TEXT,
            receipt_id TEXT,
            target_kind TEXT NOT NULL DEFAULT '',
            target_id TEXT NOT NULL DEFAULT '',
            summary TEXT NOT NULL DEFAULT '',
            diff_json TEXT NOT NULL DEFAULT '{}',
            status TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_business_audit_log_created
            ON business_audit_log(created_at DESC, audit_id DESC);
        CREATE INDEX IF NOT EXISTS idx_business_audit_log_actor
            ON business_audit_log(actor_user_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS command_receipts (
            receipt_id TEXT PRIMARY KEY,
            actor_user_id TEXT NOT NULL,
            command_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            payload_hash TEXT NOT NULL,
            approval_id TEXT,
            status TEXT NOT NULL,
            result_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            UNIQUE(actor_user_id, command_id, idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS idx_command_receipts_created
            ON command_receipts(created_at DESC);

        CREATE TABLE IF NOT EXISTS salami_rate_buckets (
            actor_id TEXT NOT NULL,
            origin_class TEXT NOT NULL,
            window_start INTEGER NOT NULL,
            write_count INTEGER NOT NULL DEFAULT 0,
            distinct_targets_json TEXT NOT NULL DEFAULT '{}',
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(actor_id, origin_class, window_start)
        ) WITHOUT ROWID;
        "#,
    )
}

/// 4 additive Phase 2 Zero-DDL projection & cycle-proof rules engine tables (ADR 0027).
fn create_business_definition_and_rules_tables(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS business_field_index (
            space_id TEXT NOT NULL,
            object_id TEXT NOT NULL,
            field_id TEXT NOT NULL,
            val_text TEXT,
            val_num REAL,
            record_id TEXT NOT NULL,
            subject_id TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(space_id, object_id, field_id, record_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_bfi_lookup
            ON business_field_index(space_id, object_id, field_id, val_text, updated_at DESC, record_id);
        CREATE INDEX IF NOT EXISTS idx_bfi_num
            ON business_field_index(space_id, object_id, field_id, val_num, updated_at DESC, record_id);

        CREATE TABLE IF NOT EXISTS business_record_links (
            space_id TEXT NOT NULL,
            src_object TEXT NOT NULL,
            src_id TEXT NOT NULL,
            field_id TEXT NOT NULL,
            dst_object TEXT NOT NULL,
            dst_id TEXT NOT NULL,
            on_delete TEXT NOT NULL DEFAULT 'restrict' CHECK(on_delete IN ('restrict', 'nullify', 'cascade_archive')),
            created_at INTEGER NOT NULL,
            PRIMARY KEY(space_id, src_object, src_id, field_id, dst_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_brl_target
            ON business_record_links(space_id, dst_object, dst_id, src_object, src_id);

        CREATE TABLE IF NOT EXISTS business_rules (
            rule_id TEXT PRIMARY KEY,
            definition_id TEXT NOT NULL DEFAULT 'workspace',
            object_id TEXT NOT NULL,
            name TEXT NOT NULL,
            event_kind TEXT NOT NULL CHECK(event_kind IN ('record.created', 'record.updated', 'record.archived', 'record.upserted', 'record.deleted')),
            watch_fields_json TEXT NOT NULL DEFAULT '[]',
            filter_ast_json TEXT NOT NULL DEFAULT '{}',
            action_command_id TEXT NOT NULL,
            action_template_json TEXT NOT NULL DEFAULT '{}',
            enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
            revision INTEGER NOT NULL DEFAULT 1,
            max_per_hour INTEGER NOT NULL DEFAULT 60 CHECK(max_per_hour > 0),
            cycle_trips INTEGER NOT NULL DEFAULT 0,
            paused_reason TEXT,
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_business_rules_object_enabled
            ON business_rules(object_id, enabled);

        CREATE TABLE IF NOT EXISTS business_rule_runs (
            run_key TEXT PRIMARY KEY,
            rule_id TEXT NOT NULL REFERENCES business_rules(rule_id) ON DELETE CASCADE,
            rule_revision INTEGER NOT NULL,
            event_id TEXT NOT NULL,
            record_id TEXT NOT NULL,
            depth INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL CHECK(status IN ('queued', 'executed', 'approval_created', 'skipped_disabled', 'skipped_cycle', 'skipped_rate_limit', 'failed')),
            job_id TEXT,
            error TEXT,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_business_rule_runs_rule_created
            ON business_rule_runs(rule_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_business_rule_runs_rule_record_created
            ON business_rule_runs(rule_id, record_id, created_at DESC);
        "#,
    )
}

/// 10 additive Phase 3A tables + 1 FTS5 virtual table (with 4 shadow tables) for
/// Unified File Catalogue, Enterprise Knowledge Base, and Authorized Analytics Datasets/Artifacts (ADRs 0029 & 0030).
fn create_file_catalogue_knowledge_and_analytics_tables(
    tx: &Transaction<'_>,
) -> rusqlite::Result<()> {
    tx.execute_batch(
        r#"
        -- Unified File Catalogue (preserving 100% legacy files_attachments compatibility)
        CREATE TABLE IF NOT EXISTS file_versions (
            version_id TEXT PRIMARY KEY,
            file_id TEXT NOT NULL,
            parent_version_id TEXT,
            blob_key TEXT NOT NULL,
            size_bytes INTEGER NOT NULL DEFAULT 0 CHECK(size_bytes >= 0),
            mime TEXT NOT NULL DEFAULT 'application/octet-stream',
            digest TEXT NOT NULL DEFAULT '',
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_file_versions_file
            ON file_versions(file_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS file_links (
            link_id TEXT PRIMARY KEY,
            file_id TEXT NOT NULL,
            version_id TEXT,
            follow_policy TEXT NOT NULL DEFAULT 'pinned' CHECK(follow_policy IN ('pinned', 'latest', 'published')),
            target_type TEXT NOT NULL,
            target_id TEXT NOT NULL,
            scope_kind TEXT NOT NULL DEFAULT 'private',
            subject_id TEXT,
            created_by TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'revoked')),
            created_at INTEGER NOT NULL,
            revoked_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_file_links_file
            ON file_links(file_id, status);
        CREATE INDEX IF NOT EXISTS idx_file_links_target
            ON file_links(target_type, target_id, status);

        CREATE TABLE IF NOT EXISTS file_derivatives (
            derivative_id TEXT PRIMARY KEY,
            version_id TEXT NOT NULL,
            source_digest TEXT NOT NULL DEFAULT '',
            processor_id TEXT NOT NULL,
            processor_version TEXT NOT NULL,
            options_hash TEXT NOT NULL DEFAULT '',
            output_kind TEXT NOT NULL,
            output_text TEXT,
            output_file_id TEXT,
            status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('pending', 'ready', 'failed')),
            error_code TEXT,
            created_at INTEGER NOT NULL,
            UNIQUE(version_id, processor_id, processor_version, options_hash, output_kind)
        );
        CREATE INDEX IF NOT EXISTS idx_file_derivatives_version
            ON file_derivatives(version_id, output_kind);

        -- Enterprise Knowledge Base (SQLite 3.55 FTS5 CJK-Bigram + contentless_delete=1)
        CREATE TABLE IF NOT EXISTS knowledge_spaces (
            kb_id TEXT PRIMARY KEY,
            space_id TEXT NOT NULL DEFAULT 'business_workspace',
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            default_visibility TEXT NOT NULL DEFAULT 'staff_published'
                CHECK(default_visibility IN ('member_published', 'staff_published', 'owner_private')),
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_knowledge_spaces_space
            ON knowledge_spaces(space_id, updated_at DESC);

        CREATE TABLE IF NOT EXISTS knowledge_folders (
            folder_id TEXT PRIMARY KEY,
            kb_id TEXT NOT NULL REFERENCES knowledge_spaces(kb_id) ON DELETE CASCADE,
            parent_id TEXT REFERENCES knowledge_folders(folder_id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_knowledge_folders_kb
            ON knowledge_folders(kb_id, parent_id, sort_order);

        CREATE TABLE IF NOT EXISTS knowledge_documents (
            doc_id TEXT PRIMARY KEY,
            kb_id TEXT NOT NULL REFERENCES knowledge_spaces(kb_id) ON DELETE CASCADE,
            folder_id TEXT REFERENCES knowledge_folders(folder_id) ON DELETE SET NULL,
            file_id TEXT NOT NULL,
            title TEXT NOT NULL,
            rel_path TEXT NOT NULL DEFAULT '',
            current_version_id TEXT NOT NULL,
            published_version_id TEXT,
            visibility_scope TEXT NOT NULL DEFAULT 'staff_published'
                CHECK(visibility_scope IN ('member_published', 'staff_published', 'owner_private')),
            status TEXT NOT NULL DEFAULT 'draft'
                CHECK(status IN ('draft', 'published', 'withdrawn')),
            tags_json TEXT NOT NULL DEFAULT '[]',
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_knowledge_documents_kb_status
            ON knowledge_documents(kb_id, status, visibility_scope, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_knowledge_documents_file
            ON knowledge_documents(file_id);

        CREATE TABLE IF NOT EXISTS kb_chunks (
            chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT NOT NULL REFERENCES knowledge_documents(doc_id) ON DELETE CASCADE,
            version_id TEXT NOT NULL,
            kb_id TEXT NOT NULL,
            visibility_scope TEXT NOT NULL
                CHECK(visibility_scope IN ('member_published', 'staff_published', 'owner_private')),
            heading_path TEXT NOT NULL DEFAULT '',
            page_num INTEGER,
            line_start INTEGER NOT NULL DEFAULT 1,
            line_end INTEGER NOT NULL DEFAULT 1,
            raw_text TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc_ver
            ON kb_chunks(doc_id, version_id, chunk_id);
        CREATE INDEX IF NOT EXISTS idx_kb_chunks_kb_vis
            ON kb_chunks(kb_id, visibility_scope, doc_id, version_id);

        CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
            title_norm,
            body_norm,
            codes,
            content='',
            contentless_delete=1,
            tokenize='unicode61 remove_diacritics 2'
        );

        -- Authorized Analytics Datasets & Typed Artifacts (ADR 0030)
        CREATE TABLE IF NOT EXISTS analytics_datasets (
            dataset_id TEXT PRIMARY KEY,
            actor_id TEXT NOT NULL,
            space_id TEXT NOT NULL DEFAULT 'business_workspace',
            source_spec_json TEXT NOT NULL,
            schema_json TEXT NOT NULL,
            as_of_ms INTEGER NOT NULL,
            row_count INTEGER NOT NULL CHECK(row_count >= 0),
            truncated INTEGER NOT NULL DEFAULT 0 CHECK(truncated IN (0, 1)),
            digest TEXT NOT NULL,
            format TEXT NOT NULL DEFAULT 'arrow-ipc-gzip',
            file_path TEXT NOT NULL,
            byte_size INTEGER NOT NULL CHECK(byte_size >= 0),
            grant_epoch INTEGER NOT NULL DEFAULT 0,
            expires_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_analytics_datasets_actor
            ON analytics_datasets(actor_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_analytics_datasets_expires
            ON analytics_datasets(expires_at);

        CREATE TABLE IF NOT EXISTS analytics_artifacts (
            artifact_id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1,
            actor_id TEXT NOT NULL,
            scope_kind TEXT NOT NULL DEFAULT 'private' CHECK(scope_kind IN ('private', 'space', 'enterprise')),
            scope_id TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL,
            spec_json TEXT NOT NULL,
            dataset_refs_json TEXT NOT NULL DEFAULT '[]',
            sql_text TEXT NOT NULL DEFAULT '',
            params_json TEXT NOT NULL DEFAULT '{}',
            result_digest TEXT NOT NULL DEFAULT '',
            as_of_ms INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_analytics_artifacts_actor
            ON analytics_artifacts(actor_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_analytics_artifacts_scope
            ON analytics_artifacts(scope_kind, scope_id, updated_at DESC);
        "#,
    )
}

/// 2 additive Business Agent Assistant persistence tables (sessions + messages).
fn create_business_assistant_tables(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS business_assistant_sessions (
            session_id TEXT PRIMARY KEY,
            actor_id TEXT NOT NULL,
            title TEXT NOT NULL,
            active_section TEXT NOT NULL DEFAULT 'overview',
            last_mode TEXT NOT NULL DEFAULT 'fallback',
            last_model TEXT NOT NULL DEFAULT 'vivian-local-agent',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bas_actor_updated
            ON business_assistant_sessions(actor_id, updated_at DESC);

        CREATE TABLE IF NOT EXISTS business_assistant_messages (
            message_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES business_assistant_sessions(session_id) ON DELETE CASCADE,
            role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
            content TEXT NOT NULL,
            thinking TEXT,
            mode TEXT NOT NULL DEFAULT 'fallback',
            model TEXT NOT NULL DEFAULT 'vivian-local-agent',
            tool_calls_json TEXT NOT NULL DEFAULT '[]',
            proposals_json TEXT NOT NULL DEFAULT '[]',
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bam_session_created
            ON business_assistant_messages(session_id, created_at ASC);
        "#,
    )
}

/// 2 additive resumable chunked upload session tables (Issue #8 M3/M4).
fn create_upload_session_tables(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS upload_sessions (
            session_id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            room_id TEXT,
            filename TEXT NOT NULL,
            declared_mime TEXT NOT NULL,
            total_bytes INTEGER NOT NULL,
            chunk_size INTEGER NOT NULL,
            total_chunks INTEGER NOT NULL,
            expected_sha256 TEXT,
            status TEXT NOT NULL DEFAULT 'open',
            file_id TEXT,
            version_id TEXT,
            expires_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_upload_sessions_owner_status
            ON upload_sessions(owner_id, status, expires_at);

        CREATE TABLE IF NOT EXISTS upload_session_chunks (
            session_id TEXT NOT NULL,
            chunk_index INTEGER NOT NULL,
            size_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            staged_path TEXT NOT NULL,
            uploaded_at INTEGER NOT NULL,
            PRIMARY KEY (session_id, chunk_index)
        );
        CREATE INDEX IF NOT EXISTS idx_upload_chunks_session
            ON upload_session_chunks(session_id);
        "#,
    )
}
