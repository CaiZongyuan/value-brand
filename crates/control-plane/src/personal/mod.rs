//! Personal domain: profile, preferences, memory (A6), skills, plans, goals, cards, and attention.
pub(crate) mod memory;
pub(crate) mod plans;
#[cfg(test)]
mod tests;

use axum::{Json, Router, body::Bytes, extract::RawQuery, routing::get};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    INTERNAL_ERROR, Snapshot, User,
    social::{
        Account, DomainError, JsonResult, ensure_main_room, notify_user, now_ms,
        product_default_assistant, verify_session,
    },
};

pub(crate) const RECEIPT_TIMEOUT_MS: i64 = 60_000;
const LEGACY_ASSISTANT: &str = "Vivian";
const DEFAULT_TONE: &str = "温和、简洁";
const DEFAULT_INSTRUCTIONS: &str = "";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssistantDefaults {
    pub assistant: String,
    pub tone: String,
    pub instructions: String,
}

impl AssistantDefaults {
    pub(crate) fn platform() -> Self {
        Self {
            assistant: product_default_assistant().to_owned(),
            tone: DEFAULT_TONE.to_owned(),
            instructions: DEFAULT_INSTRUCTIONS.to_owned(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Source {
    pub room_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    pub at: i64,
    pub via: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Ref {
    pub id: String,
    pub version: i64,
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub(crate) fn conflict(msg: &str) -> DomainError {
    DomainError::conflict(msg)
}

pub(crate) fn default_conflict() -> DomainError {
    conflict("这条记录已更新，请刷新后再试")
}

pub(crate) struct PersonalStore<'a> {
    pub db: &'a Connection,
    pub user: &'a User,
    pub community: bool,
}

fn legacy_customized(saved: &Value) -> Vec<String> {
    if let Some(arr) = saved.get("customized").and_then(Value::as_array) {
        return arr
            .iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();
    }
    let profile = &saved["profile"];
    let mut fields = Vec::new();
    for (key, legacy) in [
        ("assistant", LEGACY_ASSISTANT),
        ("tone", DEFAULT_TONE),
        ("instructions", DEFAULT_INSTRUCTIONS),
    ] {
        let val = profile[key].as_str().unwrap_or("");
        if !val.is_empty() && val != legacy {
            fields.push(key.to_owned());
        }
    }
    fields
}

/// Returns which assistant fields the owner has personally customized (used by community admin overview).
pub(crate) fn personalized_fields(
    db: &Connection,
    owner: &str,
) -> Result<Vec<String>, DomainError> {
    if !db.table_exists(None, "personal_entries")? {
        return Ok(Vec::new());
    }
    let raw: Option<String> = db
        .prepare_cached(
            "SELECT data FROM personal_entries WHERE owner=?1 AND kind='settings' AND id=?1",
        )?
        .query_row([owner], |row| row.get(0))
        .optional()?;
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let parsed: Value = serde_json::from_str(&raw).unwrap_or_default();
    Ok(legacy_customized(&parsed))
}

/// Resolves community assistant defaults for a user following the exact priority chain:
/// user override > user's extra groups (in order) > primary group > community default > platform default.
pub(crate) fn community_assistant_defaults(
    db: &Connection,
    user_id: &str,
) -> Result<AssistantDefaults, DomainError> {
    let platform = AssistantDefaults::platform();
    if !db.table_exists(None, "community_assistants")? {
        return Ok(platform);
    }
    let read_tpl =
        |scope: &str, target: &str| -> Result<(String, String, String, Vec<String>), DomainError> {
            let row = db
                .prepare_cached(
                    "SELECT assistant,tone,instructions,groups FROM community_assistants
                 WHERE scope=?1 AND target=?2",
                )?
                .query_row([scope, target], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                })
                .optional()?;
            if let Some((a, t, i, g)) = row {
                let groups = serde_json::from_str::<Vec<String>>(&g).unwrap_or_default();
                Ok((a, t, i, groups))
            } else {
                Ok((String::new(), String::new(), String::new(), Vec::new()))
            }
        };
    let user_tpl = read_tpl("user", user_id)?;
    let primary_group: String = if db.table_exists(None, "community_members")? {
        db.prepare_cached("SELECT groupName FROM community_members WHERE userId=?1")?
            .query_row([user_id], |row| row.get(0))
            .optional()?
            .unwrap_or_else(|| "雅集会员".to_owned())
    } else {
        "雅集会员".to_owned()
    };
    let mut layers: Vec<(String, String, String)> = Vec::new();
    layers.push((user_tpl.0.clone(), user_tpl.1.clone(), user_tpl.2.clone()));
    let mut seen_groups = std::collections::HashSet::new();
    for g in user_tpl.3.into_iter().chain(std::iter::once(primary_group)) {
        if seen_groups.insert(g.clone()) {
            let (a, t, i, _) = read_tpl("group", &g)?;
            layers.push((a, t, i));
        }
    }
    let (da, dt, di, _) = read_tpl("default", "")?;
    layers.push((da, dt, di));

    let mut effective = platform;
    if let Some(a) = layers.iter().find(|l| !l.0.is_empty()).map(|l| &l.0) {
        effective.assistant = a.clone();
    }
    if let Some(t) = layers.iter().find(|l| !l.1.is_empty()).map(|l| &l.1) {
        effective.tone = t.clone();
    }
    if let Some(i) = layers.iter().find(|l| !l.2.is_empty()).map(|l| &l.2) {
        effective.instructions = i.clone();
    }
    Ok(effective)
}

impl<'a> PersonalStore<'a> {
    pub(crate) fn notify(&self, owner: &str, id: &str) -> Result<(), DomainError> {
        notify_user(self.db, owner, "personal", id)
    }

    pub(crate) fn account_role(&self, owner: &str) -> Result<String, DomainError> {
        let role: Option<String> = self
            .db
            .prepare_cached("SELECT role FROM auth_user WHERE id=?1")?
            .query_row([owner], |row| row.get(0))
            .optional()?;
        match role.as_deref() {
            Some("admin") => Ok("admin".to_owned()),
            Some("user") => Ok("user".to_owned()),
            _ => Err(DomainError::forbidden("账号授权已失效")),
        }
    }

    pub(crate) fn has_chat(&self) -> Result<bool, DomainError> {
        Ok(self.db.table_exists(None, "chat_runs")?)
    }

    pub(crate) fn private_room(&self, owner: &str, source: &Source) -> Result<bool, DomainError> {
        if !self.has_chat()? {
            return Ok(true);
        }
        let exists = self
            .db
            .prepare_cached(
                "SELECT 1 FROM chat_rooms r
                 JOIN chat_members u ON u.roomId=r.id AND u.participantId=r.ownerId AND u.kind='human' AND u.endSeq IS NULL
                 JOIN chat_members a ON a.roomId=r.id AND a.participantId='agent:' || r.ownerId AND a.kind='agent' AND a.endSeq IS NULL
                 WHERE r.id=?1 AND r.ownerId=?2 AND r.kind IN ('main','topic') AND r.closed=0
                   AND (SELECT count(*) FROM chat_members WHERE roomId=r.id AND endSeq IS NULL)=2
                   AND (?3 IS NULL OR EXISTS (SELECT 1 FROM chat_messages m WHERE m.id=?3 AND m.conversationId=r.id
                     AND m.senderId=r.ownerId AND m.status='sent' AND m.seq>=max(u.startSeq,a.startSeq)))",
            )?
            .exists(params![source.room_id, owner, source.message_id])?;
        Ok(exists)
    }

    pub(crate) fn memory_paused(&self, owner: &str, message_id: &str) -> Result<bool, DomainError> {
        if !self.has_chat()? {
            return Ok(false);
        }
        let agent_id = format!("agent:{owner}");
        Ok(self
            .db
            .prepare_cached(
                "SELECT 1 FROM chat_runs
                 WHERE sourceId=?1 AND agentId=?2 AND retryOf IS NULL
                   AND json_extract(contextPolicy,'$.memoryEnabled')=0",
            )?
            .exists([message_id, &agent_id])?)
    }

    pub(crate) fn later(
        &self,
        source_at: i64,
        source_msg: Option<&str>,
        cutoff_at: i64,
        cutoff_msg: Option<&str>,
    ) -> Result<bool, DomainError> {
        if source_at != cutoff_at {
            return Ok(source_at > cutoff_at);
        }
        let (Some(sm), Some(cm)) = (source_msg, cutoff_msg) else {
            return Ok(false);
        };
        if !self.has_chat()? {
            return Ok(false);
        }
        Ok(self
            .db
            .prepare_cached(
                "SELECT 1 FROM chat_messages m JOIN chat_messages boundary
                 ON m.rowid>boundary.rowid WHERE m.id=?1 AND boundary.id=?2",
            )?
            .exists([sm, cm])?)
    }

    pub(crate) fn once(
        &self,
        owner: &str,
        request: &str,
        payload: &Value,
        work: impl FnOnce() -> Result<Option<Ref>, DomainError>,
    ) -> Result<Option<Ref>, DomainError> {
        let bytes = serde_json::to_vec(payload).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        let fp = sha256_hex(&bytes);
        let prior = self
            .db
            .prepare_cached(
                "SELECT fingerprint, outcome FROM personal_requests WHERE owner=?1 AND request=?2",
            )?
            .query_row([owner, request], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .optional()?;
        if let Some((prior_fp, outcome_raw)) = prior {
            if prior_fp != fp {
                return Err(conflict("请求编号已使用，请重新提交"));
            }
            let outcome: Option<Ref> = serde_json::from_str(&outcome_raw)
                .map_err(|_| DomainError::from(INTERNAL_ERROR))?;
            return Ok(outcome);
        }
        let outcome = work()?;
        let outcome_raw =
            serde_json::to_string(&outcome).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        self.db
            .prepare_cached(
                "INSERT INTO personal_requests(owner,request,fingerprint,outcome) VALUES (?1,?2,?3,?4)",
            )?
            .execute([owner, request, &fp, &outcome_raw])?;
        Ok(outcome)
    }

    pub(crate) fn get(
        &self,
        owner: &str,
        kind: &str,
        id: &str,
    ) -> Result<Option<Value>, DomainError> {
        let raw: Option<String> = self
            .db
            .prepare_cached(
                "SELECT data FROM personal_entries WHERE owner=?1 AND kind=?2 AND id=?3",
            )?
            .query_row([owner, kind, id], |row| row.get(0))
            .optional()?;
        match raw {
            Some(s) => Ok(Some(
                serde_json::from_str(&s).map_err(|_| DomainError::from(INTERNAL_ERROR))?,
            )),
            None => Ok(None),
        }
    }

    pub(crate) fn require(
        &self,
        owner: &str,
        kind: &str,
        id: &str,
        version: Option<i64>,
    ) -> Result<Value, DomainError> {
        let entry = self
            .get(owner, kind, id)?
            .ok_or_else(|| DomainError::not_found("找不到此记录"))?;
        if let Some(expected) = version
            && entry["version"].as_i64() != Some(expected)
        {
            return Err(default_conflict());
        }
        Ok(entry)
    }

    pub(crate) fn list(&self, owner: &str, kind: &str) -> Result<Vec<Value>, DomainError> {
        let mut stmt = self.db.prepare_cached(
            "SELECT data FROM personal_entries WHERE owner=?1 AND kind=?2
             ORDER BY coalesce(json_extract(data,'$.updated'),json_extract(data,'$.scheduled')) DESC, rowid DESC",
        )?;
        let rows: Vec<String> = stmt
            .query_map([owner, kind], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        rows.into_iter()
            .map(|s| serde_json::from_str(&s).map_err(|_| DomainError::from(INTERNAL_ERROR)))
            .collect()
    }

    pub(crate) fn put(
        &self,
        owner: &str,
        kind: &str,
        id: &str,
        value: &Value,
    ) -> Result<(), DomainError> {
        let to_store = if kind == "settings" {
            self.prepare_saved_settings(owner, value)?
        } else {
            value.clone()
        };
        let encoded =
            serde_json::to_string(&to_store).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
        self.db
            .prepare_cached(
                "INSERT INTO personal_entries(owner,kind,id,data) VALUES (?1,?2,?3,?4)
                 ON CONFLICT(owner,kind,id) DO UPDATE SET data=excluded.data",
            )?
            .execute([owner, kind, id, &encoded])?;
        if kind != "withdrawal" {
            self.notify(owner, id)?;
        }
        Ok(())
    }

    pub(crate) fn remove(&self, owner: &str, kind: &str, id: &str) -> Result<(), DomainError> {
        self.db
            .prepare_cached("DELETE FROM personal_entries WHERE owner=?1 AND kind=?2 AND id=?3")?
            .execute([owner, kind, id])?;
        self.notify(owner, id)?;
        Ok(())
    }

    fn defaults(&self, owner: &str) -> Result<AssistantDefaults, DomainError> {
        if self.community {
            community_assistant_defaults(self.db, owner)
        } else {
            Ok(AssistantDefaults::platform())
        }
    }

    pub(crate) fn settings(&self, user: &User) -> Result<Value, DomainError> {
        let saved = self.get(&user.id, "settings", &user.id)?;
        let defaults = self.defaults(&user.id)?;
        let platform = AssistantDefaults::platform();
        let nickname = saved
            .as_ref()
            .and_then(|s| s["profile"]["nickname"].as_str())
            .unwrap_or(&user.name)
            .to_owned();
        let auto_memory = saved
            .as_ref()
            .and_then(|s| s["profile"]["autoMemory"].as_bool())
            .unwrap_or(true);
        let mut assistant = defaults.assistant.clone();
        let mut tone = defaults.tone.clone();
        let mut instructions = defaults.instructions.clone();
        if let Some(ref s) = saved {
            for key in legacy_customized(s) {
                if let Some(val) = s["profile"][&key].as_str() {
                    match key.as_str() {
                        "assistant" => assistant = val.to_owned(),
                        "tone" => tone = val.to_owned(),
                        "instructions" => instructions = val.to_owned(),
                        _ => {}
                    }
                }
            }
        }
        let revision: i64 = if defaults != platform {
            let bytes =
                serde_json::to_vec(&defaults).map_err(|_| DomainError::from(INTERNAL_ERROR))?;
            let digest = Sha256::digest(bytes);
            let mut acc: i64 = 0;
            for &b in &digest[0..6] {
                acc = (acc << 8) | i64::from(b);
            }
            acc
        } else {
            0
        };
        let saved_version = saved
            .as_ref()
            .and_then(|s| s["version"].as_i64())
            .unwrap_or(0);
        let notifications = saved
            .as_ref()
            .and_then(|s| s.get("notifications"))
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| {
                json!({
                    "proactive": true,
                    "quiet": false,
                    "from": "22:00",
                    "until": "08:00",
                    "zone": "Asia/Shanghai",
                })
            });
        Ok(json!({
            "profile": {
                "assistant": assistant,
                "nickname": nickname,
                "tone": tone,
                "instructions": instructions,
                "autoMemory": auto_memory,
            },
            "version": saved_version + revision,
            "notifications": notifications,
        }))
    }

    fn prepare_saved_settings(&self, owner: &str, value: &Value) -> Result<Value, DomainError> {
        let saved = self.get(owner, "settings", owner)?;
        let defaults = self.defaults(owner)?;
        let platform = AssistantDefaults::platform();
        let prior = saved.as_ref().map(legacy_customized).unwrap_or_default();
        let mut fields = Vec::new();
        for (key, def_val) in [
            ("assistant", defaults.assistant.as_str()),
            ("tone", defaults.tone.as_str()),
            ("instructions", defaults.instructions.as_str()),
        ] {
            let next = value["profile"][key].as_str().unwrap_or("");
            let keep_prior = prior.iter().any(|p| p == key)
                && saved.as_ref().and_then(|s| s["profile"][key].as_str()) == Some(next);
            if keep_prior || (!next.is_empty() && next != def_val) {
                fields.push(key.to_owned());
            }
        }
        let mut profile = value["profile"].clone();
        profile["assistant"] = json!(platform.assistant);
        profile["tone"] = json!(platform.tone);
        profile["instructions"] = json!(platform.instructions);
        for key in &fields {
            profile[key] = value["profile"][key].clone();
        }
        let next_version = saved
            .as_ref()
            .and_then(|s| s["version"].as_i64())
            .unwrap_or(0)
            + 1;
        Ok(json!({
            "profile": profile,
            "notifications": value["notifications"],
            "version": next_version,
            "customized": fields,
        }))
    }
}

async fn run_personal_read<T>(
    account: Account,
    op: impl FnOnce(&PersonalStore<'_>) -> Result<T, DomainError> + Send + 'static,
) -> Result<T, DomainError>
where
    T: Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        let mut db = account.state.read_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let user = verify_session(
            &tx,
            &account.user,
            &account.session,
            &account.state.instance_id,
        )?;
        let store = PersonalStore {
            db: &tx,
            user: &user,
            community: account.state.community,
        };
        let result = op(&store)?;
        tx.commit()?;
        Ok(result)
    })
    .await
    .map_err(|_| DomainError::from(INTERNAL_ERROR))?
}

async fn run_personal_write<T>(
    account: Account,
    op: impl FnOnce(&PersonalStore<'_>) -> Result<T, DomainError> + Send + 'static,
) -> Result<T, DomainError>
where
    T: Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        let mut db = account.state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let user = verify_session(
            &tx,
            &account.user,
            &account.session,
            &account.state.instance_id,
        )?;
        let store = PersonalStore {
            db: &tx,
            user: &user,
            community: account.state.community,
        };
        let result = op(&store)?;
        tx.commit()?;
        Ok(result)
    })
    .await
    .map_err(|_| DomainError::from(INTERNAL_ERROR))?
}

async fn get_profile_handler(account: Account) -> JsonResult {
    run_personal_read(account, |store| {
        let settings = store.settings(store.user)?;
        Ok(settings["profile"].clone())
    })
    .await
    .map(Json)
}

async fn save_profile_handler(account: Account, body: Bytes) -> JsonResult {
    let raw: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let profile = plans::validate_profile(&raw)?;
    run_personal_write(account, move |store| {
        let mut current = store.settings(store.user)?;
        let next_ver = current["version"].as_i64().unwrap_or(0) + 1;
        current["profile"] = profile.clone();
        current["version"] = json!(next_ver);
        store.put(&store.user.id, "settings", &store.user.id, &current)?;
        Ok(profile)
    })
    .await
    .map(Json)
}

async fn dashboard_handler(account: Account) -> JsonResult {
    run_personal_read(account, |store| {
        let owner = &store.user.id;
        let settings = store.settings(store.user)?;
        let memories = store.list(owner, "memory")?;
        let skills = store.list(owner, "skill")?;
        let plans_list = store.list(owner, "plan")?;
        let raw_cards = store.list(owner, "card")?;
        let mut cards = Vec::with_capacity(raw_cards.len());
        for card in raw_cards {
            cards.push(plans::preview_card(store, owner, card)?);
        }
        let runs = store.list(owner, "run")?;
        Ok(json!({
            "profile": settings["profile"],
            "notifications": settings["notifications"],
            "version": settings["version"],
            "memories": memories,
            "skills": skills,
            "plans": plans_list,
            "cards": cards,
            "runs": runs,
        }))
    })
    .await
    .map(Json)
}

async fn attention_handler(account: Account) -> JsonResult {
    run_personal_read(account, |store| {
        plans::compute_attention(store, store.user, now_ms())
    })
    .await
    .map(Json)
}

async fn pending_handler(account: Account, RawQuery(query): RawQuery) -> JsonResult {
    let room_id = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "roomId")
        .map(|(_, v)| v.into_owned());
    run_personal_read(account, move |store| {
        let owner = &store.user.id;
        let raw_cards = store.list(owner, "card")?;
        let mut cards = Vec::new();
        for card in raw_cards {
            let matches_room = match &room_id {
                Some(rid) => card["source"]["roomId"].as_str() == Some(rid.as_str()),
                None => false,
            };
            if !matches_room {
                continue;
            }
            let mut preview = plans::preview_card(store, owner, card)?;
            if !plans::is_open_card(&preview) {
                continue;
            }
            if preview["kind"].as_str() == Some("memory")
                && let Some(prev_id) = preview["previous"]["id"].as_str()
                && let Some(prev_mem) = store.get(owner, "memory", prev_id)?
            {
                preview["replaces"] = prev_mem["text"].clone();
            }
            cards.push(preview);
        }
        Ok(Value::Array(cards))
    })
    .await
    .map(Json)
}

