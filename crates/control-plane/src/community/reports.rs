use std::collections::HashMap;

use axum::{Json, extract::RawQuery};
use chrono::NaiveDate;
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use super::{
    DAY_MS, HOUR_MS, TIME_ZONE, local_time_cn, month_start_cn, parse_local_cn_datetime,
    previous_month_cn, product_name, run_community_read,
};
use crate::social::{Account, DomainError, JsonResult, now_ms};

struct ReportWindow {
    days: i64,
    from: i64,
    until: i64,
}

fn report_window(days_param: Option<&str>, now: i64) -> Result<ReportWindow, DomainError> {
    let days_str = days_param.unwrap_or("30");
    let days: i64 = match days_str {
        "7" => 7,
        "30" => 30,
        "90" => 90,
        _ => return Err(DomainError::bad_request("请求数据格式有误")),
    };
    let today_str = &local_time_cn(now)[..10];
    let today = parse_local_cn_datetime(&format!("{today_str}T00:00")).unwrap_or(now);
    Ok(ReportWindow {
        days,
        from: today - (days - 1) * DAY_MS,
        until: now,
    })
}

fn usage_report(db: &Connection, from: i64, until: i64) -> Result<Vec<Value>, DomainError> {
    let mut stmt = db.prepare_cached(
        "SELECT model,
                sum(status='succeeded') AS succeeded,
                sum(status='failed') AS failed,
                sum(status='stopped') AS stopped,
                count(totalTokens) AS metered,
                sum(inputTokens) AS inputTokens,
                sum(outputTokens) AS outputTokens,
                sum(totalTokens) AS totalTokens,
                CASE WHEN count(cost)=count(*) THEN sum(cost) END AS cost
         FROM community_usage WHERE finishedAt BETWEEN ?1 AND ?2
         GROUP BY model ORDER BY count(*) DESC, model",
    )?;
    let rows = stmt
        .query_map(params![from, until], |row| {
            Ok(json!({
                "model": row.get::<_, String>(0)?,
                "succeeded": row.get::<_, i64>(1)?,
                "failed": row.get::<_, i64>(2)?,
                "stopped": row.get::<_, i64>(3)?,
                "metered": row.get::<_, i64>(4)?,
                "inputTokens": row.get::<_, Option<i64>>(5)?,
                "outputTokens": row.get::<_, Option<i64>>(6)?,
                "totalTokens": row.get::<_, Option<i64>>(7)?,
                "cost": row.get::<_, Option<f64>>(8)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

fn usage_trends(db: &Connection, days_param: Option<&str>) -> Result<Value, DomainError> {
    let now = now_ms();
    let range = report_window(days_param, now)?;
    let count: i64 = if range.days == 7 { 7 } else { 6 };
    let interval = (range.days / count) * DAY_MS;
    let mut stmt = db.prepare_cached(
        "SELECT cast((finishedAt - ?1) / ?2 AS integer) AS bucket,
                count(*) AS runs,
                count(totalTokens) AS metered,
                sum(totalTokens) AS tokens,
                count(cost) AS priced,
                sum(cost) AS cost
         FROM community_usage WHERE finishedAt BETWEEN ?3 AND ?4 GROUP BY bucket",
    )?;
    type BucketTuple = (i64, i64, Option<i64>, i64, Option<f64>);
    let mut buckets: HashMap<i64, BucketTuple> = HashMap::new();
    let mut rows = stmt.query(params![range.from, interval, range.from, range.until])?;
    while let Some(r) = rows.next()? {
        buckets.insert(
            r.get(0)?,
            (r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?),
        );
    }
    let mut periods = Vec::with_capacity(count as usize);
    for i in 0..count {
        let start = range.from + i * interval;
        let end = range.until.min(start + interval - 1);
        let (runs, metered, tokens, priced, cost) = buckets
            .get(&i)
            .cloned()
            .unwrap_or((0, 0, None, 0, None));
        periods.push(json!({
            "start": start,
            "end": end,
            "runs": runs,
            "metered": metered,
            "tokens": tokens,
            "priced": priced,
            "cost": cost,
        }));
    }
    let models = usage_report(db, range.from, range.until)?;
    Ok(json!({
        "days": range.days,
        "from": range.from,
        "until": range.until,
        "timeZone": TIME_ZONE,
        "periods": periods,
        "models": models,
    }))
}

fn request_summary(
    db: &Connection,
    advisor_id: &str,
    days_param: Option<&str>,
) -> Result<Value, DomainError> {
    let now = now_ms();
    let range = match days_param.unwrap_or("all") {
        "all" => ReportWindow {
            days: 0,
            from: 0,
            until: now,
        },
        other => report_window(Some(other), now)?,
    };
    let row = db
        .prepare_cached(
            "WITH assigned AS (
               SELECT status, createdAt,
                      (SELECT min(sentAt) FROM community_replies WHERE requestId=t.id) AS firstReply
               FROM community_requests t
               WHERE advisorId=?1 AND roomId IS NOT NULL AND createdAt BETWEEN ?2 AND ?3
             ), times AS (
               SELECT status, createdAt,
                      CASE WHEN firstReply BETWEEN createdAt AND ?4 THEN firstReply-createdAt END AS delay
               FROM assigned
             )
             SELECT count(*) AS total,
                    count(*) FILTER (WHERE status='待接手') AS pending,
                    count(*) FILTER (WHERE status='跟进中') AS active,
                    count(*) FILTER (WHERE status='已办结') AS resolved,
                    min(createdAt) FILTER (WHERE status='待接手') AS oldestPending,
                    count(delay) AS replied,
                    avg(delay) AS meanReplyMs
             FROM times",
        )?
        .query_row(params![advisor_id, range.from, range.until, range.until], |r| {
            Ok(json!({
                "days": range.days,
                "from": range.from,
                "until": range.until,
                "timeZone": TIME_ZONE,
                "total": r.get::<_, i64>(0)?,
                "counts": {
                    "待接手": r.get::<_, i64>(1)?,
                    "跟进中": r.get::<_, i64>(2)?,
                    "已办结": r.get::<_, i64>(3)?,
                },
                "oldestPending": r.get::<_, Option<i64>>(4)?,
                "replied": r.get::<_, i64>(5)?,
                "meanReplyMs": r.get::<_, Option<f64>>(6)?,
            }))
        })?;
    Ok(row)
}

pub(crate) fn attendance_report(
    db: &Connection,
    month_param: Option<&str>,
) -> Result<Value, DomainError> {
    let now = now_ms();
    let default_month = previous_month_cn(now);
    let month = month_param.unwrap_or(&default_month);
    let Some(first) = month_start_cn(month) else {
        return Err(DomainError::bad_request("统计月份请使用 YYYY-MM 格式。"));
    };
    let year: i32 = month[0..4].parse().unwrap_or(2026);
    let mon: u32 = month[5..7].parse().unwrap_or(1);
    let next_month_first = if mon == 12 {
        NaiveDate::from_ymd_opt(year + 1, 1, 1)
    } else {
        NaiveDate::from_ymd_opt(year, mon + 1, 1)
    }
    .ok_or_else(|| DomainError::bad_request("统计月份请使用 YYYY-MM 格式。"))?;
    let last_day = next_month_first
        .pred_opt()
        .ok_or_else(|| DomainError::bad_request("统计月份请使用 YYYY-MM 格式。"))?;
    let period_end_ms = last_day
        .and_hms_opt(0, 0, 0)
        .unwrap()
        .and_utc()
        .timestamp_millis()
        + 16 * HOUR_MS;
    let last_day_str = last_day.format("%Y-%m-%d").to_string();

    struct RecordRow {
        id: String,
        title: String,
        category: String,
        checked_in: Option<i64>,
        version: i64,
        date: String,
        registrations: i64,
    }
    let mut stmt = db.prepare_cached(
        "SELECT e.id,e.title,e.category,e.checkedIn,e.version,
                date(e.start / 1000, 'unixepoch', '+8 hours') AS date,
                COALESCE(SUM(b.seats),0) AS registrations
         FROM community_events e LEFT JOIN community_bookings b ON e.id=b.eventId
         WHERE e.start>=?1 AND e.start<?2 AND e.start<=?3
         GROUP BY e.id ORDER BY e.start",
    )?;
    let records: Vec<RecordRow> = stmt
        .query_map(params![first, period_end_ms, now], |r| {
            Ok(RecordRow {
                id: r.get(0)?,
                title: r.get(1)?,
                category: r.get(2)?,
                checked_in: r.get(3)?,
                version: r.get(4)?,
                date: r.get(5)?,
                registrations: r.get(6)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    let mut category_order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<&RecordRow>> = HashMap::new();
    for rec in &records {
        if !groups.contains_key(&rec.category) {
            category_order.push(rec.category.clone());
        }
        groups.entry(rec.category.clone()).or_default().push(rec);
    }

    let mut categories: Vec<(String, Option<f64>, Value)> = Vec::with_capacity(category_order.len());
    for cat in category_order {
        let rows = &groups[&cat];
        let registrations: i64 = rows.iter().map(|r| r.registrations).sum();
        let missing = rows
            .iter()
            .any(|r| r.registrations > 0 && r.checked_in.is_none());
        let checked_in: Option<i64> = if missing {
            None
        } else {
            Some(rows.iter().map(|r| r.checked_in.unwrap_or(0)).sum())
        };
        let rate: Option<f64> = match (registrations > 0, checked_in) {
            (true, Some(ci)) => Some(ci as f64 / registrations as f64),
            _ => None,
        };
        let quality = if registrations == 0 {
            "不适用"
        } else if missing {
            "数据不完整"
        } else {
            "完整"
        };
        let obj = json!({
            "category": cat,
            "events": rows.len(),
            "registrations": registrations,
            "checkedIn": checked_in,
            "rate": rate,
            "quality": quality,
        });
        categories.push((cat, rate, obj));
    }

    let lowest_rate = categories
        .iter()
        .filter_map(|(_, r, _)| *r)
        .fold(f64::INFINITY, f64::min);
    let lowest: Vec<String> = if lowest_rate.is_finite() {
        categories
            .iter()
            .filter(|(_, r, _)| *r == Some(lowest_rate))
            .map(|(cat, _, _)| cat.clone())
            .collect()
    } else {
        Vec::new()
    };

    let total_registrations: i64 = records.iter().map(|r| r.registrations).sum();
    let known_check_ins: i64 = records.iter().map(|r| r.checked_in.unwrap_or(0)).sum();
    let missing_events = records
        .iter()
        .filter(|r| r.registrations > 0 && r.checked_in.is_none())
        .count();
    let record_views: Vec<Value> = records
        .into_iter()
        .map(|r| {
            json!({
                "id": r.id,
                "title": r.title,
                "date": r.date,
                "category": r.category,
                "registrations": r.registrations,
                "checkedIn": r.checked_in,
                "version": r.version,
            })
        })
        .collect();
    let category_views: Vec<Value> = categories.into_iter().map(|(_, _, v)| v).collect();

    Ok(json!({
        "month": month,
        "timeZone": TIME_ZONE,
        "period": format!("{month}-01 至 {last_day_str}"),
        "definition": "按开场时间统计已开场活动。到场率 = 有效签到人数 ÷ 报名人数。报名含同行席位，扣除取消。零报名及缺签到的类别不参与排名。",
        "source": format!("{} 社群 · 活动登记簿、预约席位与现场签到表（含演示数据）", product_name()),
        "eventCount": record_views.len(),
        "registrations": total_registrations,
        "knownCheckIns": known_check_ins,
        "missingEvents": missing_events,
        "lowest": lowest,
        "categories": category_views,
        "records": record_views,
    }))
}

// --- HTTP Handlers ---

pub(super) async fn usage_handler(account: Account) -> JsonResult {
    run_community_read(account, true, |ctx| {
        let now = now_ms();
        Ok(Value::Array(usage_report(ctx.db, now - 30 * DAY_MS, now)?))
    })
    .await
    .map(Json)
}

pub(super) async fn usage_trends_handler(
    account: Account,
    RawQuery(query): RawQuery,
) -> JsonResult {
    let days = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "days")
        .map(|(_, v)| v.into_owned());
    run_community_read(account, true, move |ctx| {
        usage_trends(ctx.db, days.as_deref())
    })
    .await
    .map(Json)
}

pub(super) async fn request_summary_handler(
    account: Account,
    RawQuery(query): RawQuery,
) -> JsonResult {
    let days = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "days")
        .map(|(_, v)| v.into_owned());
    run_community_read(account, true, move |ctx| {
        request_summary(ctx.db, &ctx.user.id, days.as_deref())
    })
    .await
    .map(Json)
}
