use std::{
    error::Error as StdError,
    fs, io,
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

use axum::body::Bytes;
use futures_util::stream;
use rusqlite::{Connection, TransactionBehavior, params};
use tokio::{task::spawn_blocking, time::sleep};

use super::{
    CORRUPT, Result,
    storage::{RETRY, digest, now, original},
    storage_port::{ByteStream, StoragePort},
};
use crate::{INTERNAL_ERROR, Snapshot};

type Database = Mutex<Connection>;
const HOUR: Duration = Duration::from_secs(3600);

fn connection(db: &Database) -> Result<MutexGuard<'_, Connection>> {
    db.lock().map_err(|_| CORRUPT.into())
}

// Unified background maintenance/GC and legacy SQLite BLOB migration for BOTH Local FS and S3.
pub(crate) fn start_with_storage(
    state: &Snapshot,
    storage: Arc<dyn StoragePort>,
) -> std::result::Result<(), Box<dyn StdError>> {
    let mut dirs = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dirs.mode(0o700);
    }
    dirs.recursive(true).create(storage.staging_dir())?;
    install(&mut *connection(state.db.writer())?)?;
    let weak = Arc::downgrade(state.db.writer());
    tokio::spawn(async move {
        let mut next_sweep = Instant::now();
        while let Some(db) = weak.upgrade() {
            let sweep = Instant::now() >= next_sweep;
            if sweep {
                next_sweep = Instant::now() + HOUR;
                let staging = storage.staging_dir().to_path_buf();
                let _ = spawn_blocking(move || clean_staging(&staging)).await;
            }
            let result = maintain(&db, &storage).await;
            let wait = match result {
                Ok(true) => Duration::from_millis(100),
                Ok(false) => Duration::from_secs(60),
                Err(_) => {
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

fn valid_part_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn clean_staging(staging_dir: &Path) {
    let Ok(entries) = fs::read_dir(staging_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".part")) else {
            continue;
        };
        if !valid_part_id(id) {
            continue;
        }
        let modified = entry.metadata().and_then(|info| info.modified());
        if modified.is_ok_and(|at| at.elapsed().is_ok_and(|age| age > HOUR)) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

async fn maintain(db: &Arc<Database>, storage: &Arc<dyn StoragePort>) -> Result<bool> {
    let storage_key = storage.storage_key().to_owned();
    let batch = {
        let db_c = db.clone();
        let key_c = storage_key.clone();
        spawn_blocking(move || -> Result<Vec<(String, String, String, String)>> {
            let conn = connection(&db_c)?;
            let mut query = conn.prepare(
                "SELECT id, storage, state, digest FROM files_attachments
                 WHERE due_at<=?1 AND (storage=?2 OR (storage='sqlite' AND state='ready'))
                 ORDER BY due_at LIMIT 16",
            )?;
            let rows = query
                .query_map(params![now(), key_c], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
        .await
        .map_err(|_| INTERNAL_ERROR)??
    };
    for (id, row_storage, state, checksum) in &batch {
        let result = if row_storage == "sqlite" {
            migrate(db, storage, id, checksum).await
        } else {
            discard(storage, db, id, state, now()).await
        };
        if result.is_err() {
            let db_c = db.clone();
            let id_c = id.clone();
            let storage_c = row_storage.clone();
            spawn_blocking(move || -> Result<()> {
                connection(&db_c)?.execute(
                    "UPDATE files_attachments SET due_at=?1 WHERE id=?2 AND storage=?3 AND due_at<=?4",
                    params![now() + RETRY, id_c, storage_c, now()],
                )?;
                Ok(())
            })
            .await
            .map_err(|_| INTERNAL_ERROR)??;
            eprintln!("Attachment maintenance deferred");
        }
    }
    Ok(batch.len() == 16)
}

async fn migrate(
    db: &Arc<Database>,
    storage: &Arc<dyn StoragePort>,
    id: &str,
    checksum: &str,
) -> Result<()> {
    let storage_key = storage.storage_key().to_owned();
    let bytes = {
        let db_c = db.clone();
        let id_c = id.to_owned();
        let key_c = storage_key.clone();
        spawn_blocking(move || -> Result<Vec<u8>> { original(&*connection(&db_c)?, &id_c, &key_c) })
            .await
            .map_err(|_| INTERNAL_ERROR)??
    };
    let hash = digest(&bytes);
    if !checksum.is_empty() && checksum != hash {
        return Err(CORRUPT.into());
    }
    let body: ByteStream = Box::pin(stream::once(async move {
        Ok::<Bytes, io::Error>(Bytes::from(bytes))
    }));
    let mut staged = storage.stage_from_stream(body).await?;
    if staged.digest != hash {
        return Err(CORRUPT.into());
    }
    storage.put_staged(id, &mut staged).await?;

    // The original BLOB remains a recovery copy for both readers.
    let db_c = db.clone();
    let id_c = id.to_owned();
    let checksum_c = checksum.to_owned();
    spawn_blocking(move || -> Result<()> {
        connection(&db_c)?.execute(
            "UPDATE files_attachments SET storage=?1, digest=?2, due_at=NULL
             WHERE id=?3 AND storage='sqlite' AND state='ready' AND digest=?4",
            params![storage_key, hash, id_c, checksum_c],
        )?;
        Ok(())
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(())
}

pub(super) async fn discard_write(
    storage: &Arc<dyn StoragePort>,
    db: &Arc<Database>,
    id: &str,
) -> Result<()> {
    discard(storage, db, id, "writing", i64::MAX).await
}

async fn discard(
    storage: &Arc<dyn StoragePort>,
    db: &Arc<Database>,
    id: &str,
    state: &str,
    cutoff: i64,
) -> Result<()> {
    let storage_key = storage.storage_key().to_owned();
    let should_delete = {
        let db_c = db.clone();
        let id_c = id.to_owned();
        let state_c = state.to_owned();
        let key_c = storage_key.clone();
        spawn_blocking(move || -> Result<bool> {
            // Check lease renewals and message pins inside the same transaction as the tombstone.
            let mut conn = connection(&db_c)?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if state_c == "ready"
                && tx.table_exists(None, "attachment_access")?
                && tx
                    .prepare("SELECT 1 FROM attachment_access WHERE attachment_id=?")?
                    .exists([&id_c])?
            {
                tx.execute(
                    "UPDATE files_attachments SET due_at=NULL WHERE id=?1 AND storage=?2 AND state='ready'",
                    params![id_c, key_c],
                )?;
                tx.commit()?;
                return Ok(false);
            }
            let changed = tx.execute(
                "UPDATE files_attachments SET state='deleting', generation=NULL, due_at=?1
                 WHERE id=?2 AND storage=?3 AND state=?4 AND due_at<=?5",
                params![now() + RETRY, id_c, key_c, state_c, cutoff],
            )?;
            tx.commit()?;
            Ok(changed > 0)
        })
        .await
        .map_err(|_| INTERNAL_ERROR)??
    };
    if !should_delete {
        return Ok(());
    }
    storage.delete(id).await?;
    let db_c = db.clone();
    let id_c = id.to_owned();
    spawn_blocking(move || -> Result<()> {
        connection(&db_c)?.execute(
            "DELETE FROM files_attachments WHERE id=?1 AND state='deleting' AND storage=?2",
            params![id_c, storage_key],
        )?;
        Ok(())
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(())
}

#[tokio::test]
async fn retries_old_blob_after_an_interrupted_migration() {
    use super::storage_port::LocalFsStorage;

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    fs::create_dir(root.join(".staging")).unwrap();
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE files_attachments (
            id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
            size INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL, generation TEXT UNIQUE
         );
         INSERT INTO files_attachments VALUES ('old','owner','note.txt','text/plain',3,X'616263',1,NULL);",
    )
    .unwrap();
    install(&mut db).unwrap();
    install(&mut db).unwrap();
    let db = Arc::new(Mutex::new(db));
    let storage: Arc<dyn StoragePort> = Arc::new(LocalFsStorage::new(root.clone()));

    let destination = root.join("old");
    fs::create_dir(&destination).unwrap();
    maintain(&db, &storage).await.unwrap();
    {
        let conn = db.lock().unwrap();
        assert_eq!(original(&conn, "old", "local").unwrap(), b"abc");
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
    maintain(&db, &storage).await.unwrap();
    assert_eq!(fs::read(destination).unwrap(), b"abc");
    let conn = db.lock().unwrap();
    assert_eq!(original(&conn, "old", "local").unwrap(), b"abc");
    assert!(
        conn.prepare(
            "SELECT 1 FROM files_attachments WHERE storage='local' AND digest=? AND due_at IS NULL"
        )
        .unwrap()
        .exists([digest(b"abc")])
        .unwrap()
    );
}

#[tokio::test]
async fn maintenance_migrates_sqlite_blob_and_gcs_expired_object_in_s3_mode() {
    use axum::{
        Router,
        body::{Body, Bytes},
        extract::{Path as AxumPath, State},
        http::StatusCode,
        response::Response,
        routing::put,
    };
    use std::collections::HashMap;
    use tokio::net::TcpListener;

    use super::storage_port::S3Storage;
    use crate::s3::{S3Client, S3Config};

    type Store = Arc<Mutex<HashMap<String, Vec<u8>>>>;
    let objects: Store = Arc::new(Mutex::new(HashMap::new()));
    let mock = Router::new()
        .route(
            "/{bucket}/{*key}",
            put(
                |State(store): State<Store>,
                 AxumPath((bucket, key)): AxumPath<(String, String)>,
                 body: Bytes| async move {
                    store
                        .lock()
                        .unwrap()
                        .insert(format!("{bucket}/{key}"), body.to_vec());
                    Response::builder()
                        .status(StatusCode::OK)
                        .body(Body::empty())
                        .unwrap()
                },
            )
            .delete(
                |State(store): State<Store>,
                 AxumPath((bucket, key)): AxumPath<(String, String)>| async move {
                    store.lock().unwrap().remove(&format!("{bucket}/{key}"));
                    Response::builder()
                        .status(StatusCode::NO_CONTENT)
                        .body(Body::empty())
                        .unwrap()
                },
            ),
        )
        .with_state(objects.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, mock).await;
    });

    let client = S3Client::new(S3Config {
        endpoint: format!("http://{addr}"),
        bucket: "gc-bucket".into(),
        region: "auto".into(),
        access_key_id: "ak".into(),
        secret_access_key: "sk".into(),
    })
    .unwrap();
    let storage_key = client.storage_key().to_owned();
    let dir = tempfile::tempdir().unwrap();
    let storage: Arc<dyn StoragePort> = Arc::new(S3Storage::new(client, dir.path().to_path_buf()));

    let mut db = Connection::open_in_memory().unwrap();
    install(&mut db).unwrap();
    // 1. Legacy SQLite BLOB due for migration to S3
    db.execute(
        "INSERT INTO files_attachments(id,owner_id,name,mime,size,data,created_at,storage,digest,state,due_at)
         VALUES('mig-1','u1','a.txt','text/plain',5,X'68656C6C6F',1,'sqlite','', 'ready', 0)",
        [],
    )
    .unwrap();
    // 2. Expired S3 attachment due for GC deletion
    objects
        .lock()
        .unwrap()
        .insert("gc-bucket/attachments/exp-1".into(), b"stale".to_vec());
    db.execute(
        "INSERT INTO files_attachments(id,owner_id,name,mime,size,data,created_at,storage,digest,state,due_at)
         VALUES('exp-1','u1','b.txt','text/plain',5,X'',1,?1,?2,'ready',1)",
        params![storage_key, digest(b"stale")],
    )
    .unwrap();

    let db = Arc::new(Mutex::new(db));
    maintain(&db, &storage).await.unwrap();

    // Verify mig-1 was migrated to S3 and exp-1 was deleted from both S3 and SQLite!
    assert_eq!(
        objects
            .lock()
            .unwrap()
            .get("gc-bucket/attachments/mig-1")
            .map(Vec::as_slice),
        Some(b"hello".as_slice())
    );
    assert!(
        !objects
            .lock()
            .unwrap()
            .contains_key("gc-bucket/attachments/exp-1")
    );

    let conn = db.lock().unwrap();
    let mig_storage: String = conn
        .query_row(
            "SELECT storage FROM files_attachments WHERE id='mig-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(mig_storage, storage_key);
    let exp_exists: bool = conn
        .prepare("SELECT 1 FROM files_attachments WHERE id='exp-1'")
        .unwrap()
        .exists([])
        .unwrap();
    assert!(!exp_exists);
}
