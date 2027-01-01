//! Messaging, group chat (A5), invitations, proposals, collaborations, context policy, and insights.
mod context;
pub(crate) mod groups;
mod invitations;
#[cfg(test)]
mod tests;

use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{Arc, OnceLock, RwLock},
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    Extension, Json, Router,
    extract::FromRequestParts,
    http::{StatusCode, request::Parts},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};

pub(crate) const FORBIDDEN: &str = "无权访问该会话";
pub(crate) const NOT_VISIBLE: &str = "消息不存在或已超出可见范围";

/// Emitted after a transaction commits new queued `chat_runs` so Wave 3's Pi Supervisor can drain them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunWakeup {
    pub run_id: String,
    pub room_id: String,
    pub agent_id: String,
    pub requester_id: String,
    pub source_id: String,
    pub reply_id: String,
    pub audience_version: i64,
}

/// Callback invoked whenever new `chat_runs` rows are committed and ready to execute.
pub type RunWakeupHook = Arc<dyn Fn(RunWakeup) + Send + Sync + 'static>;

fn wakeup_hook_slot() -> &'static RwLock<Option<RunWakeupHook>> {
    static HOOK: OnceLock<RwLock<Option<RunWakeupHook>>> = OnceLock::new();
    HOOK.get_or_init(|| RwLock::new(None))
}

fn wakeup_broadcast() -> &'static broadcast::Sender<RunWakeup> {
    static TX: OnceLock<broadcast::Sender<RunWakeup>> = OnceLock::new();
    TX.get_or_init(|| broadcast::channel(256).0)
}

/// Register (or clear) the process-wide wakeup hook used by the Pi Supervisor to drain `chat_runs`.
pub fn set_run_wakeup_hook(hook: Option<RunWakeupHook>) {
    if let Ok(mut slot) = wakeup_hook_slot().write() {
        *slot = hook;
    }
}

/// Subscribe to committed `chat_runs` wakeups via an async broadcast channel.
pub fn subscribe_run_wakeups() -> broadcast::Receiver<RunWakeup> {
    wakeup_broadcast().subscribe()
}

pub(crate) fn emit_wakeups(wakeups: Vec<RunWakeup>) {
    if wakeups.is_empty() {
        return;
    }
    let hook = wakeup_hook_slot().read().ok().and_then(|g| g.clone());
    let tx = wakeup_broadcast();
    for wakeup in wakeups {
        let _ = tx.send(wakeup.clone());
        if let Some(ref callback) = hook {
            callback(wakeup);
        }
    }
}

#[derive(Debug)]
pub(crate) struct DomainError(pub StatusCode, pub String);

impl DomainError {
    pub(crate) fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self(status, message.into())
    }

    pub(crate) fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }

    pub(crate) fn forbidden(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, message)
    }

    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, message)
    }

    pub(crate) fn conflict(message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, message)
    }
}

impl From<ApiError> for DomainError {
    fn from(err: ApiError) -> Self {
        Self(err.0, err.1.to_owned())
    }
}

impl From<rusqlite::Error> for DomainError {
    fn from(_: rusqlite::Error) -> Self {
        Self::from(INTERNAL_ERROR)
    }
}

impl IntoResponse for DomainError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

pub(crate) type JsonResult = Result<Json<Value>, DomainError>;

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn product_default_assistant() -> &'static str {
    crate::server::default_assistant().unwrap_or("Fio")
}

/// Authenticated caller extracted from request extensions and re-checked inside SQLite transactions.
pub(crate) struct Account {
    pub state: Snapshot,
    pub user: User,
    pub session: AuthSession,
}

impl FromRequestParts<Snapshot> for Account {
    type Rejection = DomainError;

    async fn from_request_parts(parts: &mut Parts, state: &Snapshot) -> Result<Self, DomainError> {
        let user = User::from_request_parts(parts, state).await?;
        let Extension(session) = Extension::<AuthSession>::from_request_parts(parts, state)
            .await
            .map_err(|_| DomainError::from(UNAUTHORIZED))?;
        if user.id != session.user_id || state.instance_id != session.instance_id {
            return Err(DomainError::from(UNAUTHORIZED));
        }
        Ok(Self {
            state: state.clone(),
            user,
            session,
        })
    }
}

