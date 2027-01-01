use std::collections::{HashMap, HashSet};

use axum::{
    Json,
    body::Bytes,
    extract::Path,
    http::{HeaderMap, Uri},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{
    BAD_INPUT, CommunityCtx, TIME_ZONE, check_keys, parse_json_object, parse_local_cn_datetime,
    req_int_range, req_nonneg_int, req_str, require_change, run_community_read,
    run_community_write, upcoming_events,
};
use crate::{
    INTERNAL_ERROR,
    social::{Account, DomainError, JsonResult, now_ms},
};

pub(crate) struct EventTotals {
    pub id: String,
    pub title: String,
    pub start: i64,
    pub location: String,
    pub checked_in: Option<i64>,
    pub registrations: i64,
    pub checked_accounts: i64,
    pub verified_people: i64,
}

pub(crate) fn event_totals(db: &Connection, id: &str) -> Result<EventTotals, DomainError> {
    db.prepare_cached(
        "SELECT e.id,e.title,e.start,e.location,e.checkedIn,
                coalesce(sum(b.seats),0) AS registrations,
                count(c.userId) AS checkedAccounts,
                coalesce(sum(c.attendees),0) AS verifiedPeople
         FROM community_events e
         LEFT JOIN community_bookings b ON b.eventId=e.id
         LEFT JOIN community_checkins c ON c.eventId=b.eventId AND c.userId=b.userId
         WHERE e.id=?1 GROUP BY e.id",
    )?
    .query_row([id], |row| {
        Ok(EventTotals {
            id: row.get(0)?,
            title: row.get(1)?,
            start: row.get(2)?,
            location: row.get(3)?,
            checked_in: row.get(4)?,
            registrations: row.get(5)?,
            checked_accounts: row.get(6)?,
            verified_people: row.get(7)?,
        })
    })
    .optional()?
    .ok_or_else(|| DomainError::not_found("活动不存在。"))
}

pub(crate) fn member_events(
    db: &Connection,
    user_id: &str,
) -> Result<(Vec<Value>, Vec<Value>), DomainError> {
    let mut stmt = db.prepare_cached(
        "SELECT e.id,e.title,e.start,e.location FROM community_events e
         JOIN community_bookings b ON b.eventId=e.id AND b.userId=?1 AND b.seats>0
         LEFT JOIN community_checkins c ON c.eventId=e.id AND c.userId=b.userId
         WHERE e.start<=?2 OR c.userId IS NOT NULL ORDER BY e.start DESC",
    )?;
    let visits: Vec<Value> = stmt
        .query_map(params![user_id, now_ms()], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, String>(1)?,
                "start": row.get::<_, i64>(2)?,
                "location": row.get::<_, String>(3)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let visited: HashSet<String> = visits
        .iter()
        .filter_map(|v| v["id"].as_str().map(str::to_owned))
        .collect();
    let upcoming: Vec<Value> = upcoming_events(db, user_id)?
        .into_iter()
        .filter(|ev| !ev["id"].as_str().is_some_and(|id| visited.contains(id)))
        .collect();
    Ok((visits, upcoming))
}

fn event_visit(db: &Connection, event_id: &str, user_id: &str) -> Result<Value, DomainError> {
    db.prepare_cached(
        "SELECT e.id,e.title,e.start,e.location,coalesce(b.seats,0) AS seats,
                coalesce(c.attendees,0) AS attendees
         FROM community_events e
         LEFT JOIN community_bookings b ON b.eventId=e.id AND b.userId=?1
         LEFT JOIN community_checkins c ON c.eventId=b.eventId AND c.userId=b.userId
         WHERE e.id=?2",
    )?
    .query_row([user_id, event_id], |row| {
        let attendees: i64 = row.get(5)?;
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "title": row.get::<_, String>(1)?,
            "start": row.get::<_, i64>(2)?,
            "location": row.get::<_, String>(3)?,
            "seats": row.get::<_, i64>(4)?,
            "attendees": attendees,
            "checkedIn": attendees > 0,
        }))
    })
    .optional()?
    .ok_or_else(|| DomainError::not_found("活动不存在。"))
}

