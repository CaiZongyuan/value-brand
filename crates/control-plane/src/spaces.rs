mod content;
mod http;
mod input;
mod members;
mod read;
#[cfg(test)]
#[path = "../tests/space_http/routes.rs"]
mod tests;

pub(crate) use http::routes;

use std::{
    error::Error,
    io::{self, BufRead, Write},
    path::Path,
    time::Duration,
};

use axum::http::StatusCode;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{Number, Value, json};

use crate::{ApiError, UNAUTHORIZED};

const INVALID: ApiError = ApiError(StatusCode::BAD_REQUEST, "空间请求参数有误");
const FORBIDDEN: ApiError = ApiError(StatusCode::FORBIDDEN, "没有这项操作的权限");
const MISSING: ApiError = ApiError(StatusCode::NOT_FOUND, "空间不存在或已失去访问权限");
const CONFLICT: ApiError = ApiError(StatusCode::CONFLICT, "操作已失效或内容有变化，请刷新后再试");

// Private protocol from packages/contracts/spaces.ts. Only the pipe accepts precomputed hashes.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SpaceWriteRequest {
    id: Number,
    instance_id: String,
    user_id: String,
    session_id: String,
    command: SpaceMutation,
}

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum SpaceMutation {
    Create(content::Create),
    Edit(content::Edit),
    Invite(members::Invite),
    Accept { invite_id: String },
    Decline { invite_id: String },
    Revoke { space_id: String, invite_id: String },
    Remove { space_id: String, user_id: String },
    Delete { space_id: String },
}

pub fn run_space_writer(path: &Path) -> Result<(), Box<dyn Error>> {
    if !path.is_absolute() {
        return Err("--space-writer requires an absolute path".into());
    }
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    if db.is_readonly("main")? {
        return Err("space database is read-only".into());
    }
    db.busy_timeout(Duration::from_secs(5))?;
    db.pragma_update(None, "foreign_keys", true)?;
    db.query_row("SELECT id FROM instance", [], |_| Ok(()))?;

    let mut output = io::stdout().lock();
    writeln!(output, "{{\"ready\":1}}")?;
    output.flush()?;
    for line in io::stdin().lock().lines() {
        let reply = dispatch(&mut db, &line?);
        writeln!(output, "{reply}")?;
        output.flush()?;
    }
    Ok(())
}

fn dispatch(db: &mut Connection, line: &str) -> Value {
    let (id, result) = match serde_json::from_str::<SpaceWriteRequest>(line) {
        Ok(request) => (request.id.clone(), write(db, request)),
        Err(_) => {
            // Preserve correlation even when the sender and writer disagree on a command.
            let id = serde_json::from_str::<Value>(line)
                .ok()
                .and_then(|value| value["id"].as_number().cloned())
                .unwrap_or_else(|| Number::from(0));
            (id, Err(INVALID))
        }
    };
    match result {
        Ok(space_id) => json!({"id": id, "status": 200, "spaceId": space_id}),
        Err(ApiError(status, error)) => {
            json!({"id": id, "status": status.as_u16(), "error": error})
        }
    }
}

fn write(db: &mut Connection, request: SpaceWriteRequest) -> Result<String, ApiError> {
    let tx = transaction(
        db,
        TransactionBehavior::Immediate,
        &request.instance_id,
        &request.user_id,
        &request.session_id,
    )?;
    let id = apply(&tx, &request.user_id, request.command)?;
    tx.commit()?;
    Ok(id)
}

fn transaction<'a>(
    db: &'a mut Connection,
    behavior: TransactionBehavior,
    instance: &str,
    actor: &str,
    session: &str,
) -> Result<Transaction<'a>, ApiError> {
    let tx = db.transaction_with_behavior(behavior)?;
    let authorized = tx
        .prepare_cached(
            "SELECT 1 FROM auth_session WHERE id=? AND userId=?
             AND julianday(expiresAt)>julianday('now') AND (SELECT id FROM instance)=?",
        )?
        .exists([session, actor, instance])?;
    if !authorized {
        return Err(UNAUTHORIZED);
    }
    Ok(tx)
}