impl Account {
    pub(crate) async fn run_read<T>(
        self,
        operation: impl FnOnce(&SocialDb<'_>) -> Result<T, DomainError> + Send + 'static,
    ) -> Result<T, DomainError>
    where
        T: Send + 'static,
    {
        tokio::task::spawn_blocking(move || {
            let mut db = self.state.read_connection()?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Deferred)?;
            let user = verify_session(&tx, &self.user, &self.session, &self.state.instance_id)?;
            let ctx = SocialDb {
                db: &tx,
                user: &user,
                session_id: &self.session.session_id,
                instance_id: &self.state.instance_id,
                community: self.state.community,
                wakeups: RefCell::new(Vec::new()),
            };
            let result = operation(&ctx)?;
            tx.commit()?;
            Ok(result)
        })
        .await
        .map_err(|_| DomainError::from(INTERNAL_ERROR))?
    }

    pub(crate) async fn run_write<T>(
        self,
        operation: impl FnOnce(&SocialDb<'_>) -> Result<T, DomainError> + Send + 'static,
    ) -> Result<T, DomainError>
    where
        T: Send + 'static,
    {
        let (result, wakeups) = tokio::task::spawn_blocking(move || {
            let mut db = self.state.write_connection()?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let user = verify_session(&tx, &self.user, &self.session, &self.state.instance_id)?;
            let ctx = SocialDb {
                db: &tx,
                user: &user,
                session_id: &self.session.session_id,
                instance_id: &self.state.instance_id,
                community: self.state.community,
                wakeups: RefCell::new(Vec::new()),
            };
            let result = operation(&ctx)?;
            let wakeups = ctx.wakeups.into_inner();
            tx.commit()?;
            Ok::<_, DomainError>((result, wakeups))
        })
        .await
        .map_err(|_| DomainError::from(INTERNAL_ERROR))??;
        emit_wakeups(wakeups);
        Ok(result)
    }
}

pub(crate) fn verify_session(
    db: &Connection,
    original: &User,
    session: &AuthSession,
    instance_id: &str,
) -> Result<User, DomainError> {
    let mut user = original.clone();
    (user.name, user.role) = db
        .prepare_cached(
            "SELECT u.name, CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END
             FROM auth_session s JOIN auth_user u ON u.id=s.userId
             WHERE s.id=?1 AND s.userId=?2 AND julianday(s.expiresAt)>julianday('now')
               AND (SELECT id FROM instance)=?3",
        )?
        .query_row(
            params![session.session_id, user.id, instance_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
        .ok_or_else(|| DomainError::from(UNAUTHORIZED))?;
    Ok(user)
}

#[derive(Clone, Debug)]
pub(crate) struct Room {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub owner_id: String,
    pub updated_at: i64,
    pub audience_version: i64,
    pub last_seq: i64,
}

#[derive(Clone, Debug)]
pub(crate) struct Seat {
    pub participant_id: String,
    pub kind: String,
    pub start_seq: i64,
    pub read_seq: i64,
}

#[derive(Clone, Debug)]
pub(crate) struct Access {
    pub room: Room,
    pub members: Vec<Seat>,
    pub seat: Seat,
    pub shared_from: i64,
}

pub(crate) struct SocialDb<'a> {
    pub db: &'a Connection,
    pub user: &'a User,
    pub session_id: &'a str,
    pub instance_id: &'a str,
    pub community: bool,
    pub wakeups: RefCell<Vec<RunWakeup>>,
}

struct CommunityAssistants {
    default: Option<String>,
    groups: HashMap<String, String>,
    users: HashMap<String, (String, Vec<String>)>,
    members: HashMap<String, String>,
}

impl CommunityAssistants {
    fn resolve(&self, owner: &str) -> Option<&str> {
        if let Some((assistant, groups)) = self.users.get(owner) {
            if !assistant.is_empty() {
                return Some(assistant);
            }
            for group in groups {
                if let Some(name) = self.groups.get(group) {
                    return Some(name);
                }
            }
        }
        let primary = self.members.get(owner).map_or("雅集会员", String::as_str);
        if let Some(name) = self.groups.get(primary) {
            return Some(name);
        }
        self.default.as_deref()
    }
}

pub(crate) fn notify_user(db: &Connection, user_id: &str, kind: &str, key: &str) -> Result<(), DomainError> {
    let seq: i64 = db
        .prepare_cached(
            "INSERT INTO auth_changes(user_id,seq,kind,key)
             SELECT ?1,coalesce(max(seq),0)+1,?2,?3 FROM auth_changes WHERE user_id=?1 RETURNING seq",
        )?
        .query_row([user_id, kind, key], |row| row.get(0))?;
    if db.table_exists(None, "auth_outbox")?
        && !db
            .prepare_cached(
                "SELECT 1 FROM auth_outbox WHERE user_id=?1 AND session_id='' AND seq=?2",
            )?
            .exists(params![user_id, seq])?
    {
        return Err(DomainError::from(INTERNAL_ERROR));
    }
    Ok(())
}

impl<'a> SocialDb<'a> {
    pub(crate) fn notify(&self, user_id: &str, kind: &str, key: &str) -> Result<(), DomainError> {
        notify_user(self.db, user_id, kind, key)
    }

    pub(crate) fn notify_room(&self, room_id: &str) -> Result<(), DomainError> {
        let mut stmt = self.db.prepare_cached(
            "SELECT participantId FROM chat_members WHERE roomId=?1 AND kind='human' AND endSeq IS NULL",
        )?;
        let users: Vec<String> = stmt
            .query_map([room_id], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        for user_id in users {
            self.notify(&user_id, "conversation", room_id)?;
        }
        Ok(())
    }

    pub(crate) fn user_exists(&self, user_id: &str) -> Result<(String, String), DomainError> {
        self.db
            .prepare_cached(
                "SELECT name, CASE WHEN role='admin' THEN 'admin' ELSE 'user' END FROM auth_user WHERE id=?1",
            )?
            .query_row([user_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?
            .ok_or_else(|| DomainError::forbidden("账号已失效"))
    }

    pub(crate) fn assistant_name(&self, owner: &str) -> Result<String, DomainError> {
        const PERSONAL: &str = "SELECT json_extract(data,'$.profile.assistant') AS name
            FROM personal_entries WHERE owner=?1 AND kind='settings' AND id=?1 AND name<>'' AND
            ((json_type(data,'$.customized') IS NULL AND name<>'Vivian') OR
              EXISTS(SELECT 1 FROM json_each(data,'$.customized') WHERE value='assistant'))";
        const COMMUNITY: &str = "WITH layers(scope,target,rank) AS (
            SELECT 'user',?1,-1 UNION ALL
            SELECT 'group',j.value,j.key FROM community_assistants a,json_each(a.groups) j
              WHERE a.scope='user' AND a.target=?1 UNION ALL
            SELECT 'group',coalesce((SELECT groupName FROM community_members WHERE userId=?1),'雅集会员'),100 UNION ALL
            SELECT 'default','',101
        ) SELECT assistant FROM layers JOIN community_assistants USING(scope,target)
          WHERE assistant<>'' ORDER BY rank LIMIT 1";
        if self.db.table_exists(None, "personal_entries")?
            && let Some(name) = self
                .db
                .prepare_cached(PERSONAL)?
                .query_row([owner], |row| row.get::<_, String>(0))
                .optional()?
        {
            return Ok(name);
        }
        if self.community
            && self.db.table_exists(None, "community_assistants")?
            && let Some(name) = self
                .db
                .prepare_cached(COMMUNITY)?
                .query_row([owner], |row| row.get::<_, String>(0))
                .optional()?
        {
            return Ok(name);
        }
        Ok(product_default_assistant().to_owned())
    }

    pub(crate) fn participant(&self, id: &str) -> Result<Value, DomainError> {
        match id {
            "agent:ops" => Ok(json!({ "id": id, "kind": "agent", "name": "运营助手" })),
            "agent:events" => Ok(json!({ "id": id, "kind": "agent", "name": "活动助手" })),
            _ => {
                if let Some(owner) = id.strip_prefix("agent:") {
                    let _ = self.user_exists(owner)?;
                    let name = self.assistant_name(owner)?;
                    Ok(json!({ "id": id, "kind": "agent", "name": name, "ownerId": owner }))
                } else {
                    let (name, _) = self.user_exists(id)?;
                    Ok(json!({ "id": id, "kind": "human", "name": name }))
                }
            }
        }
    }

    pub(crate) fn available(&self, id: &str) -> Result<Value, DomainError> {
        if id == "agent:events" && !self.community {
            return Err(DomainError::forbidden("活动助手已停用"));
        }
        self.participant(id)
    }

    fn personal_assistants(&self) -> Result<HashMap<String, String>, DomainError> {
        let mut names = HashMap::new();
        if !self.db.table_exists(None, "personal_entries")? {
            return Ok(names);
        }
        let mut stmt = self.db.prepare_cached(
            "SELECT owner, json_extract(data,'$.profile.assistant') AS name
             FROM personal_entries WHERE kind='settings' AND id=owner AND name<>'' AND
             ((json_type(data,'$.customized') IS NULL AND name<>'Vivian') OR
               EXISTS(SELECT 1 FROM json_each(data,'$.customized') WHERE value='assistant'))",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            names.insert(row.get(0)?, row.get(1)?);
        }
        Ok(names)
    }

    fn community_assistants(&self) -> Result<Option<CommunityAssistants>, DomainError> {
        if !self.community || !self.db.table_exists(None, "community_assistants")? {
            return Ok(None);
        }
        let mut default = None;
        let mut groups = HashMap::new();
        let mut users = HashMap::new();
        let mut stmt = self
            .db
            .prepare_cached("SELECT scope,target,assistant,groups FROM community_assistants")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let scope: String = row.get(0)?;
            let target: String = row.get(1)?;
            let assistant: String = row.get(2)?;
            match scope.as_str() {
                "default" if target.is_empty() && !assistant.is_empty() => {
                    default = Some(assistant);
                }
                "group" if !assistant.is_empty() => {
                    groups.insert(target, assistant);
                }
                "user" => {
                    let raw: String = row.get(3)?;
                    let extra = serde_json::from_str::<Value>(&raw)
                        .ok()
                        .and_then(|v| v.as_array().cloned())
                        .map(|items| {
                            items
                                .into_iter()
                                .filter_map(|item| item.as_str().map(str::to_owned))
                                .collect()
                        })
                        .unwrap_or_default();
                    users.insert(target, (assistant, extra));
                }
                _ => {}
            }
        }
        let mut members = HashMap::new();
        if self.db.table_exists(None, "community_members")? {
            let mut stmt = self
                .db
                .prepare_cached("SELECT userId,groupName FROM community_members")?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                if let Some(group) = row.get::<_, Option<String>>(1)? {
                    members.insert(row.get(0)?, group);
                }
            }
        }
        Ok(Some(CommunityAssistants {
            default,
            groups,
            users,
            members,
        }))
    }

    pub(crate) fn participants(&self) -> Result<Value, DomainError> {
        let default_name = product_default_assistant();
        let personal = self.personal_assistants()?;
        let community = self.community_assistants()?;
        let mut stmt = self
            .db
            .prepare_cached("SELECT id,name FROM auth_user ORDER BY rowid")?;
        let mut rows = stmt.query([])?;
        let mut people = Vec::new();
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let name: String = row.get(1)?;
            let assistant = personal
                .get(&id)
                .map(String::as_str)
                .or_else(|| community.as_ref().and_then(|m| m.resolve(&id)))
                .unwrap_or(default_name);
            people.push(json!({ "id": id, "kind": "human", "name": name }));
            people.push(json!({
                "id": format!("agent:{id}"),
                "kind": "agent",
                "name": assistant,
                "ownerId": id,
            }));
        }
        if self.community {
            people.push(self.participant("agent:events")?);
        }
        Ok(Value::Array(people))
    }

    pub(crate) fn room(&self, room_id: &str) -> Result<Room, DomainError> {
        self.db
            .prepare_cached(
                "SELECT id,kind,title,ownerId,updatedAt,audienceVersion,lastSeq
                 FROM chat_rooms WHERE id=?1 AND closed=0",
            )?
            .query_row([room_id], |row| {
                Ok(Room {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    title: row.get(2)?,
                    owner_id: row.get(3)?,
                    updated_at: row.get(4)?,
                    audience_version: row.get(5)?,
                    last_seq: row.get(6)?,
                })
            })
            .optional()?
            .ok_or_else(|| DomainError::not_found("会话不存在或已关闭"))
    }

    pub(crate) fn members(&self, room_id: &str) -> Result<Vec<Seat>, DomainError> {
        let mut stmt = self.db.prepare_cached(
            "SELECT participantId,kind,startSeq,readSeq FROM chat_members
             WHERE roomId=?1 AND endSeq IS NULL ORDER BY rowid",
        )?;
        let rows = stmt
            .query_map([room_id], |row| {
                Ok(Seat {
                    participant_id: row.get(0)?,
                    kind: row.get(1)?,
                    start_seq: row.get(2)?,
                    read_seq: row.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    pub(crate) fn access(&self, room_id: &str) -> Result<Access, DomainError> {
        self.access_for(room_id, &self.user.id, &self.user.role)
    }

    pub(crate) fn access_for(
        &self,
        room_id: &str,
        user_id: &str,
        user_role: &str,
    ) -> Result<Access, DomainError> {
        let room = self.room(room_id)?;
        let members = self.members(room_id)?;
        let seat = members
            .iter()
            .find(|m| m.participant_id == user_id && m.kind == "human")
            .cloned();
        let Some(seat) = seat else {
            return Err(DomainError::forbidden(FORBIDDEN));
        };
        let permitted = match room.kind.as_str() {
            "direct" | "group" => true,
            "main" | "topic" => room.owner_id == user_id,
            "ops" => room.owner_id == user_id && user_role == "admin" && self.community,
            _ => false,
        };
        if !permitted {
            return Err(DomainError::forbidden(FORBIDDEN));
        }
        let shared_from = members.iter().map(|m| m.start_seq).max().unwrap_or(1);
        Ok(Access {
            room,
            members,
            seat,
            shared_from,
        })
    }

    pub(crate) fn join(&self, room_id: &str, participant: &Value) -> Result<(), DomainError> {
        let last = self.room(room_id)?.last_seq;
        let id = participant["id"]
            .as_str()
            .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
        let kind = participant["kind"]
            .as_str()
            .ok_or_else(|| DomainError::from(INTERNAL_ERROR))?;
        self.db
            .prepare_cached(
                "INSERT INTO chat_members(roomId,participantId,kind,startSeq,readSeq) VALUES (?1,?2,?3,?4,?5)",
            )?
            .execute(params![room_id, id, kind, last + 1, last])?;
        Ok(())
    }

    pub(crate) fn push_wakeup(&self, wakeup: RunWakeup) {
        self.wakeups.borrow_mut().push(wakeup);
    }
}

/// Trusted cross-module helper (e.g., community polls/requests) to post a message directly into a room
/// without entering the human agent-wakeup path.
pub(crate) fn post_trusted(
    db: &Connection,
    community: bool,
    room_id: &str,
    sender_id: &str,
    sender_kind: &str,
    text: &str,
    key: &str,
) -> Result<Value, DomainError> {
    let dummy_user = User {
        id: sender_id.to_owned(),
        name: String::new(),
        email: String::new(),
        role: "user".to_owned(),
    };
    let ctx = SocialDb {
        db,
        user: &dummy_user,
        session_id: "",
        instance_id: "",
        community,
        wakeups: RefCell::new(Vec::new()),
    };
    let room = ctx.room(room_id)?;
    let members = ctx.members(room_id)?;
    let member = members
        .iter()
        .find(|m| m.participant_id == sender_id && m.kind == sender_kind)
        .ok_or_else(|| DomainError::forbidden("发言者不在当前会话中"))?;
    if room.kind == "ops" {
        let (_, owner_role) = ctx.user_exists(&room.owner_id)?;
        ctx.access_for(room_id, &room.owner_id, &owner_role)?;
    }
    let client_id = format!("post:{key}");
    let hash = groups::fingerprint(&text)?;
    if let Some((msg_id, seq, prior)) = db
        .prepare_cached(
            "SELECT id,seq,fingerprint FROM chat_messages WHERE conversationId=?1 AND senderId=?2 AND clientId=?3",
        )?
        .query_row(params![room_id, sender_id, client_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })
        .optional()?
    {
        if seq < member.start_seq {
            return Err(DomainError::forbidden(NOT_VISIBLE));
        }
        if prior.as_deref() != Some(hash.as_str()) {
            return Err(DomainError::conflict("消息 ID 已用于不同内容"));
        }
        return ctx.message_view(room_id, &msg_id, member.start_seq);
    }
    let sender = ctx.available(sender_id)?;
    ctx.append_message(
        room_id,
        &sender,
        text,
        &[],
        &[],
        None,
        false,
        false,
        None,
        None,
        Some(&client_id),
        Some(&hash),
    )
}

/// Trusted cross-module helper to ensure a direct room and send a message (e.g., community handoff/replies).
#[allow(clippy::too_many_arguments)]
pub(crate) fn send_direct_message(
    db: &Connection,
    user: &User,
    session_id: &str,
    community: bool,
    peer_id: &str,
    client_message_id: &str,
    text: &str,
    attachments: Vec<groups::Attachment>,
) -> Result<(String, Value), DomainError> {
    let ctx = SocialDb {
        db,
        user,
        session_id,
        instance_id: "",
        community,
        wakeups: RefCell::new(Vec::new()),
    };
    let room_id = ctx.ensure_direct_room(peer_id)?;
    let msg = ctx.send_internal(&room_id, client_message_id, text, attachments)?;
    Ok((room_id, msg))
}

/// Trusted cross-module helper to ensure a user's `main` room exists and return its ID.
pub(crate) fn ensure_main_room(
    db: &Connection,
    user: &User,
    community: bool,
) -> Result<String, DomainError> {
    let ctx = SocialDb {
        db,
        user,
        session_id: "",
        instance_id: "",
        community,
        wakeups: RefCell::new(Vec::new()),
    };
    ctx.ensure_main_room_id()
}

/// Trusted cross-module helper returning active human group readers `userId -> startSeq`.
pub(crate) fn group_readers(db: &Connection, room_id: &str) -> Result<HashMap<String, i64>, DomainError> {
    let exists = db
        .prepare_cached("SELECT 1 FROM chat_rooms WHERE id=?1 AND kind='group' AND closed=0")?
        .exists([room_id])?;
    if !exists {
        return Ok(HashMap::new());
    }
    let mut stmt = db.prepare_cached(
        "SELECT participantId,startSeq FROM chat_members WHERE roomId=?1 AND kind='human' AND endSeq IS NULL",
    )?;
    let mut map = HashMap::new();
    let mut rows = stmt.query([room_id])?;
    while let Some(row) = rows.next()? {
        map.insert(row.get(0)?, row.get(1)?);
    }
    Ok(map)
}

#[allow(dead_code)]
pub(crate) fn router() -> Router<Snapshot> {
    Router::new()
        .route("/api/participants", get(groups::participants_handler))
        .route(
            "/api/conversations",
            get(groups::list_handler).post(groups::create_handler),
        )
        .route(
            "/api/conversations/{id}/messages",
            get(groups::history_handler).post(groups::send_handler),
        )
        .route(
            "/api/conversations/{id}/message-receipt",
            post(groups::receipt_handler),
        )
        .route("/api/conversations/{id}/read", post(groups::read_handler))
        .route(
            "/api/conversations/{id}/context",
            get(context::get_context_handler).post(context::update_context_handler),
        )
        .route(
            "/api/conversations/{id}/group-proposal",
            get(groups::get_proposal_handler).post(groups::decide_proposal_handler),
        )
        .route(
            "/api/conversations/{id}/collaborations",
            get(groups::list_collaborations_handler).post(groups::collaborate_handler),
        )
        .route("/api/runs/{id}/stop", post(groups::stop_run_handler))
        .route("/api/runs/{id}/retry", post(groups::retry_run_handler))
        .route("/api/invitations", get(invitations::list_handler))
        .route("/api/invitations/{id}", post(invitations::decide_handler))
        .route(
            "/api/invitations/{id}/cancel",
            post(invitations::cancel_handler),
        )
        .route(
            "/api/invitations/{id}/withdraw",
            post(invitations::withdraw_handler),
        )
        .route(
            "/api/conversations/{id}/invite",
            post(invitations::invite_handler),
        )
        .route(
            "/api/conversations/{id}/leave",
            post(groups::leave_handler),
        )
        .route(
            "/api/conversations/{id}/remove",
            post(groups::remove_handler),
        )
        .route(
            "/api/conversations/{id}/close",
            post(groups::close_handler),
        )
        .route(
            "/api/conversations/{id}/insights",
            get(context::insights_handler),
        )
        .route(
            "/api/agent/runs/{runId}",
            get(context::agent_run_handler),
        )
}
