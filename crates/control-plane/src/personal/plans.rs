use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, Timelike};
use rusqlite::params;
use serde_json::{Value, json};
use uuid::Uuid;

use super::{PersonalStore, RECEIPT_TIMEOUT_MS, Ref, Source, conflict, default_conflict, memory};
use crate::{
    INTERNAL_ERROR, User,
    social::{DomainError, now_ms},
};

const MINUTE_MS: i64 = 60_000;
const DAY_MS: i64 = MINUTE_MS * 1_440;

// --- Timezone & DST Engine (exact parity with packages/personal/time.ts) ---

#[derive(Clone, Copy)]
enum TzRule {
    Fixed(i32),
    Us(i32),
    Eu(i32),
    Au(i32),
}

fn tz_rule(zone: &str) -> Option<TzRule> {
    match zone {
        "UTC" | "Etc/UTC" | "GMT" | "Etc/GMT" | "Etc/GMT+0" | "Etc/GMT-0" => Some(TzRule::Fixed(0)),
        "Asia/Shanghai" | "Asia/Chongqing" | "Asia/Hong_Kong" | "Asia/Taipei"
        | "Asia/Singapore" | "Asia/Macau" | "Asia/Manila" | "Australia/Perth" => {
            Some(TzRule::Fixed(8 * 60))
        }
        "Asia/Tokyo" | "Asia/Seoul" => Some(TzRule::Fixed(9 * 60)),
        "Asia/Bangkok" | "Asia/Ho_Chi_Minh" | "Asia/Jakarta" => Some(TzRule::Fixed(7 * 60)),
        "Asia/Kolkata" | "Asia/Calcutta" => Some(TzRule::Fixed(5 * 60 + 30)),
        "Asia/Dubai" => Some(TzRule::Fixed(4 * 60)),
        "Pacific/Honolulu" => Some(TzRule::Fixed(-10 * 60)),
        "America/New_York" | "America/Toronto" | "America/Detroit" => Some(TzRule::Us(-5 * 60)),
        "America/Chicago" | "America/Winnipeg" => Some(TzRule::Us(-6 * 60)),
        "America/Denver" | "America/Edmonton" => Some(TzRule::Us(-7 * 60)),
        "America/Los_Angeles" | "America/Vancouver" => Some(TzRule::Us(-8 * 60)),
        "America/Anchorage" => Some(TzRule::Us(-9 * 60)),
        "America/Phoenix" => Some(TzRule::Fixed(-7 * 60)),
        "Europe/London" | "Europe/Dublin" | "Europe/Lisbon" => Some(TzRule::Eu(0)),
        "Europe/Paris" | "Europe/Berlin" | "Europe/Amsterdam" | "Europe/Madrid" | "Europe/Rome"
        | "Europe/Zurich" | "Europe/Brussels" | "Europe/Stockholm" | "Europe/Vienna"
        | "Europe/Warsaw" | "Europe/Prague" => Some(TzRule::Eu(60)),
        "Europe/Athens" | "Europe/Helsinki" | "Europe/Bucharest" => Some(TzRule::Eu(2 * 60)),
        "Australia/Sydney" | "Australia/Melbourne" | "Australia/Hobart" => {
            Some(TzRule::Au(10 * 60))
        }
        "Australia/Brisbane" => Some(TzRule::Fixed(10 * 60)),
        _ => {
            if let Some(rest) = zone.strip_prefix("Etc/GMT+")
                && let Ok(h) = rest.parse::<i32>()
                && (1..=12).contains(&h)
            {
                return Some(TzRule::Fixed(-h * 60));
            }
            if let Some(rest) = zone.strip_prefix("Etc/GMT-")
                && let Ok(h) = rest.parse::<i32>()
                && (1..=14).contains(&h)
            {
                return Some(TzRule::Fixed(h * 60));
            }
            None
        }
    }
}

pub(crate) fn is_valid_zone(zone: &str) -> bool {
    tz_rule(zone).is_some()
}

fn nth_sunday(year: i32, month: u32, n: u32) -> NaiveDate {
    let first = NaiveDate::from_ymd_opt(year, month, 1).expect("valid date");
    let offset = (7 - first.weekday().num_days_from_sunday()) % 7;
    NaiveDate::from_ymd_opt(year, month, 1 + offset + (n - 1) * 7).expect("valid date")
}

fn last_sunday(year: i32, month: u32) -> NaiveDate {
    let next_month = if month == 12 {
        NaiveDate::from_ymd_opt(year + 1, 1, 1).expect("valid date")
    } else {
        NaiveDate::from_ymd_opt(year, month + 1, 1).expect("valid date")
    };
    let last = next_month.pred_opt().expect("valid date");
    let back = last.weekday().num_days_from_sunday();
    NaiveDate::from_ymd_opt(year, month, last.day() - back).expect("valid date")
}

fn utc_offset_minutes(utc_ms: i64, rule: TzRule) -> i32 {
    match rule {
        TzRule::Fixed(std_min) => std_min,
        TzRule::Us(std_min) => {
            let Some(dt) = DateTime::from_timestamp_millis(utc_ms) else {
                return std_min;
            };
            let year = dt.year();
            // 2nd Sunday of March at 02:00 standard time -> UTC = 02:00 - std_min
            let start_day = nth_sunday(year, 3, 2);
            let start_utc = start_day
                .and_hms_opt(2, 0, 0)
                .unwrap()
                .and_utc()
                .timestamp_millis()
                - i64::from(std_min) * MINUTE_MS;
            // 1st Sunday of November at 02:00 daylight time (01:00 standard time) -> UTC = 01:00 - std_min
            let end_day = nth_sunday(year, 11, 1);
            let end_utc = end_day
                .and_hms_opt(1, 0, 0)
                .unwrap()
                .and_utc()
                .timestamp_millis()
                - i64::from(std_min) * MINUTE_MS;
            if utc_ms >= start_utc && utc_ms < end_utc {
                std_min + 60
            } else {
                std_min
            }
        }
        TzRule::Eu(std_min) => {
            let Some(dt) = DateTime::from_timestamp_millis(utc_ms) else {
                return std_min;
            };
            let year = dt.year();
            let start_utc = last_sunday(year, 3)
                .and_hms_opt(1, 0, 0)
                .unwrap()
                .and_utc()
                .timestamp_millis();
            let end_utc = last_sunday(year, 10)
                .and_hms_opt(1, 0, 0)
                .unwrap()
                .and_utc()
                .timestamp_millis();
            if utc_ms >= start_utc && utc_ms < end_utc {
                std_min + 60
            } else {
                std_min
            }
        }
        TzRule::Au(std_min) => {
            let Some(dt) = DateTime::from_timestamp_millis(utc_ms) else {
                return std_min;
            };
            let year = dt.year();
            let oct_start = nth_sunday(year, 10, 1)
                .and_hms_opt(2, 0, 0)
                .unwrap()
                .and_utc()
                .timestamp_millis()
                - i64::from(std_min) * MINUTE_MS;
            let apr_end = nth_sunday(year, 4, 1)
                .and_hms_opt(2, 0, 0)
                .unwrap()
                .and_utc()
                .timestamp_millis()
                - i64::from(std_min) * MINUTE_MS;
            if utc_ms < apr_end || utc_ms >= oct_start {
                std_min + 60
            } else {
                std_min
            }
        }
    }
}

pub(crate) fn local_at(utc_ms: i64, zone: &str) -> Result<String, DomainError> {
    let rule = tz_rule(zone)
        .ok_or_else(|| DomainError::bad_request("请输入有效的时区名称，例如 Asia/Shanghai"))?;
    let offset_ms = i64::from(utc_offset_minutes(utc_ms, rule)) * MINUTE_MS;
    let dt = DateTime::from_timestamp_millis(utc_ms + offset_ms)
        .ok_or_else(|| DomainError::bad_request("请选择有效日期和时间"))?;
    Ok(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}",
        dt.year(),
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute()
    ))
}

fn parse_wall_ms(local: &str) -> Option<i64> {
    if local.len() != 16 {
        return None;
    }
    let dt = NaiveDateTime::parse_from_str(local, "%Y-%m-%dT%H:%M").ok()?;
    let formatted = format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}",
        dt.year(),
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute()
    );
    if formatted != local {
        return None;
    }
    Some(dt.and_utc().timestamp_millis())
}

fn iso_minute(ms: i64) -> String {
    let dt = DateTime::from_timestamp_millis(ms).expect("valid timestamp");
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}",
        dt.year(),
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute()
    )
}

