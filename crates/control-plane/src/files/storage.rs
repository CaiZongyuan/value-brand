use std::{
    io,
    ops::Range,
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{body::Bytes, http::StatusCode};
use futures_util::stream;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::task::spawn_blocking;
use uuid::Uuid;

use super::{
    CORRUPT, Caller, MAX_BYTES, MIB, MISSING, Result,
    storage_port::{ByteStream, STREAM_CHUNK_SIZE, StoragePort},
    transfer::StagedUpload,
};
use crate::{ApiError, INTERNAL_ERROR};

const HOUR: i64 = 3600000;
const LIFETIME: i64 = 30 * 24 * HOUR;
pub(super) const RETRY: i64 = 5 * 60000;

pub(super) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Clone, Serialize, PartialEq, Eq)]
pub(super) struct Attachment {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
}

#[derive(Clone)]
pub(super) struct Object {
    pub attachment: Attachment,
    pub digest: String,
    pub storage: String,
    pub backup: bool,
}

// Grants have no message ID, so a stale grant must also match a message in this membership.
fn shared(db: &Connection, caller: &Caller, id: &str, owner: &str) -> Result<bool> {
    if !db.table_exists(None, "attachment_access")? {
        return Ok(false);
    }
    let mut query = db.prepare_cached(
        "SELECT 1 FROM attachment_access a
         JOIN chat_rooms r ON r.id=a.room_id AND r.closed=0
         JOIN chat_members c ON c.roomId=r.id AND c.participantId=a.user_id
             AND c.kind='human' AND c.endSeq IS NULL
         JOIN chat_messages m ON m.conversationId=r.id AND m.seq BETWEEN c.startSeq AND r.lastSeq
             AND m.senderId=?3 AND m.status='sent'
         WHERE a.attachment_id=?1 AND a.user_id=?2
           AND (r.kind<>'ops' OR (?4 AND r.ownerId=?2 AND EXISTS
               (SELECT 1 FROM auth_user WHERE id=?2 AND role='admin')))
           AND EXISTS (SELECT 1 FROM json_each(m.attachments) ref
               WHERE ref.type='object' AND ref.value->>'id'=?1)",
    )?;
    Ok(query.exists(params![
        id,
        caller.session.user_id,
        owner,
        caller.state.community
    ])?)
}

pub(super) fn authorize(caller: &Caller, id: &str, storage_key: &str) -> Result<Object> {
    let user = &caller.session.user_id;
    let (file, refresh_due) = caller.transaction(TransactionBehavior::Deferred, |tx| {
        let (file, owner, due) = tx
            .query_row(
                "SELECT name, mime, size, digest, storage, length(data)=size, owner_id, due_at
                 FROM files_attachments WHERE id=?1 AND state='ready'
                   AND (storage=?2 OR storage='sqlite')",
                params![id, storage_key],
                |row| {
                    let raw_size: i64 = row.get(2)?;
                    let size = u64::try_from(raw_size).unwrap_or(0);
                    let file = Object {
                        attachment: Attachment {
                            id: id.into(),
                            name: row.get(0)?,
                            mime: row.get(1)?,
                            size,
                        },
                        digest: row.get(3)?,
                        storage: row.get(4)?,
                        backup: row.get(5)?,
                    };
                    Ok((
                        file,
                        row.get::<_, String>(6)?,
                        row.get::<_, Option<i64>>(7)?,
                    ))
                },
            )
            .optional()?
            .ok_or(MISSING)?;
        let mut refresh_due = None;
        if owner != *user {
            if !shared(tx, caller, id, &owner)? {
                return Err(MISSING.into());
            }
        } else if file.storage != "sqlite" && due.is_some_and(|at| at < now() + LIFETIME - HOUR) {
            refresh_due = due;
        }
        if !(1..=MAX_BYTES as u64).contains(&file.attachment.size) {
            return Err(CORRUPT.into());
        }
        Ok((file, refresh_due))
    })?;
    if let Some(due) = refresh_due {
        caller.transaction(TransactionBehavior::Immediate, |tx| {
            tx.execute(
                "UPDATE files_attachments SET due_at=? WHERE id=? AND due_at=? AND state='ready'",
                params![now() + LIFETIME, id, due],
            )?;
            Ok(())
        })?;
    }
    Ok(file)
}

pub(super) fn object_path(root: &Path, id: &str) -> Result<PathBuf> {
    if !(1..=128).contains(&id.len())
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(CORRUPT.into());
    }
    Ok(root.join(id))
}