fn build_event_report(
    db: &Connection,
    event_id: &str,
    admin_id: &str,
) -> Result<Value, DomainError> {
    let totals = event_totals(db, event_id)?;
    let generated_at = now_ms();
    if totals.start > generated_at {
        return Err(DomainError::conflict("活动开场后可生成会后报告。"));
    }
    let (polls_list, voters) = ended_event_polls(db, admin_id, event_id, generated_at)?;
    let summary = json!({
        "id": totals.id,
        "title": totals.title,
        "start": totals.start,
        "location": totals.location,
        "checkedIn": totals.checked_in,
        "registrations": totals.registrations,
        "checkedAccounts": totals.checked_accounts,
        "verifiedPeople": totals.verified_people,
        "timeZone": TIME_ZONE,
        "polls": polls_list,
        "voters": voters,
    });
    let bytes = serde_json::to_vec(&summary).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
    let revision = hex::encode(Sha256::digest(bytes));
    let saved_plan: Option<String> = db
        .prepare_cached(
            "SELECT plan FROM community_event_plans WHERE eventId=?1 AND adminId=?2 AND revision=?3",
        )?
        .query_row([event_id, admin_id, &revision], |row| row.get(0))
        .optional()?;
    let mut out = summary;
    out["generatedAt"] = json!(generated_at);
    out["revision"] = json!(revision);
    out["plan"] = json!(saved_plan);
    Ok(out)
}

fn ended_event_polls(
    db: &Connection,
    admin_id: &str,
    event_id: &str,
    now: i64,
) -> Result<(Vec<Value>, Option<i64>), DomainError> {
    let tables_count: i64 = db.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN
         ('community_polls','community_votes','chat_rooms','chat_members','chat_messages')",
        [],
        |row| row.get(0),
    )?;
    if tables_count != 5 {
        return Ok((Vec::new(), None));
    }
    const VISIBLE_CTE: &str = "WITH visible AS (
      SELECT p.id,p.question,p.options,min(p.closesAt,coalesce(p.closedAt,p.closesAt)) AS endedAt
      FROM community_polls p
      JOIN chat_rooms r ON r.id=p.roomId AND r.kind='group' AND r.closed=0
      JOIN chat_members m ON m.roomId=p.roomId AND m.participantId=?1 AND m.kind='human'
        AND m.endSeq IS NULL AND m.startSeq<=p.messageSeq
      JOIN chat_messages msg ON msg.conversationId=p.roomId AND msg.seq=p.messageSeq AND msg.status='sent'
      WHERE p.eventId=?2 AND min(p.closesAt,coalesce(p.closedAt,p.closesAt))<=?3
    )";

    let mut stmt = db.prepare_cached(&format!(
        "{VISIBLE_CTE}
         SELECT p.id,p.question,p.options,p.endedAt,v.choice,count(v.userId) AS votes
         FROM visible p LEFT JOIN community_votes v ON v.pollId=p.id
         GROUP BY p.id,v.choice ORDER BY p.endedAt,p.id,v.choice"
    ))?;
    let mut rows = stmt.query(params![admin_id, event_id, now])?;
    let mut polls: Vec<Value> = Vec::new();
    while let Some(row) = rows.next()? {
        let pid: String = row.get(0)?;
        let question: String = row.get(1)?;
        let options_raw: String = row.get(2)?;
        let ended_at: i64 = row.get(3)?;
        let choice: Option<i64> = row.get(4)?;
        let votes: i64 = row.get(5)?;
        let need_new = polls.last().and_then(|p| p["id"].as_str()) != Some(pid.as_str());
        if need_new {
            let labels: Vec<String> = serde_json::from_str(&options_raw).unwrap_or_default();
            let opts: Vec<Value> = labels
                .into_iter()
                .map(|label| json!({ "label": label, "votes": 0 }))
                .collect();
            polls.push(json!({
                "id": pid,
                "question": question,
                "endedAt": ended_at,
                "voters": 0,
                "options": opts,
            }));
        }
        if let (Some(c), Some(poll)) = (choice, polls.last_mut())
            && c >= 0
            && let Some(arr) = poll["options"].as_array_mut()
            && let Some(slot) = arr.get_mut(c as usize)
        {
            slot["votes"] = json!(votes);
            let cur = poll["voters"].as_i64().unwrap_or(0);
            poll["voters"] = json!(cur + votes);
        }
    }
    if polls.is_empty() {
        return Ok((polls, None));
    }
    let total_voters: i64 = db
        .prepare_cached(&format!(
            "{VISIBLE_CTE}
             SELECT count(DISTINCT v.userId) FROM visible p JOIN community_votes v ON v.pollId=p.id"
        ))?
        .query_row(params![admin_id, event_id, now], |row| row.get(0))?;
    Ok((polls, Some(total_voters)))
}