/// Converts a wall-clock string `YYYY-MM-DDTHH:mm` in `zone` to UTC epoch ms.
/// Prefers the first occurrence in a DST fold; in a DST gap advances to the first valid minute.
pub(crate) fn instant(local: &str, zone: &str) -> Result<i64, DomainError> {
    let target =
        parse_wall_ms(local).ok_or_else(|| DomainError::bad_request("请选择有效日期和时间"))?;
    let rule = tz_rule(zone)
        .ok_or_else(|| DomainError::bad_request("请输入有效的时区名称，例如 Asia/Shanghai"))?;
    let before = i64::from(utc_offset_minutes(target - DAY_MS * 2, rule)) * MINUTE_MS;
    let after = i64::from(utc_offset_minutes(target + DAY_MS * 2, rule)) * MINUTE_MS;
    let mut at = target;
    while at <= target + DAY_MS {
        let cand_before = at - before;
        if parse_wall_ms(&local_at(cand_before, zone)?) == Some(at) {
            return Ok(cand_before);
        }
        if before != after {
            let cand_after = at - after;
            if parse_wall_ms(&local_at(cand_after, zone)?) == Some(at) {
                return Ok(cand_after);
            }
        }
        at += MINUTE_MS;
    }
    Err(DomainError::bad_request("时区无法解析"))
}

pub(crate) fn next_after(
    repeat: &str,
    start: &str,
    zone: &str,
    now: i64,
) -> Result<Option<i64>, DomainError> {
    let step = match repeat {
        "once" => return Ok(None),
        "hourly" => 60 * MINUTE_MS,
        "daily" => DAY_MS,
        "weekly" => 7 * DAY_MS,
        _ => return Err(DomainError::bad_request("请检查必填内容、格式和长度")),
    };
    let anchor =
        parse_wall_ms(start).ok_or_else(|| DomainError::bad_request("请选择有效日期和时间"))?;
    let now_wall = parse_wall_ms(&local_at(now, zone)?)
        .ok_or_else(|| DomainError::bad_request("请选择有效日期和时间"))?;
    let elapsed = now_wall - anchor;
    let periods = if elapsed >= 0 { elapsed / step } else { 0 };
    let mut slot = anchor + periods * step;
    let mut next = instant(&iso_minute(slot), zone)?;
    while next <= now {
        slot += step;
        next = instant(&iso_minute(slot), zone)?;
    }
    Ok(Some(next))
}

#[allow(dead_code)]
pub(crate) fn quiet_until(prefs: &Value, now: i64) -> Result<i64, DomainError> {
    if !prefs["quiet"].as_bool().unwrap_or(false) {
        return Ok(now);
    }
    let zone = prefs["zone"].as_str().unwrap_or("Asia/Shanghai");
    let from = prefs["from"].as_str().unwrap_or("22:00");
    let until = prefs["until"].as_str().unwrap_or("08:00");
    let local = local_at(now, zone)?;
    let time = &local[11..16];
    let in_quiet = if from < until {
        time >= from && time < until
    } else {
        time >= from || time < until
    };
    if !in_quiet {
        return Ok(now);
    }
    let wall = parse_wall_ms(&local).unwrap_or(now);
    let next_day_ms = if time >= until { DAY_MS } else { 0 };
    let date = &iso_minute(wall + next_day_ms)[..10];
    instant(&format!("{date}T{until}"), zone)
}

// --- Input Validation (exact parity with packages/personal/input.ts) ---

const INVALID: &str = "请检查必填内容、格式和长度";

fn trimmed_text(val: Option<&Value>, max_units: usize) -> Result<String, DomainError> {
    let s = val
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= max_units)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    Ok(s.to_owned())
}

fn trimmed_optional_text(
    val: Option<&Value>,
    max_units: usize,
) -> Result<Option<String>, DomainError> {
    match val {
        None => Ok(None),
        Some(v) => Ok(Some(trimmed_text(Some(v), max_units)?)),
    }
}

fn valid_id(val: Option<&Value>) -> Result<String, DomainError> {
    trimmed_text(val, 160)
}

fn positive_int(val: Option<&Value>) -> Result<i64, DomainError> {
    val.and_then(Value::as_f64)
        .filter(|f| f.fract() == 0.0 && *f >= 1.0 && *f <= 9_007_199_254_740_991.0)
        .map(|f| f as i64)
        .ok_or_else(|| DomainError::bad_request(INVALID))
}

fn nonneg_int(val: Option<&Value>) -> Result<i64, DomainError> {
    val.and_then(Value::as_f64)
        .filter(|f| f.fract() == 0.0 && *f >= 0.0 && *f <= 9_007_199_254_740_991.0)
        .map(|f| f as i64)
        .ok_or_else(|| DomainError::bad_request(INVALID))
}

fn check_strict_keys(
    obj: &serde_json::Map<String, Value>,
    allowed: &[&str],
) -> Result<(), DomainError> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(DomainError::bad_request(INVALID));
        }
    }
    Ok(())
}

fn validate_ref(val: Option<&Value>) -> Result<Value, DomainError> {
    let obj = val
        .and_then(Value::as_object)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    check_strict_keys(obj, &["id", "version"])?;
    let id = valid_id(obj.get("id"))?;
    let version = positive_int(obj.get("version"))?;
    Ok(json!({ "id": id, "version": version }))
}

fn validate_optional_ref(val: Option<&Value>) -> Result<Option<Value>, DomainError> {
    match val {
        None => Ok(None),
        Some(v) => Ok(Some(validate_ref(Some(v))?)),
    }
}

fn validate_zone(val: Option<&Value>) -> Result<String, DomainError> {
    let z = trimmed_text(val, 80)?;
    if !is_valid_zone(&z) {
        return Err(DomainError::bad_request(
            "请输入有效的时区名称，例如 Asia/Shanghai",
        ));
    }
    Ok(z)
}

fn validate_hhmm(val: Option<&Value>) -> Result<String, DomainError> {
    let s = val
        .and_then(Value::as_str)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    let b = s.as_bytes();
    if b.len() != 5
        || b[2] != b':'
        || !b[0..2].iter().all(u8::is_ascii_digit)
        || !b[3..5].iter().all(u8::is_ascii_digit)
    {
        return Err(DomainError::bad_request(INVALID));
    }
    let h: u8 = s[0..2].parse().unwrap_or(99);
    let m: u8 = s[3..5].parse().unwrap_or(99);
    if h > 23 || m > 59 {
        return Err(DomainError::bad_request(INVALID));
    }
    Ok(s.to_owned())
}

fn validate_local_date(val: Option<&Value>) -> Result<String, DomainError> {
    let s = val
        .and_then(Value::as_str)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    if parse_wall_ms(s).is_none() {
        return Err(DomainError::bad_request("请选择有效日期和时间"));
    }
    Ok(s.to_owned())
}

pub(crate) fn validate_profile(val: &Value) -> Result<Value, DomainError> {
    let obj = val
        .as_object()
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    check_strict_keys(
        obj,
        &[
            "assistant",
            "nickname",
            "tone",
            "instructions",
            "autoMemory",
        ],
    )?;
    let assistant = trimmed_text(obj.get("assistant"), 60)?;
    let nickname = trimmed_text(obj.get("nickname"), 60)?;
    let tone = trimmed_text(obj.get("tone"), 200)?;
    let instructions = obj
        .get("instructions")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.encode_utf16().count() <= 3000)
        .ok_or_else(|| DomainError::bad_request(INVALID))?
        .to_owned();
    let auto_memory = obj
        .get("autoMemory")
        .and_then(Value::as_bool)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    Ok(json!({
        "assistant": assistant,
        "nickname": nickname,
        "tone": tone,
        "instructions": instructions,
        "autoMemory": auto_memory,
    }))
}

fn validate_preferences(val: Option<&Value>) -> Result<Value, DomainError> {
    let obj = val
        .and_then(Value::as_object)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    check_strict_keys(obj, &["proactive", "quiet", "from", "until", "zone"])?;
    let proactive = obj
        .get("proactive")
        .and_then(Value::as_bool)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    let quiet = obj
        .get("quiet")
        .and_then(Value::as_bool)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    let from = validate_hhmm(obj.get("from"))?;
    let until = validate_hhmm(obj.get("until"))?;
    let zone = validate_zone(obj.get("zone"))?;
    if quiet && from == until {
        return Err(DomainError::bad_request("免打扰开始和结束时间需要不同"));
    }
    Ok(json!({
        "proactive": proactive,
        "quiet": quiet,
        "from": from,
        "until": until,
        "zone": zone,
    }))
}

fn validate_skill(val: Option<&Value>) -> Result<Value, DomainError> {
    let obj = val
        .and_then(Value::as_object)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    check_strict_keys(obj, &["name", "instructions"])?;
    let name = trimmed_text(obj.get("name"), 60)?;
    let instructions = trimmed_text(obj.get("instructions"), 3000)?;
    Ok(json!({ "name": name, "instructions": instructions }))
}

