use std::collections::HashMap;

use axum::http::StatusCode;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{ASSISTANT_UNAVAILABLE, ApiError, Chat, FORBIDDEN, INTERNAL_ERROR, input};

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

pub(super) struct Room {
    pub id: String,
    pub kind: String,
    pub start: i64,
    pub last: i64,
    owner: String,
    title: String,
    updated: i64,
    read: i64,
    audience_version: i64,
}

const ROOM: &str = "SELECT r.id,r.kind,r.ownerId,r.title,r.updatedAt,r.lastSeq,m.startSeq,m.readSeq,r.audienceVersion
    FROM chat_rooms r LEFT JOIN chat_members m ON m.roomId=r.id AND m.kind='human'
       AND m.participantId=?1 AND m.endSeq IS NULL WHERE r.closed=0";

impl Room {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<Self>> {
        let Some(start) = row.get(6)? else {
            return Ok(None);
        };
        Ok(Some(Self {
            id: row.get(0)?,
            kind: row.get(1)?,
            owner: row.get(2)?,
            title: row.get(3)?,
            updated: row.get(4)?,
            last: row.get(5)?,
            start,
            read: row.get(7)?,
            audience_version: row.get(8)?,
        }))
    }
}

impl Chat<'_> {
    fn permitted(&self, room: &Room) -> bool {
        match room.kind.as_str() {
            "direct" | "group" => true,
            "main" | "topic" => room.owner == self.user.id,
            "ops" => room.owner == self.user.id && self.user.role == "admin" && self.community,
            _ => false,
        }
    }

    pub(super) fn access(&self, id: &str) -> Result<Room, ApiError> {
        self.db
            .prepare_cached(&format!("{ROOM} AND r.id=?2"))?
            .query_row([&self.user.id, id], Room::read)
            .optional()?
            .ok_or(ApiError(StatusCode::NOT_FOUND, "会话不存在或已关闭"))?
            .filter(|room| self.permitted(room))
            .ok_or(FORBIDDEN)
    }

    fn assistant_name(&self, owner: &str) -> rusqlite::Result<String> {
        // Project the public name only, never the private profile or instructions.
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
        let lookup = |sql: &str| {
            self.db
                .prepare_cached(sql)?
                .query_row([owner], |row| row.get(0))
                .optional()
        };
        if self.db.table_exists(None, "personal_entries")?
            && let Some(name) = lookup(PERSONAL)?
        {
            return Ok(name);
        }
        if self.community
            && self.db.table_exists(None, "community_assistants")?
            && let Some(name) = lookup(COMMUNITY)?
        {
            return Ok(name);
        }
        Ok(crate::server::default_assistant()?.to_owned())
    }

    fn assistant(&self, id: &str) -> Result<Value, ApiError> {
        let name = match id {
            "agent:ops" => "运营助手",
            "agent:events" => "活动助手",
            _ => {
                let owner = id.strip_prefix("agent:").ok_or(INTERNAL_ERROR)?;
                return Ok(
                    json!({"id":id, "kind":"agent", "name":self.assistant_name(owner)?, "ownerId":owner}),
                );
            }
        };
        Ok(json!({"id": id, "kind":"agent", "name":name}))
    }

    fn personal_assistants(&self) -> rusqlite::Result<HashMap<String, String>> {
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

    fn community_assistants(&self) -> rusqlite::Result<Option<CommunityAssistants>> {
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
                        .and_then(|value| match value {
                            Value::Array(items) => Some(
                                items
                                    .into_iter()
                                    .filter_map(|item| match item {
                                        Value::String(name) => Some(name),
                                        _ => None,
                                    })
                                    .collect(),
                            ),
                            _ => None,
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

    pub(super) fn participants(&self) -> Result<Value, ApiError> {
        let default_name = crate::server::default_assistant()?;
        let personal = self.personal_assistants()?;
        let community = self.community_assistants()?;
        let mut users = self
            .db
            .prepare_cached("SELECT id,name FROM auth_user ORDER BY rowid")?;
        let mut rows = users.query([])?;
        let mut people = vec![];
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let assistant = personal
                .get(&id)
                .map(String::as_str)
                .or_else(|| community.as_ref().and_then(|map| map.resolve(&id)))
                .unwrap_or(default_name);
            people.push(json!({ "id":id, "kind":"human", "name":row.get::<_, String>(1)? }));
            people.push(json!({
                "id": format!("agent:{id}"),
                "kind": "agent",
                "name": assistant,
                "ownerId": id,
            }));
        }
        if self.community {
            people.push(self.assistant("agent:events")?);
        }
        Ok(Value::Array(people))
    }

    fn view(&self, room: Room) -> Result<Value, ApiError> {
        let mut roster = self.db.prepare_cached(
            "SELECT m.participantId,m.kind,u.name FROM chat_members m LEFT JOIN auth_user u ON u.id=m.participantId
             WHERE m.roomId=? AND m.endSeq IS NULL ORDER BY m.rowid",
        )?;
        let mut rows = roster.query([&room.id])?;
        let mut members = vec![];
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let member = match row.get::<_, String>(1)?.as_str() {
                "human" => json!({"id":id, "kind":"human", "name":row.get::<_, String>(2)?}),
                "agent" => self.assistant(&id)?,
                _ => return Err(INTERNAL_ERROR),
            };
            members.push(member);
        }
        let unread: i64 = self.db.prepare_cached(
            "SELECT count(*) FROM chat_messages WHERE conversationId=? AND seq>=? AND seq>? AND senderId<>?",
        )?.query_row(params![room.id, room.start, room.read, self.user.id], |row| row.get(0))?;
        let preview = self.preview(&room, false)?;
        let title = match room.kind.as_str() {
            "main" | "direct" => members
                .iter()
                .find(|member| member["id"] != self.user.id)
                .and_then(|member| member["name"].as_str())
                .unwrap_or_default()
                .to_owned(),
            "topic" if room.title.is_empty() => self.preview(&room, true)?,
            _ => room.title,
        };
        let mut view = json!({ "id":room.id, "kind":room.kind, "title":title, "ownerId":room.owner,
            "updatedAt":room.updated, "members":members, "unread":unread, "preview":preview });
        if room.kind == "group" {
            view["audienceVersion"] = room.audience_version.into();
        }
        Ok(view)
    }

    pub(super) fn list(&self) -> Result<Value, ApiError> {
        self.ensure_room("main", None, None)?;
        let mut inbox = self.db.prepare_cached(&format!(
            "{ROOM} AND m.participantId=?1 ORDER BY r.updatedAt DESC,r.rowid DESC"
        ))?;
        let mut rooms = vec![];
        for row in inbox.query_map([&self.user.id], Room::read)? {
            if let Some(room) = row?.filter(|room| self.permitted(room)) {
                rooms.push(self.view(room)?);
            }
        }
        Ok(Value::Array(rooms))
    }

    pub(super) fn create(&self, command: input::Create) -> Result<Value, ApiError> {
        let create = || {
            self.ensure_room(
                &command.kind,
                command.peer_id.as_deref(),
                command.title.as_deref(),
            )
        };
        let Some(request) = &command.client_request_id else {
            return self.view(self.access(&create()?)?);
        };
        let hash = input::fingerprint(&command)?;
        let previous = self
            .db
            .prepare_cached(
                "SELECT fingerprint,resultId FROM chat_commands WHERE actorId=? AND action='create' AND requestId=?",
            )?
            .query_row([&self.user.id, request], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .optional()?;
        let id = if let Some((prior, id)) = previous {
            if prior != hash {
                return Err(ApiError(StatusCode::CONFLICT, "请求 ID 已用于另一项操作"));
            }
            id
        } else {
            let id = create()?;
            self.db
                .prepare_cached(
                    "INSERT INTO chat_commands(actorId,action,requestId,fingerprint,resultId) VALUES (?,'create',?,?,?)",
                )?
                .execute([&self.user.id, request, &hash, &id])?;
            id
        };
        self.view(self.access(&id)?)
    }

    fn ensure_room(
        &self,
        kind: &str,
        peer: Option<&str>,
        title: Option<&str>,
    ) -> Result<String, ApiError> {
        let owner = self.user.id.as_str();
        let assistant = format!("agent:{owner}");
        let (key, other, other_kind) = match kind {
            "main" => (Some(format!("main:{owner}")), assistant.as_str(), "agent"),
            "topic" => (None, assistant.as_str(), "agent"),
            "direct" => {
                let peer = peer
                    .filter(|peer| *peer != owner)
                    .ok_or(ApiError(StatusCode::BAD_REQUEST, "请选择联系人"))?;
                if peer == assistant {
                    return self.ensure_room("main", None, None);
                }
                if peer == "agent:events" {
                    return Err(ASSISTANT_UNAVAILABLE);
                }
                if peer.starts_with("agent:") {
                    return Err(ApiError(StatusCode::FORBIDDEN, "无权私聊该助手"));
                }
                if !self
                    .db
                    .prepare_cached("SELECT 1 FROM auth_user WHERE id=?")?
                    .exists([peer])?
                {
                    return Err(ApiError(StatusCode::FORBIDDEN, "账号已失效"));
                }
                let mut pair = [owner, peer];
                pair.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
                (Some(format!("direct:{}", json!(pair))), peer, "human")
            }
            "ops" if self.user.role != "admin" || !self.community => {
                return Err(ApiError(StatusCode::FORBIDDEN, "无权使用运营助手"));
            }
            _ => return Err(ASSISTANT_UNAVAILABLE),
        };
        if let Some(ref key) = key
            && let Some(id) = self
                .db
                .prepare_cached("SELECT id FROM chat_rooms WHERE uniqueKey=?")?
                .query_row([key], |row| row.get(0))
                .optional()?
        {
            return Ok(id);
        }
        let id = Uuid::new_v4().to_string();
        let title = title
            .filter(|s| !s.is_empty())
            .unwrap_or(if kind == "topic" { "" } else { "新话题" });
        self.db
            .prepare_cached(
                "INSERT INTO chat_rooms(id,kind,title,ownerId,uniqueKey,updatedAt)
                 VALUES(?,?,?,?,?,CAST(unixepoch('subsec')*1000 AS INTEGER))",
            )?
            .execute(params![id, kind, title, owner, key])?;
        self.db
            .prepare_cached(
                "INSERT INTO chat_members(roomId,participantId,kind,startSeq,readSeq) VALUES
                    (?1,?2,'human',1,0), (?1,?3,?4,1,0)",
            )?
            .execute([&id, owner, other, other_kind])?;
        self.notify_room(&id)?;
        Ok(id)
    }
}