fn reserve_seats(
    ctx: &CommunityCtx<'_>,
    event_id: &str,
    seats: i64,
    version: i64,
) -> Result<(), DomainError> {
    let events = upcoming_events(ctx.db, &ctx.user.id)?;
    let event = events
        .iter()
        .find(|ev| ev["id"].as_str() == Some(event_id))
        .ok_or_else(|| DomainError::conflict("活动已开始或已下架。"))?;
    let cur_seats = event["seats"].as_i64().unwrap_or(0);
    if cur_seats == seats {
        return Ok(());
    }
    if ctx
        .db
        .prepare_cached("SELECT 1 FROM community_checkins WHERE eventId=?1 AND userId=?2")?
        .exists([event_id, &ctx.user.id])?
    {
        return Err(DomainError::conflict("已现场签到，无法变更预约。"));
    }
    let cur_ver = event["version"].as_i64().unwrap_or(0);
    if cur_ver != version {
        return Err(DomainError::conflict("预约已变更，请核对当前人数。"));
    }
    let remaining = event["remaining"].as_i64().unwrap_or(0);
    if seats > remaining + cur_seats {
        return Err(DomainError::conflict("剩余席位不足，请调整人数。"));
    }
    ctx.db
        .prepare_cached(
            "INSERT INTO community_bookings (eventId,userId,seats) VALUES (?1,?2,?3)
             ON CONFLICT(eventId,userId) DO UPDATE SET seats=excluded.seats,version=version+1",
        )?
        .execute(params![event_id, ctx.user.id, seats])?;
    ctx.broadcast(event_id, false)?;
    Ok(())
}

// --- HTTP Handlers ---

pub(super) async fn event_visit_handler(account: Account, Path(id): Path<String>) -> JsonResult {
    run_community_read(account, false, move |ctx| {
        event_visit(ctx.db, &id, &ctx.user.id)
    })
    .await
    .map(Json)
}

pub(super) async fn book_event_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(&obj, &["seats", "version"])?;
    let seats = req_int_range(&obj, "seats", 0, 4)?;
    let version = req_nonneg_int(&obj, "version")?;
    run_community_write(account, false, move |ctx| {
        reserve_seats(ctx, &id, seats, version)?;
        Ok(json!({ "ok": true }))
    })
    .await
    .map(Json)
}

pub(super) async fn admin_list_events_handler(account: Account) -> JsonResult {
    run_community_read(account, true, |ctx| {
        let mut stmt = ctx.db.prepare_cached(
            "SELECT id,title,start,location FROM community_events ORDER BY start DESC",
        )?;
        let rows: Vec<Value> = stmt
            .query_map([], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "title": row.get::<_, String>(1)?,
                    "start": row.get::<_, i64>(2)?,
                    "location": row.get::<_, String>(3)?,
                }))
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Value::Array(rows))
    })
    .await
    .map(Json)
}

pub(super) async fn create_event_handler(account: Account, body: Bytes) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(
        &obj,
        &[
            "id",
            "title",
            "category",
            "location",
            "description",
            "start",
            "capacity",
        ],
    )?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| Uuid::parse_str(s).is_ok())
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?
        .to_owned();
    let title = req_str(&obj, "title", 1, 80)?;
    let category = req_str(&obj, "category", 1, 80)?;
    let location = req_str(&obj, "location", 1, 80)?;
    let description = req_str(&obj, "description", 1, 500)?;
    let start_raw = obj
        .get("start")
        .and_then(Value::as_str)
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
    let start =
        parse_local_cn_datetime(start_raw).ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
    let capacity = req_int_range(&obj, "capacity", 1, 10_000)?;

    run_community_write(account, true, move |ctx| {
        if start <= now_ms() {
            return Err(DomainError::bad_request("请设置未来的活动时间。"));
        }
        let changed = ctx
            .db
            .prepare_cached(
                "INSERT OR IGNORE INTO community_events
                 (id,title,category,start,location,description,capacity)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
            )?
            .execute(params![
                id,
                title,
                category,
                start,
                location,
                description,
                capacity
            ])?;
        require_change(changed)?;
        ctx.broadcast(&id, false)?;
        Ok(json!({ "ok": true }))
    })
    .await
    .map(Json)
}

