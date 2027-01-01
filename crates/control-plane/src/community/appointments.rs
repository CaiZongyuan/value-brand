use std::collections::{HashMap, HashSet};

use axum::{Json, body::Bytes, http::StatusCode};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{
    BAD_INPUT, CONFLICT_MSG, CommunityCtx, check_keys, membership, parse_json_object, req_int_range,
    req_nonneg_int, require_change, run_community_read, run_community_write,
};
use crate::{
    INTERNAL_ERROR, User,
    social::{Account, DomainError, JsonResult, now_ms},
};

const APPOINTMENT_TOOL_NAME: &str = "community_appointment";
const MAX_START_MS: i64 = 253_402_300_799_999;
const DEVICE_ONLINE_WINDOW_MS: i64 = 36_000;

fn denied() -> DomainError {
    DomainError::forbidden("账号授权已失效")
}

fn conflict() -> DomainError {
    DomainError::conflict(CONFLICT_MSG)
}

#[derive(Clone, Debug)]
struct Publication {
    enabled: bool,
    content_version: i64,
    start: Option<i64>,
}

#[derive(Clone, Debug)]
struct Grant {
    member_id: String,
    coach_id: String,
    grant_id: String,
}

#[derive(Clone, Debug)]
struct AppointmentRow {
    id: String,
    grant_id: String,
    member_id: String,
    coach_id: String,
    start: i64,
    content_version: i64,
    version: i64,
    status: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum AppointmentSource {
    Button,
    #[serde(rename_all = "camelCase")]
    Assistant {
        run_id: String,
        call_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Project {
        project_id: String,
        version: i64,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppointmentCommand {
    actor_id: String,
    grant_id: String,
    member_version: i64,
    coach_version: i64,
    content_version: i64,
    start: i64,
    counterpart: String,
    action: String,
    appointment_id: Option<String>,
    expected_version: i64,
}

#[derive(Clone, Debug, Serialize)]
struct ReviewPayload {
    source: AppointmentSource,
    command: AppointmentCommand,
}

fn review_fingerprint(review: &ReviewPayload) -> Result<String, DomainError> {
    let bytes = serde_json::to_vec(review).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

fn parse_start_ms(obj: &serde_json::Map<String, Value>, key: &str) -> Result<i64, DomainError> {
    let v = req_int_range(obj, key, 1, MAX_START_MS)?;
    if v % 60_000 != 0 {
        return Err(DomainError::bad_request(BAD_INPUT));
    }
    Ok(v)
}

fn parse_id_str(obj: &serde_json::Map<String, Value>, key: &str, max: usize) -> Result<String, DomainError> {
    let s = obj
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= max)
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
    Ok(s.to_owned())
}

fn parse_uuid_str(obj: &serde_json::Map<String, Value>, key: &str) -> Result<String, DomainError> {
    let s = obj
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| Uuid::parse_str(s).is_ok())
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
    Ok(s.to_owned())
}

fn parse_source(val: Option<&Value>) -> Result<AppointmentSource, DomainError> {
    let obj = val
        .and_then(Value::as_object)
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
    match obj.get("kind").and_then(Value::as_str) {
        Some("button") => {
            check_keys(obj, &["kind"])?;
            Ok(AppointmentSource::Button)
        }
        Some("assistant") => {
            check_keys(obj, &["kind", "runId", "callId"])?;
            Ok(AppointmentSource::Assistant {
                run_id: parse_id_str(obj, "runId", 160)?,
                call_id: parse_id_str(obj, "callId", 512)?,
            })
        }
        Some("project") => {
            check_keys(obj, &["kind", "projectId", "version"])?;
            Ok(AppointmentSource::Project {
                project_id: parse_id_str(obj, "projectId", 160)?,
                version: req_int_range(obj, "version", 1, 9_007_199_254_740_991)?,
            })
        }
        _ => Err(DomainError::bad_request(BAD_INPUT)),
    }
}

fn parse_command(val: Option<&Value>) -> Result<AppointmentCommand, DomainError> {
    let obj = val
        .and_then(Value::as_object)
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
    check_keys(
        obj,
        &[
            "actorId",
            "grantId",
            "memberVersion",
            "coachVersion",
            "contentVersion",
            "start",
            "counterpart",
            "action",
            "appointmentId",
            "expectedVersion",
        ],
    )?;
    let actor_id = parse_id_str(obj, "actorId", 160)?;
    let grant_id = parse_uuid_str(obj, "grantId")?;
    let member_version = req_nonneg_int(obj, "memberVersion")?;
    let coach_version = req_nonneg_int(obj, "coachVersion")?;
    let content_version = req_nonneg_int(obj, "contentVersion")?;
    let start = parse_start_ms(obj, "start")?;
    let counterpart = parse_id_str(obj, "counterpart", 256)?;
    let action = match obj.get("action").and_then(Value::as_str) {
        Some(a @ ("apply" | "approve")) => a.to_owned(),
        _ => return Err(DomainError::bad_request(BAD_INPUT)),
    };
    let appointment_id = match obj.get("appointmentId") {
        Some(Value::Null) => None,
        Some(_) => Some(parse_uuid_str(obj, "appointmentId")?),
        None => return Err(DomainError::bad_request(BAD_INPUT)),
    };
    let expected_version = req_nonneg_int(obj, "expectedVersion")?;
    Ok(AppointmentCommand {
        actor_id,
        grant_id,
        member_version,
        coach_version,
        content_version,
        start,
        counterpart,
        action,
        appointment_id,
        expected_version,
    })
}

fn read_publication(db: &Connection) -> Result<Publication, DomainError> {
    let row = db
        .prepare_cached(
            "SELECT enabled, contentVersion, start FROM community_appointment_plugin WHERE id=1",
        )?
        .query_row([], |r| {
            Ok(Publication {
                enabled: r.get::<_, i64>(0)? != 0,
                content_version: r.get(1)?,
                start: r.get(2)?,
            })
        })
        .optional()?;
    Ok(row.unwrap_or(Publication {
        enabled: false,
        content_version: 0,
        start: None,
    }))
}

fn grants_for(db: &Connection, user_id: &str) -> Result<Vec<Grant>, DomainError> {
    let mut stmt = db.prepare_cached(
        "SELECT memberId, coachId, grantId FROM community_appointment_grants
         WHERE coachId IS NOT NULL AND (memberId=?1 OR coachId=?1)",
    )?;
    let rows = stmt
        .query_map([user_id], |r| {
            Ok(Grant {
                member_id: r.get(0)?,
                coach_id: r.get(1)?,
                grant_id: r.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

pub(crate) fn visible_for_user(db: &Connection, user: &User) -> Result<bool, DomainError> {
    if user.role == "admin" {
        return Ok(true);
    }
    let pub_state = read_publication(db)?;
    if !pub_state.enabled {
        return Ok(false);
    }
    if !grants_for(db, &user.id)?.is_empty() {
        return Ok(true);
    }
    Ok(db
        .prepare_cached("SELECT 1 FROM community_appointments WHERE memberId=?1 LIMIT 1")?
        .exists([&user.id])?)
}

fn open_slot(db: &Connection, pub_state: &Publication, grant: &Grant) -> Result<bool, DomainError> {
    let Some(start) = pub_state.start else {
        return Ok(false);
    };
    if start <= now_ms() {
        return Ok(false);
    }
    let busy = db
        .prepare_cached(
            "SELECT 1 FROM community_appointments WHERE start=?1 AND
             ((coachId=?2 AND status='approved') OR (memberId=?3 AND status IN ('pending','approved')))",
        )?
        .exists(params![start, grant.coach_id, grant.member_id])?;
    Ok(!busy)
}

fn notify_many(ctx: &CommunityCtx<'_>, ids: impl IntoIterator<Item = String>) -> Result<(), DomainError> {
    let mut seen = HashSet::new();
    for id in ids {
        if seen.insert(id.clone()) {
            ctx.notify(&id, "community", "appointments")?;
        }
    }
    Ok(())
}

fn build_page(ctx: &CommunityCtx<'_>) -> Result<Value, DomainError> {
    let plugin = read_publication(ctx.db)?;
    if !plugin.enabled {
        return Ok(json!({
            "enabled": false,
            "contentVersion": plugin.content_version,
            "start": plugin.start,
            "coach": Value::Null,
            "actions": [],
            "records": [],
        }));
    }
    let users_list = ctx.all_users()?;
    let users: HashMap<String, (String, String)> = users_list
        .into_iter()
        .map(|u| (u.id, (u.name, u.role)))
        .collect();
    let grants: Vec<Grant> = grants_for(ctx.db, &ctx.user.id)?
        .into_iter()
        .filter(|g| {
            users.get(&g.member_id).is_some_and(|(_, role)| role == "user")
                && users.contains_key(&g.coach_id)
        })
        .collect();
    let visible_start = if grants.is_empty() && ctx.user.role != "admin" {
        None
    } else {
        plugin.start
    };
    let active_by_grant: HashMap<&str, &Grant> =
        grants.iter().map(|g| (g.grant_id.as_str(), g)).collect();
    let own = grants.iter().find(|g| g.member_id == ctx.user.id);

    let mut stmt = ctx.db.prepare_cached(
        "SELECT id,grantId,memberId,coachId,start,contentVersion,version,status
         FROM community_appointments WHERE memberId=?1 OR coachId=?1
         ORDER BY start DESC, rowid DESC",
    )?;
    let rows: Vec<AppointmentRow> = stmt
        .query_map([&ctx.user.id], |r| {
            Ok(AppointmentRow {
                id: r.get(0)?,
                grant_id: r.get(1)?,
                member_id: r.get(2)?,
                coach_id: r.get(3)?,
                start: r.get(4)?,
                content_version: r.get(5)?,
                version: r.get(6)?,
                status: r.get(7)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    let now = now_ms();
    let make_action = |grant: &Grant,
                       counterpart: &str,
                       start: i64,
                       row: Option<&AppointmentRow>|
     -> Result<Value, DomainError> {
        let (_, _, mv) = membership(ctx.db, &grant.member_id)?;
        let (_, _, cv) = membership(ctx.db, &grant.coach_id)?;
        Ok(json!({
            "actorId": ctx.user.id,
            "grantId": grant.grant_id,
            "memberVersion": mv,
            "coachVersion": cv,
            "contentVersion": plugin.content_version,
            "start": start,
            "counterpart": counterpart,
            "action": if row.is_some() { "approve" } else { "apply" },
            "appointmentId": row.map(|r| r.id.as_str()),
            "expectedVersion": row.map_or(0, |r| r.version),
        }))
    };

    let mut coach_name: Option<String> = None;
    let mut actions: Vec<Value> = Vec::new();
    if let Some(own_grant) = own
        && let Some(start) = plugin.start
    {
        let name = users
            .get(&own_grant.coach_id)
            .map(|(n, _)| n.clone())
            .unwrap_or_default();
        if open_slot(ctx.db, &plugin, own_grant)? {
            actions.push(make_action(own_grant, &name, start, None)?);
        }
        coach_name = Some(name);
    }

    let mut records: Vec<Value> = Vec::new();
    for row in &rows {
        let is_member = row.member_id == ctx.user.id && ctx.user.role == "user";
        let grant = active_by_grant.get(row.grant_id.as_str()).copied();
        if !is_member && grant.is_none_or(|g| g.coach_id != ctx.user.id) {
            continue;
        }
        let other_id = if is_member {
            &row.coach_id
        } else {
            &row.member_id
        };
        let counterpart = users
            .get(other_id)
            .map(|(n, _)| n.as_str())
            .unwrap_or("");
        records.push(json!({
            "id": row.id,
            "start": row.start,
            "version": row.version,
            "status": row.status,
            "contentVersion": row.content_version,
            "role": if is_member { "member" } else { "coach" },
            "counterpart": counterpart,
        }));
        if !is_member
            && let Some(g) = grant
            && row.status == "pending"
            && row.start > now
        {
            actions.push(make_action(g, counterpart, row.start, Some(row))?);
        }
    }
    Ok(json!({
        "enabled": true,
        "contentVersion": plugin.content_version,
        "start": visible_start,
        "coach": coach_name,
        "actions": actions,
        "records": records,
    }))
}

fn authorize_command(
    ctx: &CommunityCtx<'_>,
    cmd: &AppointmentCommand,
) -> Result<(Publication, Grant), DomainError> {
    let plugin = read_publication(ctx.db)?;
    if cmd.actor_id != ctx.user.id || !plugin.enabled {
        return Err(denied());
    }
    let grant = ctx
        .db
        .prepare_cached(
            "SELECT memberId, coachId, grantId FROM community_appointment_grants
             WHERE grantId=?1 AND coachId IS NOT NULL",
        )?
        .query_row([&cmd.grant_id], |r| {
            Ok(Grant {
                member_id: r.get(0)?,
                coach_id: r.get(1)?,
                grant_id: r.get(2)?,
            })
        })
        .optional()?
        .ok_or_else(denied)?;
    let applying = cmd.action == "apply";
    let expected_actor = if applying {
        &grant.member_id
    } else {
        &grant.coach_id
    };
    if expected_actor != &ctx.user.id {
        return Err(denied());
    }
    let users = ctx.all_users()?;
    let member = users
        .iter()
        .find(|u| u.role == "user" && u.id == grant.member_id)
        .ok_or_else(denied)?;
    let coach = users
        .iter()
        .find(|u| u.id == grant.coach_id)
        .ok_or_else(denied)?;
    let (_, _, mv) = membership(ctx.db, &member.id)?;
    let (_, _, cv) = membership(ctx.db, &coach.id)?;
    let expected_counterpart = if applying { &coach.name } else { &member.name };
    if cmd.content_version != plugin.content_version
        || cmd.member_version != mv
        || cmd.coach_version != cv
        || &cmd.counterpart != expected_counterpart
    {
        return Err(conflict());
    }
    Ok((plugin, grant))
}

fn check_assistant_source(
    ctx: &CommunityCtx<'_>,
    review: &ReviewPayload,
) -> Result<(), DomainError> {
    let AppointmentSource::Assistant { run_id, call_id } = &review.source else {
        return Ok(());
    };
    if !ctx.db.table_exists(None, "agent_device_steps")? {
        return Err(denied());
    }
    let latest = ctx
        .db
        .prepare_cached(
            "SELECT d.id AS deviceId, s.result FROM chat_runs r
             JOIN chat_execution e ON e.sourceId=r.sourceId
             JOIN device_registrations d ON d.id=e.deviceId AND d.userId=r.requesterId
             JOIN agent_runs a ON a.runId=r.id AND a.requester=r.requesterId
             JOIN agent_device_steps s ON s.runId=r.id AND s.step GLOB 'round:*'
             WHERE r.id=?1 AND r.requesterId=?2 AND r.status='running' AND d.sessionId=?3
               AND json_extract(a.progress,'$.status')='running'
               AND json_extract(a.progress,'$.runtime')='device'
               AND NOT EXISTS (SELECT 1 FROM agent_device_steps WHERE runId=r.id AND step IN ('finish','tool:' || ?4))
             ORDER BY s.rowid DESC LIMIT 1",
        )?
        .query_row(
            params![run_id, ctx.user.id, ctx.session_id, call_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
        )
        .optional()?;
    let Some((device_id, Some(result_json))) = latest else {
        return Err(denied());
    };
    // Verify device online & authorized for community_appointment tool.
    let dev = ctx
        .db
        .prepare_cached(
            "SELECT d.presence, d.lastSeen, d.tools FROM device_registrations d
             JOIN auth_session s ON s.id=d.sessionId AND s.userId=d.userId
             WHERE d.userId=?1 AND d.id=?2 AND julianday(s.expiresAt)>julianday('now')",
        )?
        .query_row([&ctx.user.id, &device_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .optional()?
        .ok_or_else(denied)?;
    let online = dev.0 == "foreground" && dev.1 + DEVICE_ONLINE_WINDOW_MS > now_ms();
    let tools: Vec<String> = serde_json::from_str(&dev.2).unwrap_or_default();
    if !online || !tools.iter().any(|t| t == APPOINTMENT_TOOL_NAME) {
        return Err(denied());
    }
    let turn: Value = serde_json::from_str(&result_json).map_err(|_| denied())?;
    let call = turn["content"]
        .as_array()
        .and_then(|arr| {
            arr.iter().find(|item| {
                item["type"].as_str() == Some("toolCall")
                    && item["id"].as_str() == Some(call_id.as_str())
            })
        })
        .ok_or_else(denied)?;
    if call["name"].as_str() != Some(APPOINTMENT_TOOL_NAME) {
        return Err(denied());
    }
    let args = call["arguments"].as_object().ok_or_else(denied)?;
    for k in args.keys() {
        if !matches!(k.as_str(), "action" | "appointmentId" | "contentVersion") {
            return Err(denied());
        }
    }
    if args.get("action").and_then(Value::as_str) != Some(review.command.action.as_str()) {
        return Err(denied());
    }
    if let Some(aid) = args.get("appointmentId")
        && aid.as_str() != review.command.appointment_id.as_deref()
    {
        return Err(denied());
    }
    if let Some(cv) = args.get("contentVersion")
        && cv.as_i64() != Some(review.command.content_version)
    {
        return Err(denied());
    }
    Ok(())
}

fn check_available(
    db: &Connection,
    plugin: &Publication,
    grant: &Grant,
    cmd: &AppointmentCommand,
) -> Result<(), DomainError> {
    if cmd.action == "apply" {
        if cmd.appointment_id.is_some()
            || cmd.expected_version != 0
            || Some(cmd.start) != plugin.start
            || !open_slot(db, plugin, grant)?
        {
            return Err(conflict());
        }
        return Ok(());
    }
    let exists = cmd.start > now_ms()
        && db
            .prepare_cached(
                "SELECT 1 FROM community_appointments
                 WHERE id=?1 AND grantId=?2 AND start=?3 AND version=?4 AND status='pending'",
            )?
            .exists(params![
                cmd.appointment_id,
                grant.grant_id,
                cmd.start,
                cmd.expected_version
            ])?;
    if !exists {
        return Err(conflict());
    }
    Ok(())
}

fn apply_appointment(
    ctx: &CommunityCtx<'_>,
    grant: &Grant,
    cmd: &AppointmentCommand,
) -> Result<Value, DomainError> {
    let mut affected = vec![grant.member_id.clone(), grant.coach_id.clone()];
    let id = cmd
        .appointment_id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let now = now_ms();
    if cmd.action == "apply" {
        ctx.db
            .prepare_cached(
                "INSERT INTO community_appointments
                 (id,grantId,memberId,coachId,start,contentVersion,appliedAt)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
            )?
            .execute(params![
                id,
                grant.grant_id,
                grant.member_id,
                grant.coach_id,
                cmd.start,
                cmd.content_version,
                now
            ])?;
    } else {
        let changed = ctx
            .db
            .prepare_cached(
                "UPDATE community_appointments SET status='approved',approvedAt=?1,version=version+1
                 WHERE id=?2 AND grantId=?3 AND version=?4 AND status='pending'",
            )?
            .execute(params![now, id, grant.grant_id, cmd.expected_version])?;
        require_change(changed)?;
        let mut stmt = ctx.db.prepare_cached(
            "UPDATE community_appointments SET status='full',version=version+1
             WHERE coachId=?1 AND start=?2 AND status='pending' RETURNING memberId",
        )?;
        let competing: Vec<String> = stmt
            .query_map(params![grant.coach_id, cmd.start], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        affected.extend(competing);
    }
    notify_many(ctx, affected)?;
    Ok(json!({
        "id": id,
        "start": cmd.start,
        "status": if cmd.action == "apply" { "pending" } else { "approved" },
        "version": cmd.expected_version + 1,
    }))
}

// --- HTTP Handlers ---

pub(super) async fn admin_get_handler(account: Account) -> JsonResult {
    run_community_read(account, true, |ctx| {
        let plugin = read_publication(ctx.db)?;
        let users = ctx.all_users()?;
        let mut stmt = ctx
            .db
            .prepare_cached("SELECT memberId, coachId, version FROM community_appointment_grants")?;
        let mut by_member: HashMap<String, (Option<String>, i64)> = HashMap::new();
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            by_member.insert(r.get(0)?, (r.get(1)?, r.get(2)?));
        }
        let people: Vec<Value> = users
            .iter()
            .map(|u| json!({ "id": u.id, "name": u.name }))
            .collect();
        let members: Vec<Value> = users
            .iter()
            .filter(|u| u.role == "user")
            .map(|u| {
                let (coach_id, version) = by_member
                    .get(&u.id)
                    .cloned()
                    .unwrap_or((None, 0));
                json!({
                    "id": u.id,
                    "name": u.name,
                    "coachId": coach_id,
                    "version": version,
                })
            })
            .collect();
        Ok(json!({
            "enabled": plugin.enabled,
            "contentVersion": plugin.content_version,
            "start": plugin.start,
            "people": people,
            "members": members,
        }))
    })
    .await
    .map(Json)
}

enum AdminSettingAction {
    Publish {
        content_version: i64,
        start: i64,
    },
    Disable {
        content_version: i64,
    },
    Assign {
        member_id: String,
        coach_id: Option<String>,
        version: i64,
    },
}

pub(super) async fn admin_post_handler(account: Account, body: Bytes) -> JsonResult {
    let obj = parse_json_object(&body)?;
    let setting = match obj.get("action").and_then(Value::as_str) {
        Some("publish") => {
            check_keys(&obj, &["action", "contentVersion", "start"])?;
            AdminSettingAction::Publish {
                content_version: req_nonneg_int(&obj, "contentVersion")?,
                start: parse_start_ms(&obj, "start")?,
            }
        }
        Some("disable") => {
            check_keys(&obj, &["action", "contentVersion"])?;
            AdminSettingAction::Disable {
                content_version: req_nonneg_int(&obj, "contentVersion")?,
            }
        }
        Some("assign") => {
            check_keys(&obj, &["action", "memberId", "coachId", "version"])?;
            let member_id = parse_id_str(&obj, "memberId", 160)?;
            let coach_id = match obj.get("coachId") {
                Some(Value::Null) => None,
                Some(_) => Some(parse_id_str(&obj, "coachId", 160)?),
                None => return Err(DomainError::bad_request(BAD_INPUT)),
            };
            let version = req_nonneg_int(&obj, "version")?;
            AdminSettingAction::Assign {
                member_id,
                coach_id,
                version,
            }
        }
        _ => return Err(DomainError::bad_request(BAD_INPUT)),
    };

    run_community_write(account, true, move |ctx| {
        let users = ctx.all_users()?;
        match setting {
            AdminSettingAction::Publish {
                content_version,
                start,
            } => {
                if start <= now_ms() {
                    return Err(DomainError::bad_request("请设置未来的活动时间。"));
                }
                let changed = ctx
                    .db
                    .prepare_cached(
                        "UPDATE community_appointment_plugin
                         SET enabled=1, start=?1, contentVersion=contentVersion+1
                         WHERE id=1 AND contentVersion=?2",
                    )?
                    .execute(params![start, content_version])?;
                require_change(changed)?;
                notify_many(ctx, users.into_iter().map(|u| u.id))?;
            }
            AdminSettingAction::Disable { content_version } => {
                let changed = ctx
                    .db
                    .prepare_cached(
                        "UPDATE community_appointment_plugin
                         SET enabled=0, start=NULL, contentVersion=contentVersion+1
                         WHERE id=1 AND contentVersion=?1",
                    )?
                    .execute([content_version])?;
                require_change(changed)?;
                notify_many(ctx, users.into_iter().map(|u| u.id))?;
            }
            AdminSettingAction::Assign {
                member_id,
                coach_id,
                version,
            } => {
                if !users.iter().any(|u| u.role == "user" && u.id == member_id)
                    || coach_id.as_deref() == Some(member_id.as_str())
                    || coach_id
                        .as_deref()
                        .is_some_and(|cid| !users.iter().any(|u| u.id == cid))
                {
                    return Err(denied());
                }
                let previous = ctx
                    .db
                    .prepare_cached(
                        "SELECT coachId, version FROM community_appointment_grants WHERE memberId=?1",
                    )?
                    .query_row([&member_id], |r| {
                        Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?))
                    })
                    .optional()?;
                let (prev_coach, prev_ver) = previous.unwrap_or((None, 0));
                if prev_ver != version {
                    return Err(conflict());
                }
                if prev_coach == coach_id {
                    return Ok(json!({ "ok": true }));
                }
                ctx.db
                    .prepare_cached(
                        "INSERT INTO community_appointment_grants(memberId,coachId,grantId,version)
                         VALUES (?1,?2,?3,1)
                         ON CONFLICT(memberId) DO UPDATE SET
                           coachId=excluded.coachId, grantId=excluded.grantId, version=version+1",
                    )?
                    .execute(params![member_id, coach_id, Uuid::new_v4().to_string()])?;
                ctx.db
                    .prepare_cached(
                        "UPDATE community_appointments SET status='revoked',version=version+1
                         WHERE memberId=?1 AND status='pending'",
                    )?
                    .execute([&member_id])?;
                let targets: Vec<String> = users
                    .into_iter()
                    .filter(|u| {
                        u.role == "admin"
                            || u.id == member_id
                            || coach_id.as_deref() == Some(u.id.as_str())
                            || prev_coach.as_deref() == Some(u.id.as_str())
                    })
                    .map(|u| u.id)
                    .collect();
                notify_many(ctx, targets)?;
            }
        }
        Ok(json!({ "ok": true }))
    })
    .await
    .map(Json)
}

pub(super) async fn member_get_handler(account: Account) -> JsonResult {
    run_community_read(account, false, build_page)
        .await
        .map(Json)
}

pub(super) async fn prepare_handler(account: Account, body: Bytes) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(&obj, &["source", "command"])?;
    let source = parse_source(obj.get("source"))?;
    let command = parse_command(obj.get("command"))?;
    let review = ReviewPayload { source, command };
    run_community_write(account, false, move |ctx| {
        let now = now_ms();
        ctx.db
            .prepare_cached(
                "DELETE FROM community_appointment_operations WHERE receipt IS NULL AND expiresAt<=?1",
            )?
            .execute([now])?;
        let (plugin, grant) = authorize_command(ctx, &review.command)?;
        check_available(ctx.db, &plugin, &grant, &review.command)?;
        check_assistant_source(ctx, &review)?;
        let pending: i64 = ctx
            .db
            .prepare_cached(
                "SELECT count(*) FROM community_appointment_operations WHERE receipt IS NULL AND actorId=?1",
            )?
            .query_row([&ctx.user.id], |r| r.get(0))?;
        if pending >= 32 {
            return Err(DomainError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "插件请求过多，请稍后重试",
            ));
        }
        let request_id = Uuid::new_v4().to_string();
        let expires_at = now + 120_000;
        let source_kind = match review.source {
            AppointmentSource::Button => "button",
            AppointmentSource::Assistant { .. } => "assistant",
            AppointmentSource::Project { .. } => "project",
        };
        let scope = review_fingerprint(&review)?;
        ctx.db
            .prepare_cached(
                "INSERT INTO community_appointment_operations
                 (requestId,actorId,sessionId,source,scope,expiresAt,receipt)
                 VALUES (?1,?2,?3,?4,?5,?6,NULL)",
            )?
            .execute(params![
                request_id,
                ctx.user.id,
                ctx.session_id,
                source_kind,
                scope,
                expires_at
            ])?;
        Ok(json!({ "requestId": request_id, "expiresAt": expires_at }))
    })
    .await
    .map(Json)
}

pub(super) async fn submit_handler(account: Account, body: Bytes) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(&obj, &["source", "command", "requestId", "confirmed"])?;
    let source = parse_source(obj.get("source"))?;
    let command = parse_command(obj.get("command"))?;
    let request_id = parse_uuid_str(&obj, "requestId")?;
    if obj.get("confirmed").and_then(Value::as_bool) != Some(true) {
        return Err(DomainError::bad_request(BAD_INPUT));
    }
    let review = ReviewPayload { source, command };
    run_community_write(account, false, move |ctx| {
        let (plugin, grant) = authorize_command(ctx, &review.command)?;
        let ticket = ctx
            .db
            .prepare_cached(
                "SELECT scope,expiresAt,receipt FROM community_appointment_operations
                 WHERE requestId=?1 AND actorId=?2 AND sessionId=?3",
            )?
            .query_row([&request_id, &ctx.user.id, ctx.session_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .optional()?;
        let expected_scope = review_fingerprint(&review)?;
        let Some((scope, expires_at, existing_receipt)) = ticket else {
            return Err(denied());
        };
        if scope != expected_scope {
            return Err(denied());
        }
        if let Some(receipt_json) = existing_receipt {
            let receipt: Value = serde_json::from_str(&receipt_json)
                .map_err(|_| DomainError::from(INTERNAL_ERROR))?;
            return Ok(receipt);
        }
        if expires_at <= now_ms() {
            return Err(denied());
        }
        check_available(ctx.db, &plugin, &grant, &review.command)?;
        check_assistant_source(ctx, &review)?;
        let receipt = apply_appointment(ctx, &grant, &review.command)?;
        let receipt_json =
            serde_json::to_string(&receipt).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        ctx.db
            .prepare_cached(
                "UPDATE community_appointment_operations SET receipt=?1 WHERE requestId=?2",
            )?
            .execute([&receipt_json, &request_id])?;
        Ok(receipt)
    })
    .await
    .map(Json)
}
