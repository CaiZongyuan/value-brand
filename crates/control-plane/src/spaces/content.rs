use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Deserializer};

use super::{CONFLICT, INVALID, editable, notify, notify_members, owner, reserve};
use crate::ApiError;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Create {
    pub(super) space_id: String,
    pub(super) request_id: String,
    pub(super) kind: String,
    pub(super) title: String,
    pub(super) html: Option<String>,
    pub(super) content: String,
    pub(super) hash: String,
    pub(super) bytes: i64,
    pub(super) now: i64,
}

pub(super) fn create(
    tx: &Transaction<'_>,
    actor: &str,
    create: Create,
) -> Result<String, ApiError> {
    if !matches!(
        (create.kind.as_str(), &create.html),
        ("list", None) | ("widget", Some(_))
    ) || create.bytes <= 0
    {
        return Err(INVALID);
    }
    // A tombstone or mismatched fingerprint yields NULL, distinct from an unused key.
    let prior = tx
        .prepare_cached(
            "SELECT CASE WHEN fingerprint=? THEN id END FROM light_spaces
             WHERE ownerId=? AND requestId=?",
        )?
        .query_row(params![create.hash, actor, create.request_id], |row| {
            row.get::<_, Option<String>>(0)
        })
        .optional()?;
    if let Some(id) = prior {
        return id.ok_or(CONFLICT);
    }
    reserve(tx, actor, create.bytes)?;
    tx.prepare_cached(
        "INSERT INTO light_spaces(ownerId,requestId,bytes,id,kind,title,html,state,version,updatedAt,fingerprint)
         VALUES (?,?,?,?,?,?,?,?,1,?,?)",
    )?
    .execute(params![
        actor,
        create.request_id,
        create.bytes,
        create.space_id,
        create.kind,
        create.title,
        create.html,
        create.content,
        create.now,
        create.hash,
    ])?;
    tx.prepare_cached(
        "INSERT INTO light_space_members(spaceId,requestId,userId,role,status) VALUES (?,'',?,'owner','active')",
    )?
    .execute(params![create.space_id, actor])?;
    notify(tx, actor, &create.space_id)?;
    Ok(create.space_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Edit {
    pub(super) space_id: String,
    pub(super) request_id: String,
    pub(super) kind: String,
    pub(super) version: i64,
    pub(super) content: Option<String>,
    pub(super) hash: String,
    #[serde(default, deserialize_with = "item_grant")]
    pub(super) item_grant: Option<String>,
}

// Only omission denotes a whole-state edit. An explicit null must not bypass the grant check.
fn item_grant<'de, D: Deserializer<'de>>(value: D) -> Result<Option<String>, D::Error> {
    String::deserialize(value).map(Some)
}

pub(super) fn edit(tx: &Transaction<'_>, actor: &str, edit: Edit) -> Result<String, ApiError> {
    let id = &edit.space_id;
    let space = editable(tx, actor, id)?;
    if edit.kind != space.kind
        || edit
            .item_grant
            .is_some_and(|grant| space.kind != "list" || grant != space.grant)
    {
        return Err(CONFLICT);
    }

    // A retry can refer to an older version, but only within the current membership grant.
    let prior = tx
        .prepare_cached(
            "SELECT version=? AND fingerprint=? FROM light_space_edits
             WHERE spaceId=? AND userId=? AND requestId=?",
        )?
        .query_row(
            params![edit.version, edit.hash, id, actor, edit.request_id],
            |row| row.get::<_, bool>(0),
        )
        .optional()?;
    if let Some(matches) = prior {
        return matches.then_some(edit.space_id).ok_or(CONFLICT);
    }
    let content = edit.content.ok_or(CONFLICT)?;
    if edit.version != space.version {
        return Err(CONFLICT);
    }
    let delta = content.len() as i64 - space.size;
    reserve(tx, &space.owner_id, delta)?;
    let changed = tx
        .prepare_cached(
            "UPDATE light_spaces SET state=?,bytes=bytes+?,version=version+1,
             updatedAt=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id=? AND version=?",
        )?
        .execute(params![content, delta, id, edit.version])?;
    if changed != 1 {
        return Err(CONFLICT);
    }
    tx.prepare_cached(
        "INSERT INTO light_space_edits(spaceId,userId,requestId,version,fingerprint)
         VALUES (?,?,?,?,?)",
    )?
    .execute(params![id, actor, edit.request_id, edit.version, edit.hash])?;
    tx.prepare_cached("DELETE FROM light_space_edits WHERE spaceId=? AND version<=?")?
        .execute(params![id, edit.version - 64])?;
    notify_members(tx, id, "active")?;
    Ok(edit.space_id)
}

pub(super) fn delete(tx: &Transaction<'_>, actor: &str, id: String) -> Result<String, ApiError> {
    owner(tx, actor, &id)?;
    notify_members(tx, &id, "active")?;
    notify_members(tx, &id, "pending")?;
    tx.prepare_cached("DELETE FROM light_space_edits WHERE spaceId=?")?
        .execute([&id])?;
    tx.prepare_cached("DELETE FROM light_space_members WHERE spaceId=?")?
        .execute([&id])?;
    tx.prepare_cached(
        "UPDATE light_spaces SET id=NULL,kind=NULL,title=NULL,html=NULL,state=NULL,version=NULL,
         updatedAt=NULL,fingerprint=NULL,bytes=octet_length(ownerId)+octet_length(requestId) WHERE id=?",
    )?
    .execute([&id])?;
    Ok(id)
}
