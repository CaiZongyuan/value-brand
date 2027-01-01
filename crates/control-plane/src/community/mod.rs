//! Community domain module (ADR 0009 feature-gated: zero routes when disabled or on `blank` template).
pub(crate) mod appointments;
pub(crate) mod events;
pub(crate) mod polls;
pub(crate) mod reports;
pub(crate) mod requests;
#[cfg(test)]
mod tests;

use std::collections::HashSet;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, RawQuery},
    routing::{get, post},
};
use chrono::{DateTime, Datelike, NaiveDate, Timelike};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

use crate::{
    ApiError, INTERNAL_ERROR, Snapshot, User,
    personal::{AssistantDefaults, personalized_fields},
    social::{Account, DomainError, JsonResult, notify_user, now_ms},
};

pub(crate) const TIME_ZONE: &str = "Asia/Shanghai";
pub(crate) const HOUR_MS: i64 = 3_600_000;
pub(crate) const DAY_MS: i64 = 24 * HOUR_MS;
pub(crate) const BAD_INPUT: &str = "提交内容不完整或格式有误，请检查后重试。";
pub(crate) const CONFLICT_MSG: &str = "内容已更新，请重新查看后再提交。";

/// Evaluates ADR 0009 community module activation for given product and `MODULES` env values.
/// - `MODULES=empty` -> disabled
/// - `MODULES` non-empty and != `empty` -> enabled
/// - Otherwise `VALUE_BRAND_PRODUCT=blank` -> disabled, `vivian`/unset -> enabled.
pub fn community_enabled_with(product: Option<&str>, modules: Option<&str>) -> bool {
    if let Some(m) = modules.filter(|s| !s.is_empty()) {
        return m != "empty";
    }
    match product.filter(|s| !s.is_empty()) {
        Some("blank") => false,
        Some("vivian") | None => true,
        _ => false,
    }
}

/// Checks current process environment (`VALUE_BRAND_PRODUCT` & `MODULES`) for ADR 0009 gating.
pub fn community_enabled() -> bool {
    community_enabled_with(
        std::env::var("VALUE_BRAND_PRODUCT").ok().as_deref(),
        std::env::var("MODULES").ok().as_deref(),
    )
}

pub(crate) fn product_name() -> &'static str {
    match std::env::var("VALUE_BRAND_PRODUCT").ok().as_deref() {
        Some("blank") => "Value Brand",
        _ => "Fioly",
    }
}

/// Formats UTC epoch ms into `YYYY-MM-DDTHH:mm` in Asia/Shanghai (+08:00).
pub(crate) fn local_time_cn(ms: i64) -> String {
    let dt = DateTime::from_timestamp_millis(ms + 8 * HOUR_MS).expect("valid timestamp");
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}",
        dt.year(),
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute()
    )
}

/// Parses `YYYY-MM` start midnight in Asia/Shanghai (+08:00) into UTC epoch ms.
pub(crate) fn month_start_cn(month: &str) -> Option<i64> {
    if month.len() != 7 || &month[4..5] != "-" {
        return None;
    }
    let year: i32 = month[0..4].parse().ok()?;
    let mon: u32 = month[5..7].parse().ok()?;
    if !(1..=12).contains(&mon) {
        return None;
    }
    let date = NaiveDate::from_ymd_opt(year, mon, 1)?;
    let dt = date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis();
    Some(dt - 8 * HOUR_MS)
}

pub(crate) fn previous_month_cn(now: i64) -> String {
    let cur = &local_time_cn(now)[..7];
    let start = month_start_cn(cur).unwrap_or(now);
    local_time_cn(start - 1)[..7].to_owned()
}

pub(crate) fn parse_local_cn_datetime(raw: &str) -> Option<i64> {
    // Accepts `YYYY-MM-DDTHH:mm` or `YYYY-MM-DDTHH:mm:ss` in Asia/Shanghai (+08:00).
    let normalized = if raw.len() == 16 {
        format!("{raw}:00+08:00")
    } else if raw.len() == 19 {
        format!("{raw}+08:00")
    } else {
        return None;
    };
    DateTime::parse_from_rfc3339(&normalized)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub(crate) fn require_change(changes: usize) -> Result<(), DomainError> {
    if changes == 0 {
        return Err(DomainError::conflict(CONFLICT_MSG));
    }
    Ok(())
}

pub(crate) fn parse_json_object(
    bytes: &[u8],
) -> Result<serde_json::Map<String, Value>, DomainError> {
    let val: Value =
        serde_json::from_slice(bytes).map_err(|_| DomainError::bad_request(BAD_INPUT))?;
    match val {
        Value::Object(map) => Ok(map),
        _ => Err(DomainError::bad_request(BAD_INPUT)),
    }
}

pub(crate) fn check_keys(
    obj: &serde_json::Map<String, Value>,
    allowed: &[&str],
) -> Result<(), DomainError> {
    for k in obj.keys() {
        if !allowed.contains(&k.as_str()) {
            return Err(DomainError::bad_request(BAD_INPUT));
        }
    }
    Ok(())
}

pub(crate) fn req_str(
    obj: &serde_json::Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
) -> Result<String, DomainError> {
    let s = obj
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| {
            let len = s.encode_utf16().count();
            len >= min && len <= max
        })
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
    Ok(s.to_owned())
}