pub(super) async fn admin_desk_handler(
    account: Account,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> JsonResult {
    let base_origin = std::env::var("BETTER_AUTH_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            let host = headers
                .get(axum::http::header::HOST)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("127.0.0.1:4310");
            let scheme = uri.scheme_str().unwrap_or("http");
            format!("{scheme}://{host}")
        });
    let origin = base_origin.trim_end_matches('/').to_owned();
    run_community_read(account, true, move |ctx| {
        let totals = event_totals(ctx.db, &id)?;
        let accounts: HashMap<String, String> = ctx
            .all_users()?
            .into_iter()
            .map(|u| (u.id, u.name))
            .collect();
        let mut stmt = ctx.db.prepare_cached(
            "SELECT b.userId,b.seats,b.version,coalesce(c.attendees,0) AS attendees
             FROM community_bookings b
             LEFT JOIN community_checkins c ON c.eventId=b.eventId AND c.userId=b.userId
             WHERE b.eventId=?1 AND b.seats>0 ORDER BY attendees,b.rowid",
        )?;
        let mut bookings = Vec::new();
        let mut rows = stmt.query([&id])?;
        while let Some(row) = rows.next()? {
            let uid: String = row.get(0)?;
            if let Some(name) = accounts.get(&uid) {
                bookings.push(json!({
                    "userId": uid,
                    "name": name,
                    "seats": row.get::<_, i64>(1)?,
                    "version": row.get::<_, i64>(2)?,
                    "attendees": row.get::<_, i64>(3)?,
                }));
            }
        }
        let link = format!("{origin}/?event={}", totals.id);
        Ok(json!({
            "id": totals.id,
            "title": totals.title,
            "start": totals.start,
            "location": totals.location,
            "checkedIn": totals.checked_in,
            "registrations": totals.registrations,
            "checkedAccounts": totals.checked_accounts,
            "verifiedPeople": totals.verified_people,
            "bookings": bookings,
            "link": link,
            "started": totals.start <= now_ms(),
        }))
    })
    .await
    .map(Json)
}

pub(super) async fn attendance_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(&obj, &["checkedIn", "version"])?;
    let checked_in = match obj.get("checkedIn") {
        Some(Value::Null) => None,
        Some(_) => Some(req_nonneg_int(&obj, "checkedIn")?),
        None => return Err(DomainError::bad_request(BAD_INPUT)),
    };
    let version = req_nonneg_int(&obj, "version")?;
    run_community_write(account, true, move |ctx| {
        let totals = event_totals(ctx.db, &id)?;
        let val = checked_in.unwrap_or(0);
        if val > totals.registrations {
            return Err(DomainError::bad_request("签到人数不能超过报名人数。"));
        }
        if val < totals.verified_people {
            return Err(DomainError::bad_request("签到总数不能低于已核销人数。"));
        }
        let changed = ctx
            .db
            .prepare_cached(
                "UPDATE community_events SET checkedIn=?1,version=version+1
                 WHERE id=?2 AND start<=?3 AND version=?4",
            )?
            .execute(params![checked_in, id, now_ms(), version])?;
        require_change(changed)?;
        ctx.broadcast(&id, true)?;
        Ok(json!({ "ok": true }))
    })
    .await
    .map(Json)
}

