use std::{
    error::Error as StdError,
    fs,
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

use rusqlite::{Connection, TransactionBehavior, params};
use tokio::{task::spawn_blocking, time::sleep};

use super::{
    CORRUPT, Result, local,
    storage::{RETRY, digest, now, object_path, original, put, remove},
};
use crate::Snapshot;

type Database = Mutex<Connection>;
const HOUR: Duration = Duration::from_secs(3600);

fn connection(db: &Database) -> Result<MutexGuard<'_, Connection>> {
    db.lock().map_err(|_| CORRUPT.into())
}

// Use the live connection, including when --serve is pointed at a renamed database.
pub(crate) fn start(state: &Snapshot, dir: &Path) -> std::result::Result<(), Box<dyn StdError>> {
    if !local() {
        return Ok(());
    }
    let root = dir.join("files");
    let mut dirs = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dirs.mode(0o700);
    }
    dirs.recursive(true).create(root.join(".staging"))?;
    install(&mut *connection(state.db.writer())?)?;
    let weak = Arc::downgrade(state.db.writer());
    tokio::spawn(async move {
        let mut next_sweep = Instant::now();
        while let Some(db) = weak.upgrade() {
            let root = root.clone();
            let sweep = Instant::now() >= next_sweep;
            if sweep {
                next_sweep = Instant::now() + HOUR;
            }
            let result = spawn_blocking(move || {
                if sweep {
                    clean_staging(&root);
                }
                maintain(&db, &root)
            })
            .await;
            let wait = match result {
                Ok(Ok(true)) => Duration::from_millis(100),
                Ok(Ok(false)) => Duration::from_secs(60),
                _ => {
                    eprintln!("Attachment maintenance deferred");
                    Duration::from_secs(60)
                }
            };
            sleep(wait).await;
        }
    });
    Ok(())
}

fn install(db: &mut Connection) -> rusqlite::Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS files_attachments (
           id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
           size INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL, generation TEXT UNIQUE
         );
         CREATE INDEX IF NOT EXISTS files_owner ON files_attachments(owner_id, size);",
    )?;
    if !tx
        .prepare("SELECT 1 FROM pragma_table_info('files_attachments') WHERE name='storage'")?
        .exists([])?
    {
        tx.execute_batch(
            "ALTER TABLE files_attachments ADD COLUMN storage TEXT NOT NULL DEFAULT 'sqlite';
             ALTER TABLE files_attachments ADD COLUMN digest TEXT NOT NULL DEFAULT '';
             ALTER TABLE files_attachments ADD COLUMN state TEXT NOT NULL DEFAULT 'ready';
             ALTER TABLE files_attachments ADD COLUMN due_at INTEGER DEFAULT 0;
             CREATE INDEX files_due ON files_attachments(due_at) WHERE due_at IS NOT NULL;",
        )?;
    }
    tx.commit()
}

fn clean_staging(root: &Path) {
    let Ok(entries) = fs::read_dir(root.join(".staging")) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".part")) else {
            continue;
        };
        if object_path(root, id).is_err() {
            continue;
        }
        let modified = entry.metadata().and_then(|info| info.modified());
        if modified.is_ok_and(|at| at.elapsed().is_ok_and(|age| age > HOUR)) {
            let _ = remove(&entry.path());
        }
    }
}

fn maintain(db: &Database, root: &Path) -> Result<bool> {
    let batch = {
        let conn = connection(db)?;
        let mut query = conn.prepare(
            "SELECT id, storage, state, digest FROM files_attachments
             WHERE due_at<=? AND (storage='local' OR (storage='sqlite' AND state='ready'))
             ORDER BY due_at LIMIT 16",
        )?;
        query
            .query_map([now()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (id, storage, state, checksum) in &batch {
        let result = if storage == "sqlite" {
            migrate(db, root, id, checksum)
        } else {
            discard(root, db, id, state, now())
        };
        if result.is_err() {
            connection(db)?.execute(
                "UPDATE files_attachments SET due_at=? WHERE id=? AND storage=? AND due_at<=?",
                params![now() + RETRY, id, storage, now()],
            )?;
            eprintln!("Attachment maintenance deferred");
        }
    }
    Ok(batch.len() == 16)
}

fn migrate(db: &Database, root: &Path, id: &str, checksum: &str) -> Result<()> {
    let bytes = original(&*connection(db)?, id)?;
    let hash = digest(&bytes);
    if !checksum.is_empty() && checksum != hash {
        return Err(CORRUPT.into());
    }
    put(root, id, &bytes, &hash)?;
    // The original BLOB remains a recovery copy for both readers.
    connection(db)?.execute(
        "UPDATE files_attachments SET storage='local', digest=?, due_at=NULL
         WHERE id=? AND storage='sqlite' AND state='ready' AND digest=?",
        params![hash, id, checksum],
    )?;
    Ok(())
}

pub(super) fn discard_write(root: &Path, db: &Database, id: &str) -> Result<()> {
    discard(root, db, id, "writing", i64::MAX)
}

fn discard(root: &Path, db: &Database, id: &str, state: &str, cutoff: i64) -> Result<()> {
    let path = object_path(root, id)?;
    {
        // Check lease renewals and message pins inside the same transaction as the tombstone.
        let mut conn = connection(db)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if state == "ready"
            && tx.table_exists(None, "attachment_access")?
            && tx
                .prepare("SELECT 1 FROM attachment_access WHERE attachment_id=?")?
                .exists([id])?
        {
            tx.execute("UPDATE files_attachments SET due_at=NULL WHERE id=? AND storage='local' AND state='ready'", [id])?;
            tx.commit()?;
            return Ok(());
        }
        let changed = tx.execute(
            "UPDATE files_attachments SET state='deleting', generation=NULL, due_at=?
             WHERE id=? AND storage='local' AND state=? AND due_at<=?",
            params![now() + RETRY, id, state, cutoff],
        )?;
        tx.commit()?;
        if changed == 0 {
            return Ok(());
        }
    }
    remove(&path)?;
    connection(db)?.execute(
        "DELETE FROM files_attachments WHERE id=? AND state='deleting' AND storage='local'",
        [id],
    )?;
    Ok(())
}

#[test]
fn retries_old_blob_after_an_interrupted_migration() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join(".staging")).unwrap();
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE files_attachments (
            id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
            size INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL, generation TEXT UNIQUE
         );
         INSERT INTO files_attachments VALUES ('old','owner','note.txt','text/plain',3,X'616263',1,NULL);",
    ).unwrap();
    install(&mut db).unwrap();
    install(&mut db).unwrap();
    let db = Mutex::new(db);
    let destination = root.join("old");
    fs::create_dir(&destination).unwrap();
    maintain(&db, root).unwrap();
    {
        let conn = db.lock().unwrap();
        assert_eq!(original(&conn, "old").unwrap(), b"abc");
        assert!(
            conn.prepare("SELECT 1 FROM files_attachments WHERE storage='sqlite' AND due_at>?")
                .unwrap()
                .exists([now()])
                .unwrap()
        );
        conn.execute("UPDATE files_attachments SET due_at=0", [])
            .unwrap();
    }
    fs::remove_dir(&destination).unwrap();
    maintain(&db, root).unwrap();
    assert_eq!(fs::read(destination).unwrap(), b"abc");
    let conn = db.lock().unwrap();
    assert_eq!(original(&conn, "old").unwrap(), b"abc");
    assert!(
        conn.prepare(
            "SELECT 1 FROM files_attachments WHERE storage='local' AND digest=? AND due_at IS NULL"
        )
        .unwrap()
        .exists([digest(b"abc")])
        .unwrap()
    );
}
