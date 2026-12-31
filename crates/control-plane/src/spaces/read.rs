use rusqlite::{OptionalExtension, Row, Transaction};
use serde_json::{Value, json};

use super::{MISSING, owner};
use crate::ApiError;

fn rows(
    tx: &Transaction<'_>,
    sql: &str,
    key: &str,
    map: fn(&Row<'_>) -> rusqlite::Result<Value>,
) -> Result<Value, ApiError> {
    let rows = tx
        .prepare_cached(sql)?
        .query_map([key], map)?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Value::Array(rows))
}

fn summary(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>("id")?,
        "kind": row.get::<_, String>("kind")?,
        "title": row.get::<_, String>("title")?,
        "version": row.get::<_, i64>("version")?,
        "role": row.get::<_, String>("role")?,
        "updatedAt": row.get::<_, i64>("updatedAt")?,
    }))
}

pub(super) fn list(tx: &Transaction<'_>, actor: &str) -> Result<Value, ApiError> {
    rows(
        tx,
        "SELECT s.id,s.kind,s.title,s.version,m.role,s.updatedAt
         FROM light_space_members m JOIN light_spaces s ON s.id=m.spaceId
         WHERE m.userId=? AND m.status='active' ORDER BY s.updatedAt DESC,s.rowid DESC",
        actor,
        summary,
    )
}

pub(super) fn detail(tx: &Transaction<'_>, actor: &str, id: &str) -> Result<Value, ApiError> {
    let mut detail = tx
        .prepare_cached(
            "SELECT s.id,s.kind,s.title,s.version,m.role,s.updatedAt,s.state,s.html,
                coalesce(m.inviteId,s.id) AS itemGrant
         FROM light_space_members m JOIN light_spaces s ON s.id=m.spaceId
         WHERE m.userId=? AND m.status='active' AND s.id=?",
        )?
        .query_row([actor, id], |row| {
            let mut fields = summary(row)?;
            if let Some(html) = row.get::<_, Option<String>>("html")? {
                fields["html"] = Value::String(html);
            }
            if fields["kind"] == "list" {
                fields["itemGrant"] = Value::String(row.get("itemGrant")?);
            }
            fields["state"] = row.get("state")?;
            Ok(fields)
        })
        .optional()?
        .ok_or(MISSING)?;
    detail["members"] = rows(
        tx,
        "SELECT u.id,u.name,m.role FROM light_space_members m JOIN auth_user u ON u.id=m.userId
         WHERE m.spaceId=? AND m.status='active' ORDER BY m.rowid",
        id,
        |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "role": row.get::<_, String>(2)?,
            }))
        },
    )?;
    Ok(detail)
}

pub(super) fn contacts(tx: &Transaction<'_>, actor: &str) -> Result<Value, ApiError> {
    rows(
        tx,
        "SELECT id,name FROM auth_user WHERE id<>? ORDER BY rowid",
        actor,
        |row| Ok(json!({"id": row.get::<_, String>(0)?, "name": row.get::<_, String>(1)?})),
    )
}

pub(super) fn invitations(tx: &Transaction<'_>, actor: &str) -> Result<Value, ApiError> {
    rows(
        tx,
        "SELECT m.inviteId,s.id,s.title,u.name,m.role FROM light_space_members m
         JOIN light_spaces s ON s.id=m.spaceId JOIN auth_user u ON u.id=s.ownerId
         WHERE m.userId=? AND m.status='pending' ORDER BY m.rowid DESC",
        actor,
        |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "spaceId": row.get::<_, String>(1)?,
                "title": row.get::<_, String>(2)?,
                "ownerName": row.get::<_, String>(3)?,
                "role": row.get::<_, String>(4)?,
            }))
        },
    )
}

pub(super) fn pending(tx: &Transaction<'_>, actor: &str, id: &str) -> Result<Value, ApiError> {
    owner(tx, actor, id)?;
    rows(
        tx,
        "SELECT m.inviteId,m.userId,u.name,m.role FROM light_space_members m
         JOIN auth_user u ON u.id=m.userId
         WHERE m.spaceId=? AND m.status='pending' ORDER BY m.rowid DESC",
        id,
        |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "recipientId": row.get::<_, String>(1)?,
                "name": row.get::<_, String>(2)?,
                "role": row.get::<_, String>(3)?,
            }))
        },
    )
}
