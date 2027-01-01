use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    ops::Range,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use axum::http::StatusCode;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{CORRUPT, Caller, MAX_BYTES, MIB, MISSING, Result, TIMEOUT, formats};
use crate::ApiError;

const HOUR: i64 = 3600000;
const LIFETIME: i64 = 30 * 24 * HOUR;
pub(super) const RETRY: i64 = 5 * 60000;

pub(super) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Serialize, PartialEq)]
pub(super) struct Attachment {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: usize,
}

pub(super) struct Object {
    pub attachment: Attachment,
    pub digest: String,
    local: bool,
    backup: bool,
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

pub(super) fn authorize(caller: &Caller, id: &str) -> Result<Object> {
    let user = &caller.session.user_id;
    let (file, refresh_due) = caller.transaction(TransactionBehavior::Deferred, |tx| {
        let (file, owner, due) = tx.query_row(
            "SELECT name, mime, size, digest, storage='local', length(data)=size, owner_id, due_at
             FROM files_attachments WHERE id=? AND state='ready' AND storage IN ('local','sqlite')",
            [id],
            |row| {
                let file = Object {
                    attachment: Attachment {
                        id: id.into(),
                        name: row.get(0)?,
                        mime: row.get(1)?,
                        size: row.get::<_, u32>(2)? as usize,
                    },
                    digest: row.get(3)?,
                    local: row.get(4)?,
                    backup: row.get(5)?,
                };
                Ok((file, row.get::<_, String>(6)?, row.get::<_, Option<i64>>(7)?))
            },
        ).optional()?.ok_or(MISSING)?;
        let mut refresh_due = None;
        if owner != *user {
            if !shared(tx, caller, id, &owner)? {
                return Err(MISSING.into());
            }
        } else if file.local && due.is_some_and(|at| at < now() + LIFETIME - HOUR) {
            refresh_due = due;
        }
        if !(1..=MAX_BYTES).contains(&file.attachment.size) {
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

pub(super) fn original(db: &Connection, id: &str) -> Result<Vec<u8>> {
    db.query_row(
        "SELECT data FROM files_attachments WHERE id=? AND state='ready' AND storage IN ('local','sqlite')
           AND size BETWEEN 1 AND ? AND length(data)=size",
        params![id, MAX_BYTES as i64], |row| row.get(0),
    ).map_err(Into::into)
}

fn local_bytes(
    path: &Path,
    size: usize,
    checksum: &str,
    range: Option<Range<usize>>,
    head: bool,
) -> Result<Vec<u8>> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(CORRUPT.into());
    }
    let mut file = File::open(path)?;
    if file.metadata()?.len() != size as u64 {
        return Err(CORRUPT.into());
    }
    if head {
        return Ok(Vec::new());
    }
    let full = range.is_none();
    let span = range.unwrap_or(0..size);
    if span.start != 0 {
        file.seek(SeekFrom::Start(span.start as u64))?;
    }
    let mut bytes = vec![0; span.len()];
    file.read_exact(&mut bytes)?;
    if full {
        verify(&bytes, checksum)?
    }
    Ok(bytes)
}

impl Object {
    pub fn read(
        &self,
        root: &Path,
        caller: &Caller,
        range: Option<Range<usize>>,
        head: bool,
    ) -> Result<Vec<u8>> {
        let file = &self.attachment;
        if self.local {
            let path = object_path(root, &file.id)?;
            let result = local_bytes(&path, file.size, &self.digest, range.clone(), head);
            if result.is_ok() || !self.backup {
                return result;
            }
        }
        if !self.backup {
            return Err(CORRUPT.into());
        }
        if head {
            return Ok(Vec::new());
        }
        let data = {
            let db = caller.state.read_connection()?;
            original(&db, &file.id)?
        };
        if data.len() != file.size {
            return Err(CORRUPT.into());
        }
        verify(&data, &self.digest)?;
        Ok(match range {
            Some(span) => data[span].to_vec(),
            None => data,
        })
    }
}

pub(super) fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

// Use a fresh .part name even for migration retries after an interrupted copy.
pub(super) fn put(root: &Path, id: &str, data: &[u8], checksum: &str) -> Result<()> {
    let path = object_path(root, id)?;
    let staging = root
        .join(".staging")
        .join(format!("{}.part", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.create_new(true).write(true).open(&staging)?;
    let write = || -> Result<()> {
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        local_bytes(&staging, data.len(), checksum, None, false)?;
        fs::rename(&staging, path)?;
        Ok(())
    };
    let result = write();
    if result.is_err() {
        let _ = remove(&staging);
    }
    result
}

pub(super) fn save(
    root: &Path,
    caller: &Caller,
    name: String,
    data: &[u8],
    cancelled: impl Fn() -> bool,
) -> Result<Attachment> {
    let mime = formats::detect(&name, data)?;
    let id = Uuid::new_v4().to_string();
    let size = data.len();
    let checksum = digest(data);
    let owner = &caller.session.user_id;
    caller.transaction(TransactionBehavior::Immediate, |tx| {
        if cancelled() { return Err(TIMEOUT.into()) }
        let created = now();
        let reserved = tx.execute(
            "INSERT INTO files_attachments (id,owner_id,name,mime,size,data,created_at,storage,digest,state,due_at)
             SELECT ?1,?2,?3,?4,?5,X'',?6,'local',?7,'writing',?8
             WHERE (SELECT coalesce(sum(size),0) FROM files_attachments WHERE owner_id=?2) + ?5 <= ?9",
            params![id, owner, name, mime, size as i64, created, checksum, created + RETRY, (256 * MIB) as i64],
        )?;
        if reserved == 0 {
            return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "附件存储空间已满，每个账号最多 256 MiB。").into());
        }
        Ok(())
    })?;
    let published = put(root, &id, data, &checksum).and_then(|()| {
        caller.transaction(TransactionBehavior::Immediate, |tx| {
            if cancelled() {
                return Err(TIMEOUT.into());
            }
            if tx.execute(
                "UPDATE files_attachments SET state='ready', due_at=?
                 WHERE id=? AND owner_id=? AND state='writing' AND storage='local'",
                params![now() + LIFETIME, id, owner],
            )? != 1
            {
                return Err(CORRUPT.into());
            }
            Ok(())
        })
    });
    if let Err(error) = published {
        // The reservation remains due for recovery if the cleanup itself is interrupted.
        let _ = super::maintenance::discard_write(root, caller.state.db.writer(), &id);
        return Err(error);
    }
    Ok(Attachment {
        id,
        name,
        mime: mime.into(),
        size,
    })
}