pub(crate) fn req_nonneg_int(
    obj: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<i64, DomainError> {
    obj.get(key)
        .and_then(Value::as_f64)
        .filter(|f| f.fract() == 0.0 && *f >= 0.0 && *f <= 9_007_199_254_740_991.0)
        .map(|f| f as i64)
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))
}

pub(crate) fn req_int_range(
    obj: &serde_json::Map<String, Value>,
    key: &str,
    min: i64,
    max: i64,
) -> Result<i64, DomainError> {
    obj.get(key)
        .and_then(Value::as_f64)
        .filter(|f| f.fract() == 0.0 && *f >= min as f64 && *f <= max as f64)
        .map(|f| f as i64)
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))
}

/// Seeds default community entries, upcoming events, and archive events when `community_events` is empty.
/// Never runs when community module is disabled (`ADR 0009`).
pub(crate) fn seed_defaults(db: &Connection) -> rusqlite::Result<()> {
    let has_events: bool = db
        .prepare("SELECT 1 FROM community_events LIMIT 1")?
        .exists([])?;
    if has_events {
        return Ok(());
    }
    let mut entry = db.prepare(
        "INSERT OR IGNORE INTO community_entries (id, kind, title, body, audience, groupName)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    for row in [
        (
            "preview",
            "benefit",
            "开幕前的私人预览",
            "每季可携两位朋友参加一次闭馆导览。请提前七天告诉顾问想看的展览与到访时间。",
            "group",
            "雅集会员",
        ),
        (
            "library",
            "benefit",
            "艺术书房借阅",
            "每月可借阅两册图录，保留三十天。由顾问安排到店自取或同城送还。",
            "public",
            "",
        ),
        (
            "studio",
            "benefit",
            "手艺人工作室探访",
            "可预约陶艺、织物或漆器工坊的半日驻留，顾问会先与主理人核对档期和材料费。",
            "group",
            "雅集会员",
        ),
        (
            "booking",
            "guide",
            "同行与改期",
            "活动开始前可在活动预约中调整人数或取消。每位会员最多预约四席。需要无障碍通道，请提前联系顾问。",
            "public",
            "",
        ),
        (
            "entrance",
            "guide",
            "预览入场指引",
            "预览场从西侧庭院入馆，凭顾问发来的预约姓名签到。可在一层服务台借用折叠椅。",
            "group",
            "雅集会员",
        ),
        (
            "reception",
            "guide",
            "接待手册",
            "礼宾台须在开场前四十八小时复核动线与到访人数，散场后由值班顾问核对签到表。",
            "internal",
            "",
        ),
    ] {
        entry.execute(params![row.0, row.1, row.2, row.3, row.4, row.5])?;
    }

    let now = now_ms();
    let today_str = &local_time_cn(now)[..10];
    let today = parse_local_cn_datetime(&format!("{today_str}T00:00")).unwrap_or(now);
    let weekday = DateTime::from_timestamp_millis(today + 8 * HOUR_MS)
        .map(|dt| dt.weekday().num_days_from_sunday() as i64)
        .unwrap_or(0);
    let this_saturday = today + (6 - weekday) * DAY_MS;
    let saturday = if this_saturday + 15 * HOUR_MS + 30 * 60_000 > now {
        this_saturday
    } else {
        this_saturday + 7 * DAY_MS
    };

    let mut ev = db.prepare(
        "INSERT OR IGNORE INTO community_events
         (id, title, category, start, location, description, capacity, checkedIn)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )?;
    ev.execute(params![
        "gallery",
        "光的间隙 · 私人导览",
        "展览",
        saturday + 15 * HOUR_MS + 30 * 60_000,
        "上海 · 西岸澄光艺术中心",
        "周六下午，和策展人走进三位女性艺术家的摄影世界。十二人专场，展厅设有无障碍通道。",
        12,
        Option::<i64>::None,
    ])?;
    ev.execute(params![
        "tea",
        "一盏春山 · 茶席沙龙",
        "沙龙",
        saturday + DAY_MS + 14 * HOUR_MS,
        "上海 · 衡山路栖迟书房",
        "与制茶师对饮三款单丛，听她讲述一片茶园的四季。席间配有当季茶点。",
        8,
        Option::<i64>::None,
    ])?;
    ev.execute(params![
        "strings",
        "暮色里的弦乐四重奏",
        "音乐会",
        saturday + 7 * DAY_MS + 19 * HOUR_MS,
        "上海 · 苏河畔白厅",
        "围坐在演奏者身边，听一场近距离的室内乐。演出结束后，四位乐手会留下来和大家聊聊选曲。",
        18,
        Option::<i64>::None,
    ])?;

    let past = month_start_cn(&previous_month_cn(now)).unwrap_or(today - 30 * DAY_MS);
    let history: [(&str, &str, i64, Option<i64>); 5] = [
        ("纸上花园", "展览", 12, Some(9)),
        ("收藏家的书房", "沙龙", 10, Some(6)),
        ("留白与石", "展览", 8, Some(7)),
        ("古谱新声", "音乐会", 0, Some(0)),
        ("湖畔观鸟", "户外", 6, None),
    ];
    for (idx, (title, category, seats, checked_in)) in history.iter().enumerate() {
        let id = format!("archive-{idx}");
        ev.execute(params![
            id,
            title,
            category,
            past + (idx as i64 * 5 + 2) * DAY_MS + 14 * HOUR_MS,
            "上海",
            "",
            20,
            checked_in,
        ])?;
        if *seats > 0 {
            db.execute(
                "INSERT OR IGNORE INTO community_bookings(eventId,userId,seats) VALUES (?1,?2,?3)",
                params![id, "demo:guests", seats],
            )?;
        }
    }
    Ok(())
}