async fn command_handler(account: Account, body: Bytes) -> JsonResult {
    let raw: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let parsed_cmd = plans::validate_command(&raw)?;
    run_personal_write(account, move |store| {
        let owner = store.user.id.clone();
        let req_id = parsed_cmd["requestId"]
            .as_str()
            .ok_or_else(|| DomainError::bad_request("请检查必填内容、格式和长度"))?
            .to_owned();
        let action = parsed_cmd["action"].as_str().unwrap_or("").to_owned();
        let device = parsed_cmd["device"].as_str().map(str::to_owned);
        let key = format!("command:{req_id}");
        let outcome = store.once(&owner, &key, &parsed_cmd, || {
            let room_id = ensure_main_room(store.db, store.user, store.community)?;
            plans::apply_command(store, store.user, &parsed_cmd, &room_id).map(Some)
        })?;
        if action == "claim"
            && let Some(ref r) = outcome
        {
            let card = store.require(&owner, "card", &r.id, Some(r.version))?;
            let source: Source = serde_json::from_value(card["source"].clone())
                .map_err(|_| DomainError::from(INTERNAL_ERROR))?;
            let expires = card["expires"].as_i64().unwrap_or(0);
            let updated = card["updated"].as_i64().unwrap_or(0);
            let valid = card["state"].as_str() == Some("writing")
                && card["device"].as_str() == device.as_deref()
                && now_ms() < expires.min(updated + RECEIPT_TIMEOUT_MS)
                && store.private_room(&owner, &source)?;
            if !valid {
                return Err(conflict("日历操作已失效"));
            }
        }
        Ok(json!(outcome))
    })
    .await
    .map(Json)
}

#[allow(dead_code)]
pub(crate) fn router() -> Router<Snapshot> {
    Router::new()
        .route(
            "/api/profile",
            get(get_profile_handler).post(save_profile_handler),
        )
        .route(
            "/api/personal",
            get(dashboard_handler).post(command_handler),
        )
        .route("/api/personal/attention", get(attention_handler))
        .route("/api/personal/pending", get(pending_handler))
}