pub(super) async fn checkin_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(
        &obj,
        &["userId", "attendees", "bookingVersion", "confirmed"],
    )?;
    let user_id = obj
        .get("userId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?
        .to_owned();
    let attendees = req_int_range(&obj, "attendees", 1, 10_000)?;
    let booking_version = match obj.get("bookingVersion") {
        None => None,
        Some(_) => Some(req_int_range(
            &obj,
            "bookingVersion",
            1,
            9_007_199_254_740_991,
        )?),
    };
    if obj.get("confirmed").and_then(Value::as_bool) != Some(true) {
        return Err(DomainError::bad_request(BAD_INPUT));
    }
    run_community_write(account, true, move |ctx| {
        let booking = ctx
            .db
            .prepare_cached(
                "SELECT b.seats,b.version,c.attendees FROM community_bookings b
                 LEFT JOIN community_checkins c ON c.eventId=b.eventId AND c.userId=b.userId
                 WHERE b.eventId=?1 AND b.userId=?2 AND b.seats>0",
            )?
            .query_row([&id, &user_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                ))
            })
            .optional()?;
        let users = ctx.all_users()?;
        let account_row = users.iter().find(|u| u.id == user_id);
        let (Some((seats, b_version, existing_att)), Some(target_user)) = (booking, account_row)
        else {
            return Err(DomainError::conflict("该账号没有有效预约。"));
        };
        if existing_att == Some(attendees) {
            return Ok(json!({ "ok": true }));
        }
        if existing_att.is_some() {
            return Err(DomainError::conflict("该账号已签到，请核对到场人数。"));
        }
        if let Some(expected) = booking_version
            && b_version != expected
        {
            return Err(DomainError::conflict("预约已变更，请核对当前人数。"));
        }
        if attendees > seats {
            return Err(DomainError::bad_request("签到人数不能超过报名人数。"));
        }
        ctx.db
            .prepare_cached(
                "INSERT INTO community_checkins(eventId,userId,attendees,adminId,checkedAt)
                 VALUES (?1,?2,?3,?4,?5)",
            )?
            .execute(params![id, user_id, attendees, ctx.user.id, now_ms()])?;
        ctx.db
            .prepare_cached(
                "UPDATE community_events SET checkedIn=max(coalesce(checkedIn,0),
                 (SELECT sum(attendees) FROM community_checkins WHERE eventId=?1)),
                 version=version+1 WHERE id=?1",
            )?
            .execute([&id])?;
        ctx.broadcast(&id, true)?;
        if target_user.role != "admin" {
            ctx.notify(&target_user.id, "community", &id)?;
        }
        Ok(json!({ "ok": true }))
    })
    .await
    .map(Json)
}

pub(super) async fn event_report_handler(account: Account, Path(id): Path<String>) -> JsonResult {
    run_community_read(account, true, move |ctx| {
        build_event_report(ctx.db, &id, &ctx.user.id)
    })
    .await
    .map(Json)
}

pub(super) async fn event_followup_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(&obj, &["revision", "plan", "confirmed"])?;
    let revision = obj
        .get("revision")
        .and_then(Value::as_str)
        .filter(|s| s.len() == 64)
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?
        .to_owned();
    let plan = req_str(&obj, "plan", 1, 4000)?;
    if obj.get("confirmed").and_then(Value::as_bool) != Some(true) {
        return Err(DomainError::bad_request(BAD_INPUT));
    }
    run_community_write(account, true, move |ctx| {
        let report = build_event_report(ctx.db, &id, &ctx.user.id)?;
        if report["revision"].as_str() != Some(revision.as_str()) {
            return Err(DomainError::conflict("会后报告已更新，请重新核对。"));
        }
        if report["plan"].as_str() == Some(plan.as_str()) {
            return Ok(json!({ "ok": true }));
        }
        if report["plan"].is_string() {
            return Err(DomainError::conflict("已确认其他跟进计划，请刷新查看。"));
        }
        let generated_at = report["generatedAt"].as_i64().unwrap_or_else(now_ms);
        ctx.db
            .prepare_cached(
                "INSERT INTO community_event_plans(eventId,adminId,revision,plan,confirmedAt)
                 VALUES (?1,?2,?3,?4,?5)",
            )?
            .execute(params![id, ctx.user.id, revision, plan, generated_at])?;
        ctx.notify(&ctx.user.id, "community", &id)?;
        Ok(json!({ "ok": true }))
    })
    .await
    .map(Json)
}
