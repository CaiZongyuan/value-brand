use std::collections::HashSet;

use axum::{
    Json,
    body::Bytes,
    extract::{Path, RawQuery},
};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;
use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use super::{
    BAD_INPUT, CommunityCtx, check_keys, parse_json_object, req_int_range, req_nonneg_int, req_str,
    require_change, run_community_read, run_community_write,
};
use crate::{
    INTERNAL_ERROR, User,
    social::{Account, DomainError, JsonResult, group_readers, now_ms, post_trusted},
};

#[derive(Clone, Debug)]
struct PollRow {
    id: String,
    room_id: String,
    message_seq: i64,
    message_id: String,
    creator_id: String,
    request: String,
    event_id: Option<String>,
    question: String,
    options: String,
    minutes: i64,
    closes_at: i64,
    closed_at: Option<i64>,
}

const POLL_COLS: &str = "id,roomId,messageSeq,messageId,creatorId,request,eventId,question,options,minutes,closesAt,closedAt";

fn read_poll_row(row: &Row<'_>) -> rusqlite::Result<PollRow> {
    Ok(PollRow {
        id: row.get(0)?,
        room_id: row.get(1)?,
        message_seq: row.get(2)?,
        message_id: row.get(3)?,
        creator_id: row.get(4)?,
        request: row.get(5)?,
        event_id: row.get(6)?,
        question: row.get(7)?,
        options: row.get(8)?,
        minutes: row.get(9)?,
        closes_at: row.get(10)?,
        closed_at: row.get(11)?,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PublishPollInput {
    question: String,
    options: Vec<String>,
    minutes: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    event_id: Option<String>,
    room_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    draft_id: Option<String>,
    client_request_id: String,
}

fn validate_options(options: &[String]) -> Result<(), DomainError> {
    let mut normalized = HashSet::with_capacity(options.len());
    for opt in options {
        let key: String = opt.nfkc().collect::<String>().to_lowercase();
        if !normalized.insert(key) {
            return Err(DomainError::bad_request("投票选项不能重复。"));
        }
    }
    Ok(())
}

fn visible_from(db: &Connection, room_id: &str, user_id: &str) -> Result<i64, DomainError> {
    let readers = group_readers(db, room_id)?;
    readers
        .get(user_id)
        .copied()
        .ok_or_else(|| DomainError::forbidden("请先加入该群聊。"))
}

fn get_poll(db: &Connection, poll_id: &str, user: &User) -> Result<PollRow, DomainError> {
    let row = db
        .prepare_cached(&format!(
            "SELECT {POLL_COLS} FROM community_polls WHERE id=?1"
        ))?
        .query_row([poll_id], read_poll_row)
        .optional()?;
    let Some(row) = row else {
        return Err(DomainError::not_found("投票不可用。"));
    };
    let start = visible_from(db, &row.room_id, &user.id)?;
    if start > row.message_seq {
        return Err(DomainError::not_found("投票不可用。"));
    }
    Ok(row)
}

fn is_eligible(db: &Connection, row: &PollRow, user_id: &str) -> Result<bool, DomainError> {
    let Some(ref event_id) = row.event_id else {
        return Ok(true);
    };
    Ok(db
        .prepare_cached("SELECT 1 FROM community_checkins WHERE eventId=?1 AND userId=?2")?
        .exists([event_id.as_str(), user_id])?)
}

fn project_poll(db: &Connection, row: &PollRow, user: &User) -> Result<Value, DomainError> {
    let options: Vec<String> = serde_json::from_str(&row.options).unwrap_or_default();
    let mut counts = vec![0i64; options.len()];
    let mut stmt = db.prepare_cached(
        "SELECT choice, count(*) FROM community_votes WHERE pollId=?1 GROUP BY choice",
    )?;
    let mut vote_rows = stmt.query([&row.id])?;
    while let Some(vrow) = vote_rows.next()? {
        let choice: i64 = vrow.get(0)?;
        let n: i64 = vrow.get(1)?;
        if choice >= 0 && (choice as usize) < counts.len() {
            counts[choice as usize] = n;
        }
    }
    let personal = db
        .prepare_cached(
            "SELECT choice, version FROM community_votes WHERE pollId=?1 AND userId=?2",
        )?
        .query_row([&row.id, &user.id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        })
        .optional()?;
    let closed = row.closed_at.is_some() || now_ms() >= row.closes_at;
    let eligible = is_eligible(db, row, &user.id)?;
    let can_close = !closed && row.creator_id == user.id && user.role == "admin";
    let mut out = json!({
        "id": row.id,
        "question": row.question,
        "minutes": row.minutes,
        "options": options,
        "counts": counts,
        "closed": closed,
        "roomId": row.room_id,
        "messageId": row.message_id,
        "creatorId": row.creator_id,
        "closesAt": row.closed_at.unwrap_or(row.closes_at),
        "canClose": can_close,
        "eligible": eligible,
        "myChoice": personal.map(|(c, _)| c),
        "myVersion": personal.map_or(0, |(_, v)| v),
    });
    if let Some(ref eid) = row.event_id {
        out["eventId"] = json!(eid);
    }
    Ok(out)
}

fn notify_readers(ctx: &CommunityCtx<'_>, poll: &PollRow) -> Result<(), DomainError> {
    let readers = group_readers(ctx.db, &poll.room_id)?;
    for (uid, start) in readers {
        if start <= poll.message_seq {
            ctx.notify(&uid, "poll", &poll.room_id)?;
        }
    }
    Ok(())
}

fn dismiss_draft(ctx: &CommunityCtx<'_>, draft_id: &str) -> Result<(), DomainError> {
    let changed = ctx
        .db
        .prepare_cached(
            "UPDATE community_poll_drafts SET dismissed=1
             WHERE id=?1 AND owner=?2 AND dismissed=0",
        )?
        .execute([draft_id, &ctx.user.id])?;
    require_change(changed)?;
    ctx.notify(&ctx.user.id, "poll", draft_id)?;
    Ok(())
}

// --- HTTP Handlers ---

pub(super) async fn list_drafts_handler(account: Account) -> JsonResult {
    run_community_read(account, true, |ctx| {
        let mut stmt = ctx.db.prepare_cached(
            "SELECT id, spec, createdAt FROM community_poll_drafts
             WHERE owner=?1 AND dismissed=0 ORDER BY createdAt DESC LIMIT 20",
        )?;
        let rows: Vec<(String, String, i64)> = stmt
            .query_map([&ctx.user.id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut list = Vec::with_capacity(rows.len());
        for (id, spec_raw, created_at) in rows {
            let mut item: Value = serde_json::from_str(&spec_raw).unwrap_or_else(|_| json!({}));
            item["id"] = json!(id);
            item["createdAt"] = json!(created_at);
            list.push(item);
        }
        Ok(Value::Array(list))
    })
    .await
    .map(Json)
}

pub(super) async fn discard_draft_handler(account: Account, Path(id): Path<String>) -> JsonResult {
    run_community_write(account, true, move |ctx| {
        dismiss_draft(ctx, &id)?;
        Ok(json!({ "ok": true }))
    })
    .await
    .map(Json)
}

pub(super) async fn list_polls_handler(account: Account, RawQuery(query): RawQuery) -> JsonResult {
    let raw = query.unwrap_or_default();
    let pairs = form_urlencoded::parse(raw.as_bytes());
    let first = |name: &str| {
        pairs
            .clone()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    let event_id = first("eventId").filter(|s| !s.is_empty());
    let room_id = first("roomId").unwrap_or_default();
    run_community_read(account, false, move |ctx| {
        if let Some(eid) = event_id {
            let mut stmt = ctx.db.prepare_cached(&format!(
                "SELECT {POLL_COLS} FROM community_polls WHERE eventId=?1 ORDER BY closesAt DESC"
            ))?;
            let rows: Vec<PollRow> = stmt
                .query_map([&eid], read_poll_row)?
                .collect::<rusqlite::Result<_>>()?;
            let mut out = Vec::new();
            for row in rows {
                let readers = group_readers(ctx.db, &row.room_id)?;
                if let Some(&start) = readers.get(&ctx.user.id)
                    && start <= row.message_seq
                    && is_eligible(ctx.db, &row, &ctx.user.id)?
                {
                    out.push(project_poll(ctx.db, &row, ctx.user)?);
                }
            }
            return Ok(Value::Array(out));
        }
        let start = visible_from(ctx.db, &room_id, &ctx.user.id)?;
        let mut stmt = ctx.db.prepare_cached(&format!(
            "SELECT {POLL_COLS} FROM community_polls WHERE roomId=?1 AND messageSeq>=?2 ORDER BY messageSeq DESC"
        ))?;
        let rows: Vec<PollRow> = stmt
            .query_map(params![room_id, start], read_poll_row)?
            .collect::<rusqlite::Result<_>>()?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(project_poll(ctx.db, &row, ctx.user)?);
        }
        Ok(Value::Array(out))
    })
    .await
    .map(Json)
}

pub(super) async fn publish_poll_handler(account: Account, body: Bytes) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(
        &obj,
        &[
            "question",
            "options",
            "minutes",
            "eventId",
            "roomId",
            "draftId",
            "clientRequestId",
        ],
    )?;
    let question = req_str(&obj, "question", 1, 120)?;
    let raw_opts = obj
        .get("options")
        .and_then(Value::as_array)
        .filter(|a| (2..=10).contains(&a.len()))
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
    let mut options = Vec::with_capacity(raw_opts.len());
    for item in raw_opts {
        let s = item
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 60)
            .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
        options.push(s.to_owned());
    }
    let minutes = req_int_range(&obj, "minutes", 1, 10_080)?;
    let event_id = match obj.get("eventId") {
        None => None,
        Some(_) => Some(req_str(&obj, "eventId", 1, 128)?),
    };
    let room_id = req_str(&obj, "roomId", 1, 128)?;
    let draft_id = match obj.get("draftId") {
        None => None,
        Some(_) => Some(req_str(&obj, "draftId", 1, 128)?),
    };
    let client_request_id = req_str(&obj, "clientRequestId", 1, 128)?;
    validate_options(&options)?;

    let input = PublishPollInput {
        question,
        options,
        minutes,
        event_id,
        room_id,
        draft_id,
        client_request_id,
    };
    run_community_write(account, true, move |ctx| {
        let start = visible_from(ctx.db, &input.room_id, &ctx.user.id)?;
        let content =
            serde_json::to_string(&input).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        let previous = ctx
            .db
            .prepare_cached(&format!(
                "SELECT {POLL_COLS} FROM community_polls WHERE creatorId=?1 AND requestId=?2"
            ))?
            .query_row([&ctx.user.id, &input.client_request_id], read_poll_row)
            .optional()?;
        if let Some(prev) = previous {
            if prev.request != content || prev.message_seq < start {
                return Err(DomainError::conflict("投票请求已变化。"));
            }
            return project_poll(ctx.db, &prev, ctx.user);
        }
        if let Some(ref eid) = input.event_id
            && !ctx
                .db
                .prepare_cached("SELECT 1 FROM community_events WHERE id=?1")?
                .exists([eid])?
        {
            return Err(DomainError::not_found("活动不存在。"));
        }
        if let Some(ref did) = input.draft_id {
            dismiss_draft(ctx, did)?;
        }
        let poll_id = Uuid::new_v4().to_string();
        let message = post_trusted(
            ctx.db,
            ctx.community,
            &input.room_id,
            &ctx.user.id,
            "human",
            &format!("投票 · {}", input.question),
            &format!("poll:{poll_id}"),
        )?;
        let msg_seq = message["seq"]
            .as_i64()
            .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
        let msg_id = message["id"]
            .as_str()
            .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
        let closes_at = now_ms() + input.minutes * 60_000;
        let opts_json =
            serde_json::to_string(&input.options).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        ctx.db
            .prepare_cached(
                "INSERT INTO community_polls
                 (id,roomId,messageSeq,messageId,creatorId,requestId,request,eventId,question,options,minutes,closesAt,wakeAt)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            )?
            .execute(params![
                poll_id,
                input.room_id,
                msg_seq,
                msg_id,
                ctx.user.id,
                input.client_request_id,
                content,
                input.event_id,
                input.question,
                opts_json,
                input.minutes,
                closes_at,
                closes_at,
            ])?;
        let row = get_poll(ctx.db, &poll_id, ctx.user)?;
        project_poll(ctx.db, &row, ctx.user)
    })
    .await
    .map(Json)
}

pub(super) async fn vote_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(&obj, &["choice", "version", "clientRequestId"])?;
    let choice = req_nonneg_int(&obj, "choice")?;
    let version = req_nonneg_int(&obj, "version")?;
    let client_request_id = req_str(&obj, "clientRequestId", 1, 128)?;
    run_community_write(account, false, move |ctx| {
        let row = get_poll(ctx.db, &id, ctx.user)?;
        if !is_eligible(ctx.db, &row, &ctx.user.id)? {
            return Err(DomainError::forbidden("请先完成活动签到。"));
        }
        let receipt = ctx
            .db
            .prepare_cached(
                "SELECT choice,version FROM community_vote_receipts
                 WHERE pollId=?1 AND userId=?2 AND requestId=?3",
            )?
            .query_row([&row.id, &ctx.user.id, &client_request_id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })
            .optional()?;
        if let Some((r_choice, r_version)) = receipt {
            if r_choice != choice || r_version != version {
                return Err(DomainError::conflict("投票请求已变化。"));
            }
            return project_poll(ctx.db, &row, ctx.user);
        }
        let now = now_ms();
        if row.closed_at.is_some() || now >= row.closes_at {
            return Err(DomainError::conflict("投票已结束。"));
        }
        let options: Vec<String> = serde_json::from_str(&row.options).unwrap_or_default();
        if (choice as usize) >= options.len() {
            return Err(DomainError::bad_request("请选择有效选项。"));
        }
        let prev_version: i64 = ctx
            .db
            .prepare_cached("SELECT version FROM community_votes WHERE pollId=?1 AND userId=?2")?
            .query_row([&row.id, &ctx.user.id], |r| r.get(0))
            .optional()?
            .unwrap_or(0);
        if prev_version != version {
            return Err(DomainError::conflict("选择已更新，请刷新后再提交。"));
        }
        ctx.db
            .prepare_cached(
                "INSERT INTO community_votes(pollId,userId,choice,version) VALUES (?1,?2,?3,?4)
                 ON CONFLICT(pollId,userId) DO UPDATE SET choice=excluded.choice,version=excluded.version",
            )?
            .execute(params![row.id, ctx.user.id, choice, version + 1])?;
        ctx.db
            .prepare_cached(
                "INSERT INTO community_vote_receipts(pollId,userId,requestId,choice,version)
                 VALUES (?1,?2,?3,?4,?5)",
            )?
            .execute(params![
                row.id,
                ctx.user.id,
                client_request_id,
                choice,
                version
            ])?;
        ctx.db
            .prepare_cached("UPDATE community_polls SET wakeAt=min(coalesce(wakeAt,?1),?1) WHERE id=?2")?
            .execute(params![now + 180, row.id])?;
        project_poll(ctx.db, &row, ctx.user)
    })
    .await
    .map(Json)
}

pub(super) async fn close_poll_handler(account: Account, Path(id): Path<String>) -> JsonResult {
    run_community_write(account, true, move |ctx| {
        let mut row = get_poll(ctx.db, &id, ctx.user)?;
        if row.creator_id != ctx.user.id {
            return Err(DomainError::forbidden("仅发起人可结束投票。"));
        }
        if row.closed_at.is_none() {
            let closed_at = now_ms().min(row.closes_at);
            row.closed_at = Some(closed_at);
            ctx.db
                .prepare_cached("UPDATE community_polls SET closedAt=?1, wakeAt=NULL WHERE id=?2")?
                .execute(params![closed_at, row.id])?;
            notify_readers(ctx, &row)?;
        }
        project_poll(ctx.db, &row, ctx.user)
    })
    .await
    .map(Json)
}