fn validate_plan(val: Option<&Value>) -> Result<Value, DomainError> {
    let obj = val
        .and_then(Value::as_object)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    check_strict_keys(
        obj,
        &[
            "text",
            "mode",
            "repeat",
            "start",
            "zone",
            "end",
            "condition",
            "skillId",
            "memoryId",
        ],
    )?;
    let text = trimmed_text(obj.get("text"), 2000)?;
    let mode = match obj.get("mode").and_then(Value::as_str) {
        Some(m @ ("reminder" | "report" | "watch")) => m,
        _ => return Err(DomainError::bad_request(INVALID)),
    };
    let repeat = match obj.get("repeat").and_then(Value::as_str) {
        Some(r @ ("once" | "hourly" | "daily" | "weekly")) => r,
        _ => return Err(DomainError::bad_request(INVALID)),
    };
    let start = validate_local_date(obj.get("start"))?;
    let zone = validate_zone(obj.get("zone"))?;
    let end = match obj.get("end") {
        None => None,
        Some(v) => Some(validate_local_date(Some(v))?),
    };
    let condition = trimmed_optional_text(obj.get("condition"), 600)?;
    let skill_id = trimmed_optional_text(obj.get("skillId"), 160)?;
    let memory_id = trimmed_optional_text(obj.get("memoryId"), 160)?;
    if mode == "watch" && (condition.is_none() || end.is_none() || repeat == "once") {
        return Err(DomainError::bad_request(
            "条件巡检需要检查条件、重复频率和截止时间",
        ));
    }
    if mode == "reminder" && (skill_id.is_some() || memory_id.is_some()) {
        return Err(DomainError::bad_request("定时提醒只发送提醒文字"));
    }
    if mode != "watch" && condition.is_some() {
        return Err(DomainError::bad_request("请选择条件巡检"));
    }
    let mut out = json!({
        "text": text,
        "mode": mode,
        "repeat": repeat,
        "start": start,
        "zone": zone,
    });
    if let Some(e) = end {
        out["end"] = json!(e);
    }
    if let Some(c) = condition {
        out["condition"] = json!(c);
    }
    if let Some(s) = skill_id {
        out["skillId"] = json!(s);
    }
    if let Some(m) = memory_id {
        out["memoryId"] = json!(m);
    }
    Ok(out)
}

fn validate_goal(val: Option<&Value>) -> Result<Value, DomainError> {
    let obj = val
        .and_then(Value::as_object)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    check_strict_keys(
        obj,
        &[
            "text", "start", "zone", "end", "skillId", "memoryId", "repeat", "steps",
        ],
    )?;
    let text = trimmed_text(obj.get("text"), 200)?;
    let start = validate_local_date(obj.get("start"))?;
    let zone = validate_zone(obj.get("zone"))?;
    let end = match obj.get("end") {
        None => None,
        Some(v) => Some(validate_local_date(Some(v))?),
    };
    let skill_id = trimmed_optional_text(obj.get("skillId"), 160)?;
    let memory_id = trimmed_optional_text(obj.get("memoryId"), 160)?;
    let repeat = match obj.get("repeat").and_then(Value::as_str) {
        Some(r @ ("hourly" | "daily" | "weekly")) => r,
        _ => return Err(DomainError::bad_request(INVALID)),
    };
    let raw_steps = obj
        .get("steps")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty() && arr.len() <= 24)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    let mut steps = Vec::with_capacity(raw_steps.len());
    let mut seen = HashSet::new();
    for item in raw_steps {
        let s = trimmed_text(Some(item), 180)?;
        if s.contains('\n') || s.contains('\r') {
            return Err(DomainError::bad_request("每个步骤请写在一行内"));
        }
        if !seen.insert(s.clone()) {
            return Err(DomainError::bad_request("请区分重复的步骤"));
        }
        steps.push(s);
    }
    let mut out = json!({
        "text": text,
        "start": start,
        "zone": zone,
        "repeat": repeat,
        "steps": steps,
    });
    if let Some(e) = end {
        out["end"] = json!(e);
    }
    if let Some(s) = skill_id {
        out["skillId"] = json!(s);
    }
    if let Some(m) = memory_id {
        out["memoryId"] = json!(m);
    }
    Ok(out)
}

fn parse_iso_datetime_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn validate_event(val: Option<&Value>) -> Result<Value, DomainError> {
    let obj = val
        .and_then(Value::as_object)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    check_strict_keys(obj, &["title", "start", "end", "location"])?;
    let title = trimmed_text(obj.get("title"), 200)?;
    let start_str = obj
        .get("start")
        .and_then(Value::as_str)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    let end_str = obj
        .get("end")
        .and_then(Value::as_str)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    let start_ms =
        parse_iso_datetime_ms(start_str).ok_or_else(|| DomainError::bad_request(INVALID))?;
    let end_ms = parse_iso_datetime_ms(end_str).ok_or_else(|| DomainError::bad_request(INVALID))?;
    if start_ms >= end_ms {
        return Err(DomainError::bad_request("日程结束时间应晚于开始时间"));
    }
    let location = trimmed_optional_text(obj.get("location"), 300)?;
    let mut out = json!({
        "title": title,
        "start": start_str,
        "end": end_str,
    });
    if let Some(loc) = location {
        out["location"] = json!(loc);
    }
    Ok(out)
}

pub(crate) fn validate_command(raw: &Value) -> Result<Value, DomainError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    let request_id = valid_id(obj.get("requestId"))?;
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| DomainError::bad_request(INVALID))?;
    let mut out = match action {
        "settings" => {
            let profile = validate_profile(obj.get("profile").unwrap_or(&Value::Null))?;
            let notifications = validate_preferences(obj.get("notifications"))?;
            let version = nonneg_int(obj.get("version"))?;
            json!({
                "requestId": request_id,
                "action": "settings",
                "profile": profile,
                "notifications": notifications,
                "version": version,
            })
        }
        "memory" => {
            let text = trimmed_text(obj.get("text"), 600)?;
            let previous = validate_optional_ref(obj.get("previous"))?;
            let mut m = json!({ "requestId": request_id, "action": "memory", "text": text });
            if let Some(p) = previous {
                m["previous"] = p;
            }
            m
        }
        "skill" => {
            let skill = validate_skill(obj.get("skill"))?;
            let previous = validate_optional_ref(obj.get("previous"))?;
            let mut m = json!({ "requestId": request_id, "action": "skill", "skill": skill });
            if let Some(p) = previous {
                m["previous"] = p;
            }
            m
        }
        "plan" => {
            let plan = validate_plan(obj.get("plan"))?;
            let previous = validate_optional_ref(obj.get("previous"))?;
            let mut m = json!({ "requestId": request_id, "action": "plan", "plan": plan });
            if let Some(p) = previous {
                m["previous"] = p;
            }
            m
        }
        "goal" => {
            let goal = validate_goal(obj.get("goal"))?;
            let previous = validate_optional_ref(obj.get("previous"))?;
            let mut m = json!({ "requestId": request_id, "action": "goal", "goal": goal });
            if let Some(p) = previous {
                m["previous"] = p;
            }
            m
        }
        "goalStep" => {
            let target = validate_ref(obj.get("target"))?;
            let op = match obj.get("op").and_then(Value::as_str) {
                Some(o @ ("complete" | "block" | "unblock")) => o,
                _ => return Err(DomainError::bad_request(INVALID)),
            };
            let reason = trimmed_optional_text(obj.get("reason"), 300)?;
            if (op == "block") != reason.is_some() {
                return Err(DomainError::bad_request("标记阻塞时请填写原因"));
            }
            let mut m = json!({ "requestId": request_id, "action": "goalStep", "target": target, "op": op });
            if let Some(r) = reason {
                m["reason"] = json!(r);
            }
            m
        }
        "calendar" => {
            let event = validate_event(obj.get("event"))?;
            let previous = validate_optional_ref(obj.get("previous"))?;
            let mut m = json!({ "requestId": request_id, "action": "calendar", "event": event });
            if let Some(p) = previous {
                m["previous"] = p;
            }
            m
        }
        "forget" | "deleteSkill" | "toggleSkill" | "approve" | "reject" | "cancelCard" => {
            let target = validate_ref(obj.get("target"))?;
            json!({ "requestId": request_id, "action": action, "target": target })
        }
        "control" => {
            let target = validate_ref(obj.get("target"))?;
            let op = match obj.get("op").and_then(Value::as_str) {
                Some(o @ ("pause" | "resume" | "cancel" | "delete" | "run" | "stop")) => o,
                _ => return Err(DomainError::bad_request(INVALID)),
            };
            json!({ "requestId": request_id, "action": "control", "target": target, "op": op })
        }
        "claim" => {
            let target = validate_ref(obj.get("target"))?;
            let device = valid_id(obj.get("device"))?;
            json!({ "requestId": request_id, "action": "claim", "target": target, "device": device })
        }
        "receipt" => {
            let target = validate_ref(obj.get("target"))?;
            let device = valid_id(obj.get("device"))?;
            let receipt = trimmed_optional_text(obj.get("receipt"), 600)?;
            let mut m = json!({
                "requestId": request_id,
                "action": "receipt",
                "target": target,
                "device": device,
            });
            if let Some(r) = receipt {
                m["receipt"] = json!(r);
            }
            m
        }
        "verify" => {
            let target = validate_ref(obj.get("target"))?;
            let written = obj
                .get("written")
                .and_then(Value::as_bool)
                .ok_or_else(|| DomainError::bad_request(INVALID))?;
            json!({
                "requestId": request_id,
                "action": "verify",
                "target": target,
                "written": written,
            })
        }
        "retryDelivery" => {
            let id = valid_id(obj.get("id"))?;
            json!({ "requestId": request_id, "action": "retryDelivery", "id": id })
        }
        _ => return Err(DomainError::bad_request(INVALID)),
    };
    let _ = &mut out;
    Ok(out)
}

