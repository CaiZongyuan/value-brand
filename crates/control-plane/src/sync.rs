use axum::{
    Json,
    extract::{RawQuery, State},
    http::StatusCode,
};
use rusqlite::{ToSql, params};
use serde::Serialize;

use crate::{ApiError, Snapshot, User};

const PAGE_SIZE: usize = 100;
const SCAN_LIMIT: i64 = 2000;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

#[derive(Serialize)]
struct Change {
    seq: i64,
    kind: String,
    key: String,
}

#[derive(Serialize)]
pub(super) struct Page {
    changes: Vec<Change>,
    cursor: i64,
    more: bool,
}

fn cursor(raw: &str) -> Result<i64, ApiError> {
    let invalid = ApiError(StatusCode::BAD_REQUEST, "无效的同步游标");
    if !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid);
    }
    raw.parse::<i64>()
        .ok()
        .filter(|seq| *seq <= MAX_SAFE_INTEGER)
        .ok_or(invalid)
}

pub(super) async fn page(
    user: User,
    State(state): State<Snapshot>,
    RawQuery(query): RawQuery,
) -> Result<Json<Page>, ApiError> {
    // Hono's req.query(name) takes the first occurrence, including an empty value.
    let query = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes());
    let first = |name: &str| {
        query
            .clone()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value)
    };
    let after = cursor(first("after").as_deref().unwrap_or("0"))?;
    let compact = first("compact").as_deref() == Some("1");
    tokio::task::spawn_blocking(move || read_page(&state, &user, after, compact))
        .await
        .map_err(|_| crate::INTERNAL_ERROR)?
}

fn read_page(
    state: &Snapshot,
    user: &User,
    after: i64,
    compact: bool,
) -> Result<Json<Page>, ApiError> {
    let db = state.read_connection()?;
    if after != 0
        && !db
            .prepare_cached("SELECT 1 FROM auth_changes WHERE user_id=? AND seq=?")?
            .exists(params![user.id, after])?
    {
        return Err(ApiError(StatusCode::CONFLICT, "同步游标已失效，请重新同步"));
    }

    // Limit the scan before grouping. A removal and an update with the same key both survive.
    let limit = PAGE_SIZE as i64 + 1;
    let (sql, args): (&str, &[&dyn ToSql]) = if compact {
        (
            "SELECT max(seq), kind, key FROM (
                 SELECT seq, kind, key FROM auth_changes WHERE user_id=? AND seq>? ORDER BY seq LIMIT ?
             ) GROUP BY kind, key ORDER BY max(seq) LIMIT ?",
            params![user.id, after, SCAN_LIMIT, limit],
        )
    } else {
        (
            "SELECT seq, kind, key FROM auth_changes WHERE user_id=? AND seq>? ORDER BY seq LIMIT ?",
            params![user.id, after, limit],
        )
    };
    let mut changes = db
        .prepare_cached(sql)?
        .query_map(args, |row| {
            Ok(Change {
                seq: row.get(0)?,
                kind: row.get(1)?,
                key: row.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let overflow = changes.len() > PAGE_SIZE;
    changes.truncate(PAGE_SIZE);
    let cursor = changes.last().map_or(after, |change| change.seq);
    let more = overflow
        || (compact
            && cursor - after >= SCAN_LIMIT
            && db
                .prepare_cached("SELECT 1 FROM auth_changes WHERE user_id=? AND seq>? LIMIT 1")?
                .exists(params![user.id, cursor])?);
    Ok(Json(Page {
        changes,
        cursor,
        more,
    }))
}