/// Initializes default community records on startup when community is enabled.
#[allow(dead_code)]
pub(crate) fn initialize(state: &Snapshot) -> Result<(), ApiError> {
    if !state.community {
        return Ok(());
    }
    let mut db = state.write_connection()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    seed_defaults(&tx)?;
    tx.commit()?;
    Ok(())
}

#[derive(Clone, Debug)]
pub(crate) struct AccountRow {
    pub id: String,
    pub name: String,
    pub role: String,
}

pub(crate) struct CommunityCtx<'a> {
    pub db: &'a Connection,
    pub user: &'a User,
    pub session_id: &'a str,
    pub community: bool,
}

impl<'a> CommunityCtx<'a> {
    pub(crate) fn all_users(&self) -> Result<Vec<AccountRow>, DomainError> {
        let mut stmt = self.db.prepare_cached(
            "SELECT id, name, CASE WHEN role='admin' THEN 'admin' ELSE 'user' END
             FROM auth_user ORDER BY rowid",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(AccountRow {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    role: row.get(2)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    pub(crate) fn notify(&self, user_id: &str, kind: &str, key: &str) -> Result<(), DomainError> {
        notify_user(self.db, user_id, kind, key)
    }

    pub(crate) fn broadcast(&self, key: &str, admin_only: bool) -> Result<(), DomainError> {
        for u in self.all_users()? {
            if !admin_only || u.role == "admin" {
                self.notify(&u.id, "community", key)?;
            }
        }
        Ok(())
    }
}

pub(crate) fn membership(
    db: &Connection,
    user_id: &str,
) -> Result<(String, Option<String>, i64), DomainError> {
    let row = db
        .prepare_cached(
            "SELECT groupName, advisorId, version FROM community_members WHERE userId=?1",
        )?
        .query_row([user_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .optional()?;
    Ok(row.unwrap_or_else(|| ("雅集会员".to_owned(), None, 0)))
}

pub(crate) fn member_for(
    db: &Connection,
    user: &AccountRow,
    users: &[AccountRow],
) -> Result<Value, DomainError> {
    let (group_name, advisor_id, version) = membership(db, &user.id)?;
    let advisors: Vec<&AccountRow> = users
        .iter()
        .filter(|item| item.role == "admin" && item.id != user.id)
        .collect();
    let advisor = if version > 0 {
        advisor_id
            .as_deref()
            .and_then(|aid| advisors.iter().find(|a| a.id == aid).copied())
    } else {
        advisors.first().copied()
    };
    Ok(json!({
        "id": user.id,
        "name": user.name,
        "groupName": group_name,
        "advisor": advisor.map(|a| json!({ "id": a.id, "name": a.name })),
        "version": version,
    }))
}

pub(crate) fn visible_entries(
    db: &Connection,
    scope: &str,
    group_name: &str,
) -> Result<Vec<Value>, DomainError> {
    let mut stmt = db.prepare_cached(
        "SELECT id,kind,title,body,audience,groupName,version FROM community_entries
         WHERE audience='public' OR ?1='ops'
            OR (audience='group' AND ?1='private' AND groupName=?2)
         ORDER BY rowid",
    )?;
    let rows = stmt
        .query_map([scope, group_name], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "kind": row.get::<_, String>(1)?,
                "title": row.get::<_, String>(2)?,
                "body": row.get::<_, String>(3)?,
                "audience": row.get::<_, String>(4)?,
                "groupName": row.get::<_, String>(5)?,
                "version": row.get::<_, i64>(6)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

pub(crate) fn upcoming_events(db: &Connection, user_id: &str) -> Result<Vec<Value>, DomainError> {
    let mut stmt = db.prepare_cached(
        "SELECT e.id, e.title, e.start, e.category, e.location, e.description, e.capacity,
                e.capacity - COALESCE(SUM(b.seats),0) AS remaining,
                COALESCE(MAX(b.seats) FILTER (WHERE b.userId=?1),0) AS seats,
                COALESCE(MAX(b.version) FILTER (WHERE b.userId=?1),0) AS version
         FROM community_events e LEFT JOIN community_bookings b ON b.eventId=e.id
         WHERE e.start > ?2 GROUP BY e.id ORDER BY e.start",
    )?;
    let rows = stmt
        .query_map(params![user_id, now_ms()], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, String>(1)?,
                "start": row.get::<_, i64>(2)?,
                "category": row.get::<_, String>(3)?,
                "location": row.get::<_, String>(4)?,
                "description": row.get::<_, String>(5)?,
                "capacity": row.get::<_, i64>(6)?,
                "remaining": row.get::<_, i64>(7)?,
                "seats": row.get::<_, i64>(8)?,
                "version": row.get::<_, i64>(9)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

pub(crate) async fn run_community_read<T>(
    account: Account,
    admin: bool,
    op: impl FnOnce(&CommunityCtx<'_>) -> Result<T, DomainError> + Send + 'static,
) -> Result<T, DomainError>
where
    T: Send + 'static,
{
    if !account.state.community {
        return Err(DomainError::not_found("社群服务已停用。"));
    }
    tokio::task::spawn_blocking(move || {
        let mut db = account.state.read_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let user = verify_community_user(&tx, &account, admin)?;
        let ctx = CommunityCtx {
            db: &tx,
            user: &user,
            session_id: &account.session.session_id,
            community: account.state.community,
        };
        let result = op(&ctx)?;
        tx.commit()?;
        Ok(result)
    })
    .await
    .map_err(|_| DomainError::from(INTERNAL_ERROR))?
}

pub(crate) async fn run_community_write<T>(
    account: Account,
    admin: bool,
    op: impl FnOnce(&CommunityCtx<'_>) -> Result<T, DomainError> + Send + 'static,
) -> Result<T, DomainError>
where
    T: Send + 'static,
{
    if !account.state.community {
        return Err(DomainError::not_found("社群服务已停用。"));
    }
    tokio::task::spawn_blocking(move || {
        let mut db = account.state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let user = verify_community_user(&tx, &account, admin)?;
        let ctx = CommunityCtx {
            db: &tx,
            user: &user,
            session_id: &account.session.session_id,
            community: account.state.community,
        };
        let result = op(&ctx)?;
        tx.commit()?;
        Ok(result)
    })
    .await
    .map_err(|_| DomainError::from(INTERNAL_ERROR))?
}

fn verify_community_user(
    db: &Connection,
    account: &Account,
    admin: bool,
) -> Result<User, DomainError> {
    let mut user = account.user.clone();
    let row = db
        .prepare_cached(
            "SELECT u.name, CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END
             FROM auth_session s JOIN auth_user u ON u.id=s.userId
             WHERE s.id=?1 AND s.userId=?2 AND julianday(s.expiresAt)>julianday('now')
               AND (SELECT id FROM instance)=?3",
        )?
        .query_row(
            params![
                account.session.session_id,
                user.id,
                account.state.instance_id
            ],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((name, role)) = row else {
        return Err(DomainError::new(
            axum::http::StatusCode::UNAUTHORIZED,
            "请重新登录。",
        ));
    };
    if admin && (account.user.role != "admin" || role != "admin") {
        return Err(DomainError::forbidden("仅管理员可访问。"));
    }
    user.name = name;
    user.role = role;
    Ok(user)
}

// --- Assistant Templates (exact parity with modules/community/assistants.ts) ---

struct AssistantTemplate {
    scope: String,
    target: String,
    assistant: String,
    tone: String,
    instructions: String,
    groups: Vec<String>,
    version: i64,
}

impl AssistantTemplate {
    fn to_json(&self) -> Value {
        json!({
            "scope": self.scope,
            "target": self.target,
            "assistant": self.assistant,
            "tone": self.tone,
            "instructions": self.instructions,
            "groups": self.groups,
            "version": self.version,
        })
    }
}

fn read_template(
    db: &Connection,
    scope: &str,
    target: &str,
) -> Result<AssistantTemplate, DomainError> {
    let row = db
        .prepare_cached(
            "SELECT assistant,tone,instructions,groups,version FROM community_assistants
             WHERE scope=?1 AND target=?2",
        )?
        .query_row([scope, target], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })
        .optional()?;
    if let Some((assistant, tone, instructions, groups_raw, version)) = row {
        let groups: Vec<String> = serde_json::from_str(&groups_raw).unwrap_or_default();
        Ok(AssistantTemplate {
            scope: scope.to_owned(),
            target: target.to_owned(),
            assistant,
            tone,
            instructions,
            groups,
            version,
        })
    } else {
        Ok(AssistantTemplate {
            scope: scope.to_owned(),
            target: target.to_owned(),
            assistant: String::new(),
            tone: String::new(),
            instructions: String::new(),
            groups: Vec::new(),
            version: 0,
        })
    }
}

type JsonMap = serde_json::Map<String, Value>;

fn resolve_template(
    db: &Connection,
    tpl: &AssistantTemplate,
    primary_group: Option<&str>,
) -> Result<(JsonMap, JsonMap), DomainError> {
    let mut layers: Vec<AssistantTemplate> = Vec::new();
    layers.push(AssistantTemplate {
        scope: tpl.scope.clone(),
        target: tpl.target.clone(),
        assistant: tpl.assistant.clone(),
        tone: tpl.tone.clone(),
        instructions: tpl.instructions.clone(),
        groups: tpl.groups.clone(),
        version: tpl.version,
    });
    if let Some(pg) = primary_group {
        let mut seen = HashSet::new();
        for name in tpl
            .groups
            .iter()
            .map(String::as_str)
            .chain(std::iter::once(pg))
        {
            if seen.insert(name) {
                layers.push(read_template(db, "group", name)?);
            }
        }
    }
    if tpl.scope != "default" {
        layers.push(read_template(db, "default", "")?);
    }
    let platform = AssistantDefaults::platform();
    let mut effective = serde_json::Map::new();
    effective.insert("assistant".into(), json!(platform.assistant));
    effective.insert("tone".into(), json!(platform.tone));
    effective.insert("instructions".into(), json!(platform.instructions));
    let mut sources = serde_json::Map::new();
    sources.insert("assistant".into(), json!("平台默认"));
    sources.insert("tone".into(), json!("平台默认"));
    sources.insert("instructions".into(), json!("平台默认"));

    for key in ["assistant", "tone", "instructions"] {
        for layer in &layers {
            let val = match key {
                "assistant" => &layer.assistant,
                "tone" => &layer.tone,
                _ => &layer.instructions,
            };
            if !val.is_empty() {
                effective.insert(key.into(), json!(val));
                let src = match layer.scope.as_str() {
                    "user" => "个人配置".to_owned(),
                    "group" => format!("分组 · {}", layer.target),
                    _ => "社群默认".to_owned(),
                };
                sources.insert(key.into(), json!(src));
                break;
            }
        }
    }
    Ok((effective, sources))
}

fn assistants_overview(ctx: &CommunityCtx<'_>) -> Result<Value, DomainError> {
    let users = ctx.all_users()?;
    let mut group_names: Vec<String> = Vec::new();
    let mut seen_groups: HashSet<String> = HashSet::new();
    let mut stmt = ctx
        .db
        .prepare_cached("SELECT target FROM community_assistants WHERE scope='group'")?;
    let rows: Vec<String> = stmt
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for name in rows {
        if seen_groups.insert(name.clone()) {
            group_names.push(name);
        }
    }

    let mut people_views = Vec::with_capacity(users.len());
    for u in &users {
        let tpl = read_template(ctx.db, "user", &u.id)?;
        let (primary_group, _, _) = membership(ctx.db, &u.id)?;
        if seen_groups.insert(primary_group.clone()) {
            group_names.push(primary_group.clone());
        }
        for g in &tpl.groups {
            if seen_groups.insert(g.clone()) {
                group_names.push(g.clone());
            }
        }
        let (mut effective, mut sources) = resolve_template(ctx.db, &tpl, Some(&primary_group))?;
        for field in personalized_fields(ctx.db, &u.id)? {
            sources.insert(field.clone(), json!("个人偏好"));
            effective.remove(&field);
        }
        people_views.push(json!({
            "label": u.name,
            "template": tpl.to_json(),
            "primaryGroup": primary_group,
            "sources": Value::Object(sources),
            "effective": Value::Object(effective),
        }));
    }

    let base = read_template(ctx.db, "default", "")?;
    let (base_eff, base_src) = resolve_template(ctx.db, &base, None)?;
    let mut result = vec![json!({
        "label": "社群默认",
        "template": base.to_json(),
        "effective": Value::Object(base_eff),
        "sources": Value::Object(base_src),
    })];
    for gname in group_names {
        let tpl = read_template(ctx.db, "group", &gname)?;
        let (eff, src) = resolve_template(ctx.db, &tpl, None)?;
        result.push(json!({
            "label": gname,
            "template": tpl.to_json(),
            "effective": Value::Object(eff),
            "sources": Value::Object(src),
        }));
    }
    result.extend(people_views);
    Ok(Value::Array(result))
}

fn parse_template_input(bytes: &[u8]) -> Result<AssistantTemplate, DomainError> {
    let obj = parse_json_object(bytes)?;
    check_keys(
        &obj,
        &[
            "scope",
            "target",
            "assistant",
            "tone",
            "instructions",
            "groups",
            "version",
        ],
    )?;
    let scope = match obj.get("scope").and_then(Value::as_str) {
        Some(s @ ("default" | "group" | "user")) => s.to_owned(),
        _ => return Err(DomainError::bad_request(BAD_INPUT)),
    };
    let target = req_str(&obj, "target", 0, 160)?;
    let assistant = req_str(&obj, "assistant", 0, 60)?;
    let tone = req_str(&obj, "tone", 0, 200)?;
    let instructions = req_str(&obj, "instructions", 0, 3000)?;
    let version = req_nonneg_int(&obj, "version")?;
    let groups = match obj.get("groups") {
        None => Vec::new(),
        Some(v) => {
            let arr = v
                .as_array()
                .filter(|a| a.len() <= 20)
                .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item
                    .as_str()
                    .map(str::trim)
                    .filter(|s| {
                        !s.is_empty()
                            && s.encode_utf16().count() <= 40
                            && !s.contains('\r')
                            && !s.contains('\n')
                    })
                    .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?;
                out.push(s.to_owned());
            }
            out
        }
    };
    if scope == "user" {
        let unique: HashSet<&String> = groups.iter().collect();
        if target.is_empty() || unique.len() != groups.len() {
            return Err(DomainError::bad_request(BAD_INPUT));
        }
    } else {
        if !groups.is_empty() {
            return Err(DomainError::bad_request(BAD_INPUT));
        }
        if scope == "default" && !target.is_empty() {
            return Err(DomainError::bad_request(BAD_INPUT));
        }
        if scope == "group"
            && (target.is_empty()
                || target.encode_utf16().count() > 40
                || target.contains('\r')
                || target.contains('\n'))
        {
            return Err(DomainError::bad_request(BAD_INPUT));
        }
    }
    Ok(AssistantTemplate {
        scope,
        target,
        assistant,
        tone,
        instructions,
        groups,
        version,
    })
}

// --- Core Community Handlers ---

async fn member_home_handler(account: Account) -> JsonResult {
    run_community_read(account, false, |ctx| {
        let users = ctx.all_users()?;
        let self_row = AccountRow {
            id: ctx.user.id.clone(),
            name: ctx.user.name.clone(),
            role: ctx.user.role.clone(),
        };
        let member = member_for(ctx.db, &self_row, &users)?;
        let group_name = member["groupName"].as_str().unwrap_or("雅集会员");
        let (visits, events_list) = events::member_events(ctx.db, &ctx.user.id)?;
        let ticket_list = requests::list_tickets(ctx, false)?;
        let entries = visible_entries(ctx.db, "private", group_name)?;
        let has_appointments = appointments::visible_for_user(ctx.db, ctx.user)?;
        Ok(json!({
            "member": member,
            "visits": visits,
            "events": events_list,
            "tickets": ticket_list,
            "entries": entries,
            "appointments": has_appointments,
        }))
    })
    .await
    .map(Json)
}

async fn admin_workspace_handler(account: Account, RawQuery(query): RawQuery) -> JsonResult {
    let month = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "month")
        .map(|(_, v)| v.into_owned());
    run_community_read(account, true, move |ctx| {
        let users = ctx.all_users()?;
        let advisors: Vec<Value> = users
            .iter()
            .filter(|u| u.role == "admin")
            .map(|u| json!({ "id": u.id, "name": u.name }))
            .collect();
        let mut members = Vec::new();
        for u in users.iter().filter(|u| u.role == "user") {
            members.push(member_for(ctx.db, u, &users)?);
        }
        let ticket_list = requests::list_tickets(ctx, true)?;
        let entries = visible_entries(ctx.db, "ops", "")?;
        let report = reports::attendance_report(ctx.db, month.as_deref())?;
        let events_list = upcoming_events(ctx.db, &ctx.user.id)?;
        Ok(json!({
            "advisors": advisors,
            "members": members,
            "tickets": ticket_list,
            "entries": entries,
            "report": report,
            "events": events_list,
        }))
    })
    .await
    .map(Json)
}

async fn get_assistants_handler(account: Account) -> JsonResult {
    run_community_read(account, true, assistants_overview)
        .await
        .map(Json)
}

async fn save_assistant_handler(account: Account, body: Bytes) -> JsonResult {
    let tpl = parse_template_input(&body)?;
    run_community_write(account, true, move |ctx| {
        let users = ctx.all_users()?;
        if tpl.scope == "user" && !users.iter().any(|u| u.id == tpl.target) {
            return Err(DomainError::bad_request("请选择有效的账号。"));
        }
        let groups_json =
            serde_json::to_string(&tpl.groups).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        let changed = if tpl.version == 0 {
            ctx.db
                .prepare_cached(
                    "INSERT OR IGNORE INTO community_assistants
                     (assistant,tone,instructions,groups,scope,target,version)
                     VALUES (?1,?2,?3,?4,?5,?6,1)",
                )?
                .execute(params![
                    tpl.assistant,
                    tpl.tone,
                    tpl.instructions,
                    groups_json,
                    tpl.scope,
                    tpl.target
                ])?
        } else {
            ctx.db
                .prepare_cached(
                    "UPDATE community_assistants
                     SET assistant=?1,tone=?2,instructions=?3,groups=?4,version=version+1
                     WHERE scope=?5 AND target=?6 AND version=?7",
                )?
                .execute(params![
                    tpl.assistant,
                    tpl.tone,
                    tpl.instructions,
                    groups_json,
                    tpl.scope,
                    tpl.target,
                    tpl.version
                ])?
        };
        require_change(changed)?;
        for u in &users {
            if tpl.scope != "user" || u.id == tpl.target || u.role == "admin" {
                ctx.notify(&u.id, "community", "assistants")?;
            }
        }
        Ok(json!({ "ok": true }))
    })
    .await
    .map(Json)
}

async fn update_member_handler(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(&obj, &["groupName", "advisorId", "version"])?;
    let group_name = req_str(&obj, "groupName", 1, 40)?;
    let advisor_id = obj
        .get("advisorId")
        .and_then(Value::as_str)
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?
        .to_owned();
    let version = req_nonneg_int(&obj, "version")?;
    run_community_write(account, true, move |ctx| {
        let accounts = ctx.all_users()?;
        if !accounts.iter().any(|u| u.role == "user" && u.id == id)
            || !accounts
                .iter()
                .any(|u| u.role == "admin" && u.id == advisor_id)
        {
            return Err(DomainError::bad_request("请选择有效的会员和顾问。"));
        }
        let changed = if version == 0 {
            ctx.db
                .prepare_cached(
                    "INSERT OR IGNORE INTO community_members(userId,groupName,advisorId,version)
                     VALUES (?1,?2,?3,1)",
                )?
                .execute(params![id, group_name, advisor_id])?
        } else {
            ctx.db
                .prepare_cached(
                    "UPDATE community_members SET groupName=?1, advisorId=?2, version=version+1
                     WHERE userId=?3 AND version=?4",
                )?
                .execute(params![group_name, advisor_id, id, version])?
        };
        require_change(changed)?;
        ctx.notify(&id, "community", &id)?;
        ctx.broadcast(&id, true)?;
        Ok(json!({ "ok": true }))
    })
    .await
    .map(Json)
}

async fn save_entry_handler(account: Account, body: Bytes) -> JsonResult {
    let obj = parse_json_object(&body)?;
    check_keys(
        &obj,
        &[
            "id",
            "version",
            "kind",
            "title",
            "body",
            "audience",
            "groupName",
        ],
    )?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 64)
        .ok_or_else(|| DomainError::bad_request(BAD_INPUT))?
        .to_owned();
    let version = req_nonneg_int(&obj, "version")?;
    let kind = match obj.get("kind").and_then(Value::as_str) {
        Some(k @ ("guide" | "benefit")) => k.to_owned(),
        _ => return Err(DomainError::bad_request(BAD_INPUT)),
    };
    let title = req_str(&obj, "title", 1, 80)?;
    let body_text = req_str(&obj, "body", 1, 3000)?;
    let audience = match obj.get("audience").and_then(Value::as_str) {
        Some(a @ ("group" | "public" | "internal")) => a.to_owned(),
        _ => return Err(DomainError::bad_request(BAD_INPUT)),
    };
    let group_name = req_str(&obj, "groupName", 0, 40)?;
    if audience == "group" && group_name.is_empty() {
        return Err(DomainError::bad_request("请指定可见分组。"));
    }
    let stored_group = if audience == "group" {
        group_name
    } else {
        String::new()
    };
    run_community_write(account, true, move |ctx| {
        let changed = if version == 0 {
            ctx.db
                .prepare_cached(
                    "INSERT OR IGNORE INTO community_entries (kind,title,body,audience,groupName,id)
                     VALUES (?1,?2,?3,?4,?5,?6)",
                )?
                .execute(params![kind, title, body_text, audience, stored_group, id])?
        } else {
            ctx.db
                .prepare_cached(
                    "UPDATE community_entries SET kind=?1,title=?2,body=?3,audience=?4,groupName=?5,version=version+1
                     WHERE id=?6 AND version=?7",
                )?
                .execute(params![
                    kind,
                    title,
                    body_text,
                    audience,
                    stored_group,
                    id,
                    version
                ])?
        };
        require_change(changed)?;
        ctx.broadcast("entries", false)?;
        Ok(json!({ "ok": true }))
    })
    .await
    .map(Json)
}

#[allow(dead_code)]
pub(crate) fn router_when(enabled: bool) -> Router<Snapshot> {
    if !enabled {
        return Router::new();
    }
    let poll_limit = DefaultBodyLimit::max(16 * 1024);
    let appt_limit = DefaultBodyLimit::max(8 * 1024);
    Router::new()
        // Core member & admin routes (15)
        .route("/api/community", get(member_home_handler))
        .route(
            "/api/community/events/{id}/book",
            post(events::book_event_handler),
        )
        .route(
            "/api/community/requests",
            post(requests::submit_request_handler),
        )
        .route("/api/community/admin", get(admin_workspace_handler))
        .route(
            "/api/community/admin/assistants",
            get(get_assistants_handler).post(save_assistant_handler),
        )
        .route("/api/community/admin/usage", get(reports::usage_handler))
        .route(
            "/api/community/admin/usage/trends",
            get(reports::usage_trends_handler),
        )
        .route(
            "/api/community/admin/requests/summary",
            get(reports::request_summary_handler),
        )
        .route(
            "/api/community/admin/members/{id}",
            post(update_member_handler),
        )
        .route("/api/community/admin/entries", post(save_entry_handler))
        .route(
            "/api/community/admin/events",
            get(events::admin_list_events_handler).post(events::create_event_handler),
        )
        .route(
            "/api/community/admin/events/{id}/attendance",
            post(events::attendance_handler),
        )
        .route(
            "/api/community/admin/requests/{id}/status",
            post(requests::update_status_handler),
        )
        .route(
            "/api/community/admin/requests/{id}/reply",
            post(requests::send_reply_handler),
        )
        // Events desk, QR check-in & post-event report routes (5 more + GET /admin/events above = 6)
        .route(
            "/api/community/events/{id}",
            get(events::event_visit_handler),
        )
        .route(
            "/api/community/admin/events/{id}",
            get(events::admin_desk_handler),
        )
        .route(
            "/api/community/admin/events/{id}/checkin",
            post(events::checkin_handler),
        )
        .route(
            "/api/community/admin/events/{id}/report",
            get(events::event_report_handler),
        )
        .route(
            "/api/community/admin/events/{id}/followup",
            post(events::event_followup_handler),
        )
        // Live Polls routes (6)
        .route(
            "/api/community/admin/poll-drafts",
            get(polls::list_drafts_handler),
        )
        .route(
            "/api/community/admin/poll-drafts/{id}/discard",
            post(polls::discard_draft_handler),
        )
        .route("/api/community/polls", get(polls::list_polls_handler))
        .route(
            "/api/community/admin/polls",
            post(polls::publish_poll_handler).layer(poll_limit),
        )
        .route(
            "/api/community/polls/{id}/votes",
            post(polls::vote_handler).layer(poll_limit),
        )
        .route(
            "/api/community/admin/polls/{id}/close",
            post(polls::close_poll_handler),
        )
        // Appointments routes (5)
        .route(
            "/api/community/admin/appointments",
            get(appointments::admin_get_handler)
                .post(appointments::admin_post_handler)
                .layer(appt_limit),
        )
        .route(
            "/api/community/appointments",
            get(appointments::member_get_handler)
                .post(appointments::submit_handler)
                .layer(appt_limit),
        )
        .route(
            "/api/community/appointments/prepare",
            post(appointments::prepare_handler).layer(appt_limit),
        )
}

#[allow(dead_code)]
pub(crate) fn router() -> Router<Snapshot> {
    router_when(community_enabled())
}