// --- Plans, Goals, Skills & Cards Business Logic ---

pub(crate) fn is_open_card(card: &Value) -> bool {
    matches!(
        card["state"].as_str(),
        Some("pending" | "waiting" | "writing" | "unknown")
    )
}

fn is_active_run(run: &Value) -> bool {
    matches!(run["status"].as_str(), Some("queued" | "running"))
}

fn is_terminal_plan(plan: &Value) -> bool {
    matches!(
        plan["status"].as_str(),
        Some("cancelled" | "expired" | "completed")
    )
}

fn is_overdue_plan(plan: &Value, now: i64) -> bool {
    plan["deadline"].as_i64().is_some_and(|d| d <= now)
}

fn same_inputs(plan: &Value, run: &Value) -> bool {
    if plan["id"].as_str() != run["planId"].as_str() {
        return false;
    }
    let run_ver = run["planVersion"].as_i64().unwrap_or(0);
    if let Some(input_ver) = plan["inputVersion"].as_i64() {
        run_ver == input_ver
    } else {
        run_ver <= plan["version"].as_i64().unwrap_or(0)
    }
}

fn validate_links(
    store: &PersonalStore<'_>,
    owner: &str,
    input: &Value,
) -> Result<Option<i64>, DomainError> {
    if let Some(mem_id) = input["memoryId"].as_str() {
        store.require(owner, "memory", mem_id, None)?;
    }
    let Some(skill_id) = input["skillId"].as_str() else {
        return Ok(None);
    };
    let skill = store.require(owner, "skill", skill_id, None)?;
    if !skill["enabled"].as_bool().unwrap_or(false) {
        return Err(conflict("请启用技能或更换关联技能"));
    }
    Ok(skill["version"].as_i64())
}

fn plan_claimed(
    store: &PersonalStore<'_>,
    owner: &str,
    plan_id: &str,
    scheduled: i64,
) -> Result<bool, DomainError> {
    Ok(store
        .db
        .prepare_cached(
            "SELECT 1 FROM personal_entries WHERE owner=?1 AND kind='run'
             AND json_extract(data,'$.planId')=?2
             AND json_extract(data,'$.scheduled')=?3
             AND json_extract(data,'$.manual')=0 LIMIT 1",
        )?
        .exists(params![owner, plan_id, scheduled])?)
}