pub(super) fn digest(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn verify(data: &[u8], checksum: &str) -> Result<()> {
    if !checksum.is_empty() && digest(data) != checksum {
        return Err(CORRUPT.into());
    }
    Ok(())
}

pub(super) fn original(db: &Connection, id: &str, storage_key: &str) -> Result<Vec<u8>> {
    db.query_row(
        "SELECT data FROM files_attachments
         WHERE id=?1 AND state='ready' AND (storage=?2 OR storage='sqlite')
           AND size BETWEEN 1 AND ?3 AND length(data)=size",
        params![id, storage_key, MAX_BYTES as i64],
        |row| row.get(0),
    )
    .map_err(Into::into)
}

fn bytes_to_chunked_stream(data: Vec<u8>) -> ByteStream {
    let mut offset = 0usize;
    let total = data.len();
    let bytes = Bytes::from(data);
    let mut chunks = Vec::with_capacity(total.div_ceil(STREAM_CHUNK_SIZE).max(1));
    while offset < total {
        let end = (offset + STREAM_CHUNK_SIZE).min(total);
        chunks.push(Ok::<Bytes, io::Error>(bytes.slice(offset..end)));
        offset = end;
    }
    Box::pin(stream::iter(chunks))
}

async fn read_sqlite_backup_stream(
    caller: &Caller,
    storage_key: &str,
    id: &str,
    size: u64,
    checksum: &str,
    range: Option<Range<u64>>,
    head: bool,
) -> Result<Option<ByteStream>> {
    if head {
        return Ok(None);
    }
    let state = caller.state.clone();
    let storage_key = storage_key.to_owned();
    let id = id.to_owned();
    let checksum = checksum.to_owned();
    let data = spawn_blocking(move || -> Result<Vec<u8>> {
        let db = state.read_connection()?;
        let data = original(&db, &id, &storage_key)?;
        if data.len() as u64 != size {
            return Err(CORRUPT.into());
        }
        verify(&data, &checksum)?;
        Ok(match range {
            Some(span) => {
                let start = usize::try_from(span.start).map_err(|_| CORRUPT)?;
                let end = usize::try_from(span.end).map_err(|_| CORRUPT)?;
                data.get(start..end).ok_or(CORRUPT)?.to_vec()
            }
            None => data,
        })
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Some(bytes_to_chunked_stream(data)))
}

/// Open a bounded streaming read (or `stat` for HEAD) via `StoragePort`, with seamless fallback
/// to legacy SQLite BLOBs when `object.storage == "sqlite"` or `object.backup` is present.
pub(super) async fn open_object_stream(
    storage: &Arc<dyn StoragePort>,
    caller: &Caller,
    object: &Object,
    range: Option<Range<u64>>,
    head: bool,
) -> Result<Option<ByteStream>> {
    let file = &object.attachment;
    if object.storage != "sqlite" {
        if head {
            match storage.stat(&file.id, file.size, &object.digest).await {
                Ok(_) => return Ok(None),
                Err(_) if object.backup => {}
                Err(err) => return Err(err),
            }
        } else {
            match storage
                .open_read_range(&file.id, file.size, &object.digest, range.clone())
                .await
            {
                Ok(stream) => return Ok(Some(stream)),
                Err(_) if object.backup => {}
                Err(err) => return Err(err),
            }
        }
    }
    if !object.backup {
        return Err(CORRUPT.into());
    }
    read_sqlite_backup_stream(
        caller,
        storage.storage_key(),
        &file.id,
        file.size,
        &object.digest,
        range,
        head,
    )
    .await
}

/// Publish a staged upload through `StoragePort` without full-RAM buffering or read-back.
pub(super) async fn save_staged(
    storage: &Arc<dyn StoragePort>,
    caller: &Caller,
    mut upload: StagedUpload,
) -> Result<Attachment> {
    let id = Uuid::new_v4().to_string();
    let size = upload.staged.size;
    let checksum = upload.staged.digest.clone();
    let storage_key = storage.storage_key().to_owned();
    let name = upload.name.clone();
    let mime = upload.mime;

    // Step 1: Reserve metadata & 256 MiB account quota atomically.
    {
        let caller_c = caller.clone();
        let id_c = id.clone();
        let name_c = name.clone();
        let checksum_c = checksum.clone();
        let storage_c = storage_key.clone();
        spawn_blocking(move || -> Result<()> {
            let owner = &caller_c.session.user_id;
            caller_c.transaction(TransactionBehavior::Immediate, |tx| {
                let created = now();
                let reserved = tx.execute(
                    "INSERT INTO files_attachments
                        (id,owner_id,name,mime,size,data,created_at,storage,digest,state,due_at)
                     SELECT ?1,?2,?3,?4,?5,X'',?6,?7,?8,'writing',?9
                     WHERE (SELECT coalesce(sum(size),0) FROM files_attachments WHERE owner_id=?2) + ?5 <= ?10",
                    params![
                        id_c,
                        owner,
                        name_c,
                        mime,
                        size as i64,
                        created,
                        storage_c,
                        checksum_c,
                        created + RETRY,
                        (256 * MIB) as i64
                    ],
                )?;
                if reserved == 0 {
                    return Err(ApiError(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "附件存储空间已满，每个账号最多 256 MiB。",
                    )
                    .into());
                }
                Ok(())
            })
        })
        .await
        .map_err(|_| INTERNAL_ERROR)??;
    }

    // Step 2: Publish staged file into backend storage (atomic rename on Local FS; streaming PUT on S3).
    if let Err(err) = storage.put_staged(&id, &mut upload.staged).await {
        let _ = super::maintenance::discard_write(storage, caller.state.db.writer(), &id).await;
        return Err(err);
    }

    // Step 3: Mark metadata ready while re-verifying active session.
    let caller_c = caller.clone();
    let id_c = id.clone();
    let storage_c = storage_key.clone();
    let publish = spawn_blocking(move || -> Result<()> {
        let owner = &caller_c.session.user_id;
        caller_c.transaction(TransactionBehavior::Immediate, |tx| {
            if tx.execute(
                "UPDATE files_attachments SET state='ready', due_at=?1
                 WHERE id=?2 AND owner_id=?3 AND state='writing' AND storage=?4",
                params![now() + LIFETIME, id_c, owner, storage_c],
            )? != 1
            {
                return Err(CORRUPT.into());
            }
            Ok(())
        })
    })
    .await
    .map_err(|_| INTERNAL_ERROR)?;

    if let Err(err) = publish {
        let _ = super::maintenance::discard_write(storage, caller.state.db.writer(), &id).await;
        return Err(err);
    }

    Ok(Attachment {
        id,
        name,
        mime: mime.into(),
        size,
    })
}