fn apply(tx: &Transaction<'_>, actor: &str, command: SpaceMutation) -> Result<String, ApiError> {
    match command {
        SpaceMutation::Create(create) => content::create(tx, actor, create),
        SpaceMutation::Edit(edit) => content::edit(tx, actor, edit),
        SpaceMutation::Invite(invite) => members::invite(tx, actor, invite),
        SpaceMutation::Accept { invite_id } => members::decide(tx, actor, &invite_id, "active"),
        SpaceMutation::Decline { invite_id } => members::decide(tx, actor, &invite_id, "declined"),
        SpaceMutation::Revoke {
            space_id,
            invite_id,
        } => members::revoke(tx, actor, space_id, &invite_id),
        SpaceMutation::Remove { space_id, user_id } => {
            members::remove(tx, actor, space_id, &user_id)
        }
        SpaceMutation::Delete { space_id } => content::delete(tx, actor, space_id),
    }
}

struct Access {
    role: String,
    owner_id: String,
    kind: String,
    version: i64,
    size: i64,
    grant: String,
}

fn access(tx: &Transaction<'_>, actor: &str, id: &str) -> Result<Access, ApiError> {
    let mut statement = tx.prepare_cached(
        "SELECT m.role,s.ownerId,s.kind,s.version,octet_length(s.state),
                coalesce(m.inviteId,m.spaceId)
         FROM light_space_members m JOIN light_spaces s ON s.id=m.spaceId
         WHERE m.userId=? AND m.status='active' AND s.id=?",
    )?;
    statement
        .query_row([actor, id], |row| {
            Ok(Access {
                role: row.get(0)?,
                owner_id: row.get(1)?,
                kind: row.get(2)?,
                version: row.get(3)?,
                size: row.get(4)?,
                grant: row.get(5)?,
            })
        })
        .optional()?
        .ok_or(MISSING)
}

fn owner(tx: &Transaction<'_>, actor: &str, id: &str) -> Result<(), ApiError> {
    let space = access(tx, actor, id)?;
    if space.role != "owner" || space.owner_id != actor {
        return Err(FORBIDDEN);
    }
    Ok(())
}

fn editable(tx: &Transaction<'_>, actor: &str, id: &str) -> Result<Access, ApiError> {
    let space = access(tx, actor, id)?;
    if !matches!(space.role.as_str(), "owner" | "editor") {
        return Err(FORBIDDEN);
    }
    Ok(space)
}

// Existing light_space_* triggers account for changes to bytes, including tombstones.
fn reserve(tx: &Transaction<'_>, owner: &str, bytes: i64) -> Result<(), ApiError> {
    if bytes <= 0 {
        return Ok(());
    }
    let mut usage = tx.prepare_cached("SELECT bytes FROM light_app_share_usage WHERE ownerId=?")?;
    for (account, limit, message) in [
        (
            owner,
            2 * 1024 * 1024,
            "所有者的轻应用空间已满，请先清理空间或分享",
        ),
        ("", 128 * 1024 * 1024, "实例轻应用空间不足，请联系管理员"),
    ] {
        let used: i64 = usage
            .query_row([account], |row| row.get(0))
            .optional()?
            .unwrap_or(0);
        if bytes > limit - used {
            return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, message));
        }
    }
    Ok(())
}

// auth_change_pending coalesces outbox entries as part of this same transaction.
fn notify(tx: &Transaction<'_>, user: &str, id: &str) -> rusqlite::Result<()> {
    tx.prepare_cached(
        "INSERT INTO auth_changes(user_id,seq,kind,key)
         SELECT ?1,coalesce(max(seq),0)+1,'lightSpace',?2 FROM auth_changes WHERE user_id=?1",
    )?
    .execute([user, id])?;
    Ok(())
}

fn notify_members(tx: &Transaction<'_>, id: &str, status: &str) -> rusqlite::Result<()> {
    let mut recipients =
        tx.prepare_cached("SELECT userId FROM light_space_members WHERE spaceId=? AND status=?")?;
    for user in recipients.query_map([id, status], |row| row.get::<_, String>(0))? {
        notify(tx, &user?, id)?;
    }
    Ok(())
}