fn unfinished_runs(
    store: &PersonalStore<'_>,
    owner: &str,
    plan_id: &str,
) -> Result<Vec<Value>, DomainError> {
    let mut stmt = store.db.prepare_cached(
        "SELECT data FROM personal_entries WHERE owner=?1 AND kind='run'
         AND json_extract(data,'$.planId')=?2
         AND (json_extract(data,'$.status') IN ('queued','running')
              OR json_extract(data,'$.delivery')='pending')",
    )?;
    let rows: Vec<String> = stmt
        .query_map([owner, plan_id], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    rows.into_iter()
        .map(|s| serde_json::from_str(&s).map_err(|_| DomainError::from(INTERNAL_ERROR)))
        .collect()
}

fn stop_plan_runs(
    store: &PersonalStore<'_>,
    owner: &str,
    plan_id: &str,
    error: &str,
    cancel_delivery: bool,
) -> Result<(), DomainError> {
    let now = now_ms();
    for mut run in unfinished_runs(store, owner, plan_id)? {
        let rid = run["id"].as_str().unwrap_or_default().to_owned();
        if is_active_run(&run) {
            run["status"] = json!("cancelled");
            run["error"] = json!(error);
            run["finished"] = json!(now);
            store.put(owner, "run", &rid, &run)?;
        } else if cancel_delivery {
            run["delivery"] = json!("cancelled");
            run["error"] = json!(error);
            store.put(owner, "run", &rid, &run)?;
        }
    }
    Ok(())
}

pub(crate) fn invalidate_linked(
    store: &PersonalStore<'_>,
    owner: &str,
    field: &str,
    target_id: &str,
    reason: &str,
) -> Result<(), DomainError> {
    for plan in store.list(owner, "plan")? {
        if plan[field].as_str() != Some(target_id) || plan["status"].as_str() == Some("cancelled") {
            continue;
        }
        let pid = plan["id"].as_str().unwrap_or_default().to_owned();
        stop_plan_runs(store, owner, &pid, reason, true)?;
        let mut updated = plan.clone();
        let next_ver = plan["version"].as_i64().unwrap_or(1) + 1;
        updated["version"] = json!(next_ver);
        updated["updated"] = json!(now_ms());
        updated["inputVersion"] = json!(next_ver);
        if !is_terminal_plan(&plan) {
            updated["status"] = json!("paused");
            updated["reason"] = json!(reason);
        }
        store.put(owner, "plan", &pid, &updated)?;
    }
    if field != "memoryId" {
        return Ok(());
    }
    let mut stmt = store.db.prepare_cached(
        "SELECT data FROM personal_entries WHERE owner=?1 AND kind='run'
         AND (json_extract(data,'$.status') IN ('queued','running')
              OR json_extract(data,'$.delivery') IN ('pending','failed'))
         AND EXISTS (SELECT 1 FROM json_each(data,'$.memoryIds') WHERE value=?2)",
    )?;
    let rows: Vec<String> = stmt
        .query_map([owner, target_id], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for raw in rows {
        let mut run: Value =
            serde_json::from_str(&raw).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        let rid = run["id"].as_str().unwrap_or_default().to_owned();
        if is_active_run(&run) {
            let attempts = run["attempts"].as_i64().unwrap_or(0);
            run["status"] = json!("queued");
            run["retryAt"] = json!(now_ms());
            if let Some(obj) = run.as_object_mut() {
                obj.remove("memoryIds");
            }
            run["requestId"] = json!(format!("{rid}:refresh:{attempts}"));
        } else {
            run["delivery"] = json!("cancelled");
            run["error"] = json!("引用的记忆已更改");
        }
        store.put(owner, "run", &rid, &run)?;
    }
    Ok(())
}

fn prepare_plan(
    store: &PersonalStore<'_>,
    owner: &str,
    input: &Value,
    source: &Source,
    previous: Option<&Ref>,
    is_goal: bool,
) -> Result<Value, DomainError> {
    let old = match previous {
        Some(prev) => Some(store.require(owner, "plan", &prev.id, Some(prev.version))?),
        None => None,
    };
    if let Some(ref o) = old {
        let old_is_goal = o["mode"].as_str() == Some("goal");
        if old_is_goal != is_goal {
            return Err(conflict("分步目标需单独确认修改"));
        }
        if old_is_goal {
            if is_terminal_plan(o) || is_overdue_plan(o, now_ms()) {
                return Err(conflict("这项目标已结束"));
            }
            if source.via == "chat" && o["source"]["roomId"].as_str() != Some(&source.room_id) {
                return Err(conflict("请在原私人对话中调整目标"));
            }
        }
        if o["status"].as_str() == Some("cancelled") {
            return Err(conflict("已取消的计划无法修改"));
        }
    }
    let check_source: Source = old
        .as_ref()
        .and_then(|o| serde_json::from_value(o["source"].clone()).ok())
        .unwrap_or_else(|| source.clone());
    if !store.private_room(owner, &check_source)? {
        return Err(conflict("原私人对话已失效"));
    }
    let skill_version = validate_links(store, owner, input)?;
    let start_str = input["start"].as_str().unwrap_or("");
    let zone = input["zone"].as_str().unwrap_or("Asia/Shanghai");
    let repeat = input["repeat"].as_str().unwrap_or("once");
    let deadline = match input["end"].as_str() {
        Some(end_str) => Some(instant(end_str, zone)?),
        None => None,
    };
    let now = now_ms();
    let mut next = instant(start_str, zone)?;
    if next < now - 60_000 {
        if repeat == "once" {
            return Err(DomainError::bad_request("请选择将来的执行时间"));
        }
        next = next_after(repeat, start_str, zone, now)?
            .ok_or_else(|| DomainError::bad_request("请选择将来的执行时间"))?;
    }
    if let Some(ref o) = old {
        let oid = o["id"].as_str().unwrap_or("");
        if plan_claimed(store, owner, oid, next)? {
            next = next_after(repeat, start_str, zone, next)?
                .ok_or_else(|| conflict("该时刻已经执行过，请另选时间"))?;
        }
    }
    if let Some(dl) = deadline
        && dl <= now.max(next)
    {
        return Err(DomainError::bad_request("截止时间应晚于下次执行时间"));
    }
    let (id, version, plan_source) = match old {
        Some(ref o) => (
            o["id"].as_str().unwrap_or_default().to_owned(),
            o["version"].as_i64().unwrap_or(1) + 1,
            o["source"].clone(),
        ),
        None => (Uuid::new_v4().to_string(), 1, json!(source)),
    };
    let mut plan = input.clone();
    if is_goal {
        let old_steps = old
            .as_ref()
            .and_then(|o| o["steps"].as_array())
            .cloned()
            .unwrap_or_default();
        let completed: Vec<Value> = old_steps
            .iter()
            .filter(|s| s.get("completedAt").is_some() && !s["completedAt"].is_null())
            .cloned()
            .collect();
        let raw_steps = input["steps"]
            .as_array()
            .ok_or_else(|| DomainError::bad_request(INVALID))?;
        if completed.len() + raw_steps.len() < 2 {
            return Err(DomainError::bad_request("请至少列出两个具体步骤"));
        }
        for c in &completed {
            let ct = c["text"].as_str().unwrap_or("");
            if raw_steps.iter().any(|s| s.as_str() == Some(ct)) {
                return Err(DomainError::bad_request(
                    "已完成的步骤会保留，请只填写剩余步骤",
                ));
            }
        }
        let mut combined = completed;
        for step in raw_steps {
            let st = step.as_str().unwrap_or("");
            if let Some(existing) = old_steps.iter().find(|s| s["text"].as_str() == Some(st)) {
                combined.push(existing.clone());
            } else {
                combined.push(json!({ "text": st }));
            }
        }
        plan["mode"] = json!("goal");
        plan["steps"] = Value::Array(combined);
    }
    let status = if old.as_ref().and_then(|o| o["status"].as_str()) == Some("paused") {
        "paused"
    } else {
        "active"
    };
    plan["id"] = json!(id);
    plan["version"] = json!(version);
    plan["source"] = plan_source;
    plan["updated"] = json!(now);
    plan["inputVersion"] = json!(version);
    plan["status"] = json!(status);
    plan["next"] = json!(next);
    if let Some(dl) = deadline {
        plan["deadline"] = json!(dl);
    }
    if let Some(sv) = skill_version {
        plan["skillVersion"] = json!(sv);
    }
    Ok(plan)
}

fn save_plan(
    store: &PersonalStore<'_>,
    owner: &str,
    input: &Value,
    source: &Source,
    previous: Option<&Ref>,
    is_goal: bool,
) -> Result<Ref, DomainError> {
    let plan = prepare_plan(store, owner, input, source, previous, is_goal)?;
    let id = plan["id"].as_str().unwrap_or_default().to_owned();
    let version = plan["version"].as_i64().unwrap_or(1);
    if version > 1 {
        stop_plan_runs(store, owner, &id, "计划已修改", true)?;
    }
    store.put(owner, "plan", &id, &plan)?;
    Ok(Ref { id, version })
}

pub(crate) fn propose_card(
    store: &PersonalStore<'_>,
    owner: &str,
    source: &Source,
    mut proposal: Value,
) -> Result<Ref, DomainError> {
    let kind = proposal["kind"].as_str().unwrap_or("");
    let now = now_ms();
    let mut expires = if kind == "calendar" {
        parse_iso_datetime_ms(proposal["event"]["start"].as_str().unwrap_or("")).unwrap_or(0)
    } else {
        now + 7 * DAY_MS
    };
    let mut card_source = source.clone();
    if kind == "plan" {
        let plan_in = &proposal["plan"];
        if let Some(sid) = plan_in["skillId"].as_str()
            && store.get(owner, "skill", sid)?.is_none()
        {
            return Err(DomainError::bad_request(
                "请使用已有的个人技能 ID。查询活动等内置工具时请省略 skillId 并重新提交。",
            ));
        }
        if let Some(mid) = plan_in["memoryId"].as_str()
            && store.get(owner, "memory", mid)?.is_none()
        {
            return Err(DomainError::bad_request(
                "找不到关联的个人记忆。无需指定记忆时请省略 memoryId 并重新提交。",
            ));
        }
        let plan = prepare_plan(store, owner, plan_in, source, None, false)?;
        if let Some(dl) = plan["deadline"].as_i64() {
            expires = expires.min(dl);
        }
        if plan["repeat"].as_str() == Some("once")
            && let Some(nx) = plan["next"].as_i64()
        {
            expires = expires.min(nx + 60_000);
        }
    }
    if kind == "goal" {
        let prev: Option<Ref> = proposal
            .get("previous")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let plan = prepare_plan(store, owner, &proposal["goal"], source, prev.as_ref(), true)?;
        if card_source.via == "settings"
            && let Some(rid) = plan["source"]["roomId"].as_str()
        {
            card_source.room_id = rid.to_owned();
        }
        if let Some(sv) = plan["skillVersion"].as_i64() {
            proposal["skillVersion"] = json!(sv);
        }
        if let Some(mid) = plan["memoryId"].as_str() {
            let mem = store.require(owner, "memory", mid, None)?;
            proposal["memoryVersion"] = mem["version"].clone();
        }
        if let Some(dl) = plan["deadline"].as_i64() {
            expires = expires.min(dl);
        }
    }
    if expires <= now {
        return Err(DomainError::bad_request("请选择将来的时间"));
    }
    let id = Uuid::new_v4().to_string();
    let mut card = proposal;
    card["id"] = json!(id);
    card["version"] = json!(1);
    card["updated"] = json!(now);
    card["source"] = json!(card_source);
    card["state"] = json!("pending");
    card["expires"] = json!(expires);
    store.put(owner, "card", &id, &card)?;
    Ok(Ref { id, version: 1 })
}

pub(crate) fn preview_card(
    store: &PersonalStore<'_>,
    owner: &str,
    mut card: Value,
) -> Result<Value, DomainError> {
    if card["kind"].as_str() != Some("goal") || card["state"].as_str() != Some("pending") {
        return Ok(card);
    }
    let source: Source = serde_json::from_value(card["source"].clone())
        .map_err(|_| DomainError::from(INTERNAL_ERROR))?;
    if !store.private_room(owner, &source)? {
        card["state"] = json!("cancelled");
        return Ok(card);
    }
    let goal = card["goal"].clone();
    let prev_id = card["previous"]["id"].as_str().map(str::to_owned);
    let prev_ver = card["previous"]["version"].as_i64();
    let current = match prev_id.as_deref() {
        Some(pid) => store.get(owner, "plan", pid)?,
        None => None,
    };
    let skill = match goal["skillId"].as_str() {
        Some(sid) => store.get(owner, "skill", sid)?,
        None => None,
    };
    let mem = match goal["memoryId"].as_str() {
        Some(mid) => store.get(owner, "memory", mid)?,
        None => None,
    };
    if skill.as_ref().and_then(|s| s["version"].as_i64()) != card["skillVersion"].as_i64()
        || mem.as_ref().and_then(|m| m["version"].as_i64()) != card["memoryVersion"].as_i64()
    {
        card["state"] = json!("cancelled");
        return Ok(card);
    }
    if prev_id.is_some() {
        let Some(ref cur) = current else {
            card["state"] = json!("cancelled");
            return Ok(card);
        };
        let cur_input_ver = cur["inputVersion"]
            .as_i64()
            .or_else(|| cur["version"].as_i64())
            .unwrap_or(0);
        let cur_source: Source = serde_json::from_value(cur["source"].clone())
            .map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        if cur["mode"].as_str() != Some("goal")
            || prev_ver.is_some_and(|pv| cur_input_ver > pv)
            || is_terminal_plan(cur)
            || !store.private_room(owner, &cur_source)?
        {
            card["state"] = json!("cancelled");
            return Ok(card);
        }
    }
    if let Some(cur) = current
        && cur["mode"].as_str() == Some("goal")
    {
        card["currentGoal"] = cur;
    }
    if let Some(sk) = skill {
        card["skillName"] = sk["name"].clone();
    }
    if let Some(m) = mem {
        card["memoryText"] = m["text"].clone();
    }
    Ok(card)
}

fn plan_authorized(
    store: &PersonalStore<'_>,
    owner: &str,
    plan: &Value,
    run: Option<&Value>,
) -> Result<bool, DomainError> {
    if matches!(plan["status"].as_str(), Some("cancelled" | "expired"))
        || is_overdue_plan(plan, now_ms())
    {
        return Ok(false);
    }
    if let Some(r) = run
        && !same_inputs(plan, r)
    {
        return Ok(false);
    }
    let Ok(role) = store.account_role(owner) else {
        return Ok(false);
    };
    if let Some(r) = run
        && let Some(run_role) = r["role"].as_str()
        && run_role != role
    {
        return Ok(false);
    }
    let Ok(source) = serde_json::from_value::<Source>(plan["source"].clone()) else {
        return Ok(false);
    };
    if !store.private_room(owner, &source)? {
        return Ok(false);
    }
    match validate_links(store, owner, plan) {
        Ok(sv) => Ok(sv == plan["skillVersion"].as_i64()),
        Err(_) => Ok(false),
    }
}

fn goal_step(
    store: &PersonalStore<'_>,
    owner: &str,
    plan: &Value,
    op: &str,
    reason: Option<&str>,
) -> Result<Ref, DomainError> {
    if plan["mode"].as_str() != Some("goal")
        || is_terminal_plan(plan)
        || !plan_authorized(store, owner, plan, None)?
    {
        return Err(conflict("目标已结束或授权已变更"));
    }
    let steps = plan["steps"]
        .as_array()
        .ok_or_else(|| conflict("这项目标已结束"))?;
    let Some(idx) = steps
        .iter()
        .position(|s| s.get("completedAt").is_none() || s["completedAt"].is_null())
    else {
        return Err(conflict("这项目标已结束"));
    };
    let has_blocker = steps[idx].get("blocker").and_then(Value::as_str).is_some();
    if has_blocker && op != "unblock" {
        return Err(conflict("请先解除这一步的阻塞"));
    }
    if !has_blocker && op == "unblock" {
        return Err(conflict("当前步骤未阻塞"));
    }
    let now = now_ms();
    let mut updated = plan.clone();
    let next_ver = plan["version"].as_i64().unwrap_or(1) + 1;
    updated["version"] = json!(next_ver);
    updated["updated"] = json!(now);
    updated["inputVersion"] = json!(next_ver);
    let mut new_steps = steps.clone();
    if op == "complete" {
        new_steps[idx]["completedAt"] = json!(now);
        if idx + 1 == new_steps.len() {
            updated["status"] = json!("completed");
            updated["next"] = Value::Null;
            if let Some(obj) = updated.as_object_mut() {
                obj.remove("reason");
            }
        }
    } else if op == "block" {
        new_steps[idx]["blocker"] = json!(reason);
    } else if let Some(obj) = new_steps[idx].as_object_mut() {
        obj.remove("blocker");
    }
    updated["steps"] = Value::Array(new_steps);
    let id = plan["id"].as_str().unwrap_or_default().to_owned();
    stop_plan_runs(store, owner, &id, "目标进度已更新", true)?;
    store.put(owner, "plan", &id, &updated)?;
    Ok(Ref {
        id,
        version: next_ver,
    })
}

fn enqueue_plan_run(
    store: &PersonalStore<'_>,
    owner: &str,
    plan: &Value,
    scheduled: i64,
    manual: bool,
) -> Result<(), DomainError> {
    let role = store.account_role(owner)?;
    let run_id = format!("plan:{}", Uuid::new_v4());
    let plan_ver = plan["inputVersion"]
        .as_i64()
        .or_else(|| plan["version"].as_i64())
        .unwrap_or(1);
    let run = json!({
        "id": run_id,
        "planId": plan["id"],
        "planVersion": plan_ver,
        "scheduled": scheduled,
        "manual": manual,
        "status": "queued",
        "attempts": 0,
        "sends": 0,
        "retryAt": now_ms(),
        "role": role,
    });
    store.put(owner, "run", &run_id, &run)
}

fn control_plan(
    store: &PersonalStore<'_>,
    owner: &str,
    plan: &Value,
    op: &str,
) -> Result<Ref, DomainError> {
    let id = plan["id"].as_str().unwrap_or_default().to_owned();
    let next_ver = plan["version"].as_i64().unwrap_or(1) + 1;
    let mut updated = plan.clone();
    updated["version"] = json!(next_ver);
    updated["updated"] = json!(now_ms());
    if op == "delete" || op == "cancel" {
        stop_plan_runs(store, owner, &id, "计划已取消", true)?;
        if op == "delete" {
            let mut stmt = store.db.prepare_cached(
                "SELECT id FROM personal_entries WHERE owner=?1 AND kind='run'
                 AND json_extract(data,'$.planId')=?2",
            )?;
            let run_ids: Vec<String> = stmt
                .query_map([owner, &id], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            for rid in run_ids {
                store.remove(owner, "run", &rid)?;
            }
            store.remove(owner, "plan", &id)?;
            return Ok(Ref {
                id,
                version: next_ver,
            });
        }
        updated["status"] = json!("cancelled");
        updated["next"] = Value::Null;
        if let Some(obj) = updated.as_object_mut() {
            obj.remove("reason");
        }
    } else {
        if is_terminal_plan(plan) || is_overdue_plan(plan, now_ms()) {
            return Err(conflict("这项计划已结束"));
        }
        if op == "pause" {
            updated["status"] = json!("paused");
        }
        if op == "stop" {
            stop_plan_runs(store, owner, &id, "已停止本次执行", false)?;
            if plan["next"].is_null() {
                updated["status"] = json!("paused");
                updated["reason"] = json!("本次执行已停止，请改期或立即执行");
            }
        }
        if op == "resume" || op == "run" {
            let source: Source = serde_json::from_value(plan["source"].clone())
                .map_err(|_| DomainError::from(INTERNAL_ERROR))?;
            if !store.private_room(owner, &source)? {
                return Err(conflict("原私人对话已失效"));
            }
            let sv = validate_links(store, owner, plan)?;
            if let Some(v) = sv {
                updated["skillVersion"] = json!(v);
            } else if let Some(obj) = updated.as_object_mut() {
                obj.remove("skillVersion");
            }
            if let Some(obj) = updated.as_object_mut() {
                obj.remove("reason");
            }
            let active = unfinished_runs(store, owner, &id)?
                .iter()
                .any(is_active_run);
            if op == "resume" {
                updated["status"] = json!("active");
                if updated["next"].is_null() && !active {
                    let repeat = plan["repeat"].as_str().unwrap_or("once");
                    if repeat == "once" {
                        enqueue_plan_run(store, owner, &updated, now_ms(), true)?;
                    } else {
                        let nx = next_after(
                            repeat,
                            plan["start"].as_str().unwrap_or(""),
                            plan["zone"].as_str().unwrap_or("Asia/Shanghai"),
                            now_ms(),
                        )?;
                        updated["next"] = json!(nx);
                    }
                }
            } else {
                if active {
                    return Err(conflict("任务正在执行中"));
                }
                enqueue_plan_run(store, owner, &updated, now_ms(), true)?;
            }
        }
    }
    store.put(owner, "plan", &id, &updated)?;
    Ok(Ref {
        id,
        version: next_ver,
    })
}

fn save_skill(
    store: &PersonalStore<'_>,
    owner: &str,
    source: &Source,
    input: &Value,
    old: Option<&Value>,
) -> Result<Ref, DomainError> {
    if let Some(o) = old {
        let oid = o["id"].as_str().unwrap_or_default();
        invalidate_linked(store, owner, "skillId", oid, "技能内容已更新，请检查后恢复")?;
    }
    let (id, version, enabled, skill_source) = match old {
        Some(o) => (
            o["id"].as_str().unwrap_or_default().to_owned(),
            o["version"].as_i64().unwrap_or(1) + 1,
            o["enabled"].as_bool().unwrap_or(true),
            o["source"].clone(),
        ),
        None => (Uuid::new_v4().to_string(), 1, true, json!(source)),
    };
    let skill = json!({
        "id": id,
        "version": version,
        "updated": now_ms(),
        "source": skill_source,
        "name": input["name"],
        "instructions": input["instructions"],
        "enabled": enabled,
    });
    store.put(owner, "skill", &id, &skill)?;
    Ok(Ref { id, version })
}

fn decide_card(
    store: &PersonalStore<'_>,
    owner: &str,
    card: &Value,
    cmd: &Value,
) -> Result<Ref, DomainError> {
    let action = cmd["action"].as_str().unwrap_or("");
    let state = card["state"].as_str().unwrap_or("");
    let kind = card["kind"].as_str().unwrap_or("");
    let card_id = card["id"].as_str().unwrap_or_default().to_owned();
    let card_ver = card["version"].as_i64().unwrap_or(1);
    let now = now_ms();
    let mut updated = card.clone();
    let next_ver = card_ver + 1;
    updated["version"] = json!(next_ver);
    updated["updated"] = json!(now);

    match action {
        "approve" | "reject" => {
            if state != "pending" || card["expires"].as_i64().unwrap_or(0) <= now {
                return Err(conflict("请求已结束或过期"));
            }
            if action == "approve" {
                let source: Source = serde_json::from_value(card["source"].clone())
                    .map_err(|_| DomainError::from(INTERNAL_ERROR))?;
                if !store.private_room(owner, &source)? {
                    return Err(conflict("原私人对话已失效"));
                }
                updated["approvedAt"] = json!(now);
                updated["state"] = json!(if kind == "calendar" {
                    "waiting"
                } else {
                    "done"
                });
                match kind {
                    "memory" => {
                        let prev: Option<Ref> = card
                            .get("previous")
                            .and_then(|v| serde_json::from_value(v.clone()).ok());
                        memory::remember_memory(
                            store,
                            owner,
                            &source,
                            card["text"].as_str().unwrap_or(""),
                            prev.as_ref(),
                            true,
                        )?;
                    }
                    "skill" => {
                        save_skill(store, owner, &source, &card["skill"], None)?;
                    }
                    "plan" => {
                        save_plan(store, owner, &card["plan"], &source, None, false)?;
                    }
                    "goal" => {
                        let preview = preview_card(store, owner, card.clone())?;
                        if preview["state"].as_str() != Some("pending") {
                            return Err(conflict("目标进度或关联资料已变更，请重新预览"));
                        }
                        let prev = preview.get("currentGoal").and_then(|cg| {
                            Some(Ref {
                                id: cg["id"].as_str()?.to_owned(),
                                version: cg["version"].as_i64()?,
                            })
                        });
                        save_plan(store, owner, &card["goal"], &source, prev.as_ref(), true)?;
                    }
                    _ => {}
                }
            } else {
                updated["state"] = json!("rejected");
            }
            if kind == "memory" {
                updated["text"] = json!("");
            }
        }
        "cancelCard" => {
            if state != "waiting" {
                return Err(default_conflict());
            }
            updated["state"] = json!("cancelled");
        }
        "claim" => {
            if kind != "calendar"
                || state != "waiting"
                || card["approvedAt"].as_i64().is_none()
                || card["expires"].as_i64().unwrap_or(0) <= now
            {
                return Err(default_conflict());
            }
            let source: Source = serde_json::from_value(card["source"].clone())
                .map_err(|_| DomainError::from(INTERNAL_ERROR))?;
            if !store.private_room(owner, &source)? {
                return Err(conflict("原私人对话已失效"));
            }
            updated["state"] = json!("writing");
            updated["device"] = cmd["device"].clone();
            updated["claimVersion"] = json!(next_ver);
        }
        "receipt" => {
            if kind != "calendar" || card["device"].as_str() != cmd["device"].as_str() {
                return Err(conflict("设备回执与操作不匹配"));
            }
            let target_ver = cmd["target"]["version"].as_i64().unwrap_or(0);
            let original_claim = card["claimVersion"].as_i64() == Some(target_ver);
            let replay = original_claim || card_ver == target_ver + 1;
            let cmd_receipt = cmd.get("receipt").and_then(Value::as_str);
            if replay
                && matches!(state, "done" | "unknown")
                && card.get("receipt").and_then(Value::as_str) == cmd_receipt
            {
                return Ok(Ref {
                    id: card_id,
                    version: card_ver,
                });
            }
            if state != "writing" && !(state == "unknown" && cmd_receipt.is_some()) {
                return Err(default_conflict());
            }
            if !original_claim && card_ver != target_ver {
                return Err(default_conflict());
            }
            updated["state"] = json!(if cmd_receipt.is_some() {
                "done"
            } else {
                "unknown"
            });
            if let Some(r) = cmd_receipt {
                updated["receipt"] = json!(r);
            } else if let Some(obj) = updated.as_object_mut() {
                obj.remove("receipt");
            }
        }
        "verify" => {
            if state != "unknown" && state != "writing" {
                return Err(default_conflict());
            }
            let card_updated = card["updated"].as_i64().unwrap_or(0);
            if state == "writing" && now - card_updated < RECEIPT_TIMEOUT_MS {
                return Err(conflict("正在等待设备回执，请稍后核对"));
            }
            let written = cmd["written"].as_bool().unwrap_or(false);
            updated["state"] = json!(if written { "done" } else { "cancelled" });
            updated["receipt"] = json!(if written {
                "本人已核对手机日历"
            } else {
                "本人核对后取消"
            });
        }
        _ => return Err(DomainError::bad_request("未知操作")),
    }
    store.put(owner, "card", &card_id, &updated)?;
    Ok(Ref {
        id: card_id,
        version: next_ver,
    })
}

pub(crate) fn apply_command(
    store: &PersonalStore<'_>,
    user: &User,
    cmd: &Value,
    room_id: &str,
) -> Result<Ref, DomainError> {
    let owner = &user.id;
    let source = Source {
        room_id: room_id.to_owned(),
        message_id: None,
        at: now_ms(),
        via: "settings".to_owned(),
    };
    let action = cmd["action"].as_str().unwrap_or("");
    let prev_ref: Option<Ref> = cmd
        .get("previous")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    match action {
        "settings" => {
            let current = store.settings(user)?;
            if current["version"].as_i64() != cmd["version"].as_i64() {
                return Err(default_conflict());
            }
            let next_ver = current["version"].as_i64().unwrap_or(0) + 1;
            let settings = json!({
                "profile": cmd["profile"],
                "notifications": cmd["notifications"],
                "version": next_ver,
            });
            store.put(owner, "settings", owner, &settings)?;
            for mut run in store.list(owner, "run")? {
                if run["delivery"].as_str() == Some("pending")
                    && run["sends"].as_i64().unwrap_or(0) == 0
                {
                    let rid = run["id"].as_str().unwrap_or_default().to_owned();
                    run["retryAt"] = json!(now_ms());
                    store.put(owner, "run", &rid, &run)?;
                }
            }
            Ok(Ref {
                id: owner.clone(),
                version: next_ver,
            })
        }
        "memory" => memory::remember_memory(
            store,
            owner,
            &source,
            cmd["text"].as_str().unwrap_or(""),
            prev_ref.as_ref(),
            false,
        ),
        "forget" => {
            let target: Ref = serde_json::from_value(cmd["target"].clone())
                .map_err(|_| DomainError::bad_request(INVALID))?;
            let mem = store.require(owner, "memory", &target.id, Some(target.version))?;
            memory::forget_memory(store, owner, &mem, &source, None)
        }
        "skill" => {
            let old = match prev_ref.as_ref() {
                Some(p) => Some(store.require(owner, "skill", &p.id, Some(p.version))?),
                None => None,
            };
            save_skill(store, owner, &source, &cmd["skill"], old.as_ref())
        }
        "toggleSkill" | "deleteSkill" => {
            let target: Ref = serde_json::from_value(cmd["target"].clone())
                .map_err(|_| DomainError::bad_request(INVALID))?;
            let mut skill = store.require(owner, "skill", &target.id, Some(target.version))?;
            invalidate_linked(
                store,
                owner,
                "skillId",
                &target.id,
                "关联技能已变更，请检查后恢复",
            )?;
            let next_ver = skill["version"].as_i64().unwrap_or(1) + 1;
            if action == "deleteSkill" {
                store.remove(owner, "skill", &target.id)?;
            } else {
                skill["version"] = json!(next_ver);
                skill["updated"] = json!(now_ms());
                skill["enabled"] = json!(!skill["enabled"].as_bool().unwrap_or(true));
                store.put(owner, "skill", &target.id, &skill)?;
            }
            Ok(Ref {
                id: target.id,
                version: next_ver,
            })
        }
        "plan" => save_plan(
            store,
            owner,
            &cmd["plan"],
            &source,
            prev_ref.as_ref(),
            false,
        ),
        "goal" => {
            if let Some(prev) = prev_ref {
                let proposal = json!({
                    "kind": "goal",
                    "goal": cmd["goal"],
                    "previous": prev,
                });
                propose_card(store, owner, &source, proposal)
            } else {
                save_plan(store, owner, &cmd["goal"], &source, None, true)
            }
        }
        "goalStep" => {
            let target: Ref = serde_json::from_value(cmd["target"].clone())
                .map_err(|_| DomainError::bad_request(INVALID))?;
            let plan = store.require(owner, "plan", &target.id, Some(target.version))?;
            goal_step(
                store,
                owner,
                &plan,
                cmd["op"].as_str().unwrap_or(""),
                cmd.get("reason").and_then(Value::as_str),
            )
        }
        "control" => {
            let target: Ref = serde_json::from_value(cmd["target"].clone())
                .map_err(|_| DomainError::bad_request(INVALID))?;
            let plan = store.require(owner, "plan", &target.id, Some(target.version))?;
            control_plan(store, owner, &plan, cmd["op"].as_str().unwrap_or(""))
        }
        "retryDelivery" => {
            let rid = cmd["id"].as_str().unwrap_or("");
            let mut run = store
                .get(owner, "run", rid)?
                .ok_or_else(|| conflict("没有可重试的投递"))?;
            if run["delivery"].as_str() != Some("failed") {
                return Err(conflict("没有可重试的投递"));
            }
            let pid = run["planId"].as_str().unwrap_or("");
            let plan = store.require(owner, "plan", pid, None)?;
            if !plan_authorized(store, owner, &plan, Some(&run))? {
                return Err(conflict("请检查计划是否有效"));
            }
            run["delivery"] = json!("pending");
            if let Some(obj) = run.as_object_mut() {
                obj.remove("error");
            }
            run["sends"] = json!(0);
            run["retryAt"] = json!(now_ms());
            store.put(owner, "run", rid, &run)?;
            Ok(Ref {
                id: plan["id"].as_str().unwrap_or_default().to_owned(),
                version: plan["version"].as_i64().unwrap_or(1),
            })
        }
        "receipt" => {
            let target_id = cmd["target"]["id"].as_str().unwrap_or("");
            let card = store.require(owner, "card", target_id, None)?;
            decide_card(store, owner, &card, cmd)
        }
        "calendar" => {
            let mut card_source = source;
            if let Some(prev) = prev_ref {
                let mut old = store.require(owner, "card", &prev.id, Some(prev.version))?;
                if old["kind"].as_str() != Some("calendar")
                    || !matches!(old["state"].as_str(), Some("pending" | "waiting"))
                {
                    return Err(default_conflict());
                }
                if let Ok(s) = serde_json::from_value::<Source>(old["source"].clone()) {
                    card_source = s;
                }
                old["version"] = json!(old["version"].as_i64().unwrap_or(1) + 1);
                old["updated"] = json!(now_ms());
                old["state"] = json!("cancelled");
                store.put(owner, "card", &prev.id, &old)?;
            }
            let mut ev = cmd["event"].clone();
            ev["id"] = json!(Uuid::new_v4().to_string());
            propose_card(
                store,
                owner,
                &card_source,
                json!({ "kind": "calendar", "event": ev }),
            )
        }
        _ => {
            let target: Ref = serde_json::from_value(cmd["target"].clone())
                .map_err(|_| DomainError::bad_request(INVALID))?;
            let card = store.require(owner, "card", &target.id, Some(target.version))?;
            decide_card(store, owner, &card, cmd)
        }
    }
}

// --- Attention Calculation (exact parity with packages/personal/follow-up/items.ts & index.ts) ---

pub(crate) fn compute_attention(
    store: &PersonalStore<'_>,
    user: &User,
    now: i64,
) -> Result<Value, DomainError> {
    let owner = &user.id;
    let settings = store.settings(user)?;
    let zone = settings["notifications"]["zone"]
        .as_str()
        .unwrap_or("Asia/Shanghai");
    let today = local_at(now, zone)?[..10].to_owned();
    let today_date = NaiveDate::parse_from_str(&today, "%Y-%m-%d")
        .map_err(|_| DomainError::from(INTERNAL_ERROR))?;
    let tomorrow_date = today_date
        .succ_opt()
        .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
    let tomorrow = format!(
        "{:04}-{:02}-{:02}",
        tomorrow_date.year(),
        tomorrow_date.month(),
        tomorrow_date.day()
    );
    let mut next_change = instant(&format!("{tomorrow}T00:00"), zone)?;

    let raw_cards = store.list(owner, "card")?;
    let mut cards = Vec::new();
    for card in raw_cards {
        if is_open_card(&card) {
            cards.push(preview_card(store, owner, card)?);
        }
    }
    let plans_list = store.list(owner, "plan")?;
    let runs_list = store.list(owner, "run")?;

    let mut decisions: Vec<(i64, String, Value)> = Vec::new();
    let mut reviewing: HashSet<String> = HashSet::new();
    for card in cards {
        let state = card["state"].as_str().unwrap_or("");
        let expires = card["expires"].as_i64().unwrap_or(0);
        let updated = card["updated"].as_i64().unwrap_or(0);
        let needs =
            is_open_card(&card) && (expires > now || state == "unknown" || state == "writing");
        if !needs {
            continue;
        }
        let exp_state = state == "pending" || state == "waiting";
        if exp_state {
            next_change = next_change.min(expires);
        }
        let at = if exp_state { expires } else { updated };
        let cid = card["id"].as_str().unwrap_or_default().to_owned();
        if card["kind"].as_str() == Some("goal")
            && let Some(prev_id) = card["previous"]["id"].as_str()
        {
            reviewing.insert(prev_id.to_owned());
        }
        decisions.push((at, cid, card));
    }
    decisions.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let mut runs_by_plan: HashMap<String, Vec<Value>> = HashMap::new();
    for run in runs_list {
        if let Some(pid) = run["planId"].as_str() {
            runs_by_plan.entry(pid.to_owned()).or_default().push(run);
        }
    }

    let mut issues_count: usize = 0;
    let mut deadlines_count: usize = 0;
    let mut running_count: usize = 0;
    let empty_runs = Vec::new();

    for plan in &plans_list {
        let status = plan["status"].as_str().unwrap_or("");
        if status == "cancelled" || status == "expired" {
            continue;
        }
        if let Some(dl) = plan["deadline"].as_i64() {
            if dl <= now {
                continue;
            }
            next_change = next_change.min(dl);
        }
        let pid = plan["id"].as_str().unwrap_or("");
        let runs = runs_by_plan.get(pid).unwrap_or(&empty_runs);
        let has_delivery_issue = runs.iter().any(|r| {
            r["delivery"].as_str() == Some("failed")
                && r["status"].as_str() == Some("succeeded")
                && same_inputs(plan, r)
                && !matches!(status, "cancelled" | "expired")
                && plan["deadline"].as_i64().is_none_or(|d| d > now)
        });
        if has_delivery_issue {
            issues_count += 1;
            continue;
        }
        if status == "completed" {
            continue;
        }
        let current = runs.iter().find(|r| same_inputs(plan, r));
        let active = runs
            .iter()
            .find(|r| is_active_run(r) && same_inputs(plan, r));
        let failed = current.is_some_and(|r| {
            r["status"].as_str() == Some("failed")
                && (status == "failed"
                    || plan["updated"].as_i64().unwrap_or(0)
                        <= r["finished"]
                            .as_i64()
                            .or_else(|| r["scheduled"].as_i64())
                            .unwrap_or(0))
        });
        let paused_with_reason =
            status == "paused" && plan["reason"].as_str().is_some_and(|s| !s.is_empty());
        if active.is_none() && (status == "failed" || failed || paused_with_reason) {
            issues_count += 1;
            continue;
        }
        if active.is_none() && (status != "active" || reviewing.contains(pid)) {
            continue;
        }
        if plan["mode"].as_str() == Some("goal")
            && plan["steps"].as_array().is_some_and(|steps| {
                steps
                    .iter()
                    .all(|s| s.get("completedAt").is_some() && !s["completedAt"].is_null())
            })
        {
            continue;
        }
        if plan["mode"].as_str() == Some("goal")
            && let Some(dl) = plan["deadline"].as_i64()
            && local_at(dl, zone)?[..10] <= *tomorrow
        {
            deadlines_count += 1;
            if active.is_some() {
                running_count += 1;
            }
        } else if active.is_some() {
            running_count += 1;
        }
    }

    let total_decisions = decisions.len();
    let mut visible_decisions = Vec::new();
    for (_, _, card) in decisions {
        let state = card["state"].as_str().unwrap_or("");
        let updated = card["updated"].as_i64().unwrap_or(0);
        if state == "writing" && updated + RECEIPT_TIMEOUT_MS > now {
            next_change = next_change.min(updated + RECEIPT_TIMEOUT_MS);
            continue;
        }
        visible_decisions.push(card);
    }

    let device = if visible_decisions.is_empty() && total_decisions > 0 {
        Some("writing")
    } else if let Some(first) = visible_decisions.first()
        && first["kind"].as_str() == Some("calendar")
        && first["state"].as_str() != Some("pending")
    {
        if first["state"].as_str() == Some("waiting") {
            Some("waiting")
        } else {
            Some("unknown")
        }
    } else {
        None
    };

    let mut out = json!({
        "decisions": visible_decisions.len(),
        "issues": issues_count,
        "deadlines": deadlines_count,
        "running": running_count,
        "nextChange": next_change,
    });
    if let Some(d) = device {
        out["device"] = json!(d);
    }
    Ok(out)
}
