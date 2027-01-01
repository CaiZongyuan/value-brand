use axum::http::StatusCode;
use rusqlite::{OptionalExtension, Transaction, params};
use serde::Deserialize;

use super::{CONFLICT, FORBIDDEN, INVALID, access, notify, notify_members, owner, reserve};
use crate::ApiError;

const NO_INVITE: ApiError = ApiError(StatusCode::NOT_FOUND, "邀请不存在或已失效");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Invite {
    pub(super) space_id: String,
    pub(super) request_id: String,
    pub(super) recipient_id: String,
    pub(super) role: String,
    pub(super) invite_id: String,
    pub(super) bytes: i64,
}

pub(super) fn invite(
    tx: &Transaction<'_>,
    actor: &str,
    invite: Invite,
) -> Result<String, ApiError> {
    let id = &invite.space_id;
    let recipient = &invite.recipient_id;
    owner(tx, actor, id)?;
    if !matches!(invite.role.as_str(), "viewer" | "editor") || invite.bytes <= 0 {
        return Err(INVALID);
    }
    // The instance directory consists of auth_user rows other than the caller.
    if actor == recipient
        || !tx
            .prepare_cached("SELECT 1 FROM auth_user WHERE id=?")?
            .exists([recipient])?
    {
        return Err(ApiError(StatusCode::BAD_REQUEST, "请选择本实例的联系人"));
    }
    let prior = tx
        .prepare_cached(
            "SELECT userId IS ? AND role IS ? AND status IN ('pending','active')
             FROM light_space_members WHERE spaceId=? AND requestId=?",
        )?
        .query_row(
            params![recipient, invite.role, id, invite.request_id],
            |row| row.get::<_, bool>(0),
        )
        .optional()?;
    if let Some(matches) = prior {
        return matches.then_some(invite.space_id).ok_or(CONFLICT);
    }
    let occupied = tx
        .prepare_cached(
            "SELECT 1 FROM light_space_members
             WHERE spaceId=? AND userId=? AND status IN ('pending','active')",
        )?
        .exists([id, recipient])?;
    if occupied {
        return Err(ApiError(StatusCode::CONFLICT, "对方已是成员或已收到邀请"));
    }
    reserve(tx, actor, invite.bytes)?;
    tx.prepare_cached("UPDATE light_spaces SET bytes=bytes+? WHERE id=?")?
        .execute(params![invite.bytes, id])?;
    tx.prepare_cached(
        "INSERT INTO light_space_members(spaceId,requestId,inviteId,userId,role,status) VALUES (?,?,?,?,?,'pending')",
    )?
    .execute(params![
        id,
        invite.request_id,
        invite.invite_id,
        recipient,
        invite.role
    ])?;
    notify(tx, actor, id)?;
    notify(tx, recipient, id)?;
    Ok(invite.space_id)
}

pub(super) fn decide(
    tx: &Transaction<'_>,
    actor: &str,
    invite_id: &str,
    status: &str,
) -> Result<String, ApiError> {
    let (current, id, owner_id): (String, String, String) = tx
        .prepare_cached(
            "SELECT m.status,m.spaceId,s.ownerId FROM light_space_members m
             JOIN light_spaces s ON s.id=m.spaceId WHERE m.inviteId=? AND m.userId=?",
        )?
        .query_row([invite_id, actor], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .optional()?
        .ok_or(NO_INVITE)?;
    if current == status {
        return Ok(id);
    }
    if current != "pending" {
        return Err(CONFLICT);
    }
    tx.prepare_cached("UPDATE light_space_members SET status=? WHERE inviteId=?")?
        .execute([status, invite_id])?;
    if status == "active" {
        notify_members(tx, &id, "active")?;
    } else {
        notify(tx, &owner_id, &id)?;
        notify(tx, actor, &id)?;
    }
    Ok(id)
}

pub(super) fn revoke(
    tx: &Transaction<'_>,
    actor: &str,
    id: String,
    invite_id: &str,
) -> Result<String, ApiError> {
    owner(tx, actor, &id)?;
    let recipient: String = tx
        .prepare_cached(
            "UPDATE light_space_members SET status='revoked'
             WHERE spaceId=? AND inviteId=? AND status='pending' RETURNING userId",
        )?
        .query_row(params![id, invite_id], |row| row.get(0))
        .optional()?
        .ok_or(NO_INVITE)?;
    notify(tx, &recipient, &id)?;
    notify(tx, actor, &id)?;
    Ok(id)
}

pub(super) fn remove(
    tx: &Transaction<'_>,
    actor: &str,
    id: String,
    user: &str,
) -> Result<String, ApiError> {
    let space = access(tx, actor, &id)?;
    if space.owner_id == user || (space.role != "owner" && actor != user) {
        return Err(FORBIDDEN);
    }
    let removed = tx
        .prepare_cached(
            "UPDATE light_space_members SET status='revoked' WHERE spaceId=? AND userId=? AND status='active'",
        )?
        .execute(params![id, user])?;
    if removed == 0 {
        return Err(ApiError(StatusCode::NOT_FOUND, "成员不存在"));
    }
    // Invalidate both the old receipts and unsubmitted whole-state edits before re-invitation.
    tx.prepare_cached("DELETE FROM light_space_edits WHERE spaceId=? AND userId=?")?
        .execute(params![id, user])?;
    tx.prepare_cached(
        "UPDATE light_spaces SET version=version+1,updatedAt=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id=?",
    )?
    .execute([&id])?;
    notify(tx, user, &id)?;
    notify_members(tx, &id, "active")?;
    Ok(id)
}
