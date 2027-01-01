use std::collections::HashSet;

use axum::http::StatusCode;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{
    ASSISTANT_UNAVAILABLE, ApiError, Chat, FORBIDDEN, INTERNAL_ERROR, NOT_VISIBLE, Room,
    input::{self, Attachment, Draft},
};

const FILE_UNAVAILABLE: ApiError = ApiError(
    StatusCode::NOT_FOUND,
    "附件不存在、已过期或无权读取，请重新选择附件。",
);

impl Chat<'_> {
    pub(super) fn send(&self, room: &Room, mut draft: Draft) -> Result<Value, ApiError> {
        let personal = matches!(room.kind.as_str(), "main" | "topic");
        if draft.voice_call.is_some() && !personal {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "请在私人助手对话中发起通话",
            ));
        }
        if draft.local_app.is_some() {
            if !personal {
                return Err(ApiError(
                    StatusCode::FORBIDDEN,
                    "请在本人的主对话或话题中制作应用",
                ));
            }
            if draft.execution.is_some()
                || draft.voice_call.is_some()
                || draft.reply_to.is_some()
                || !draft.mentions.is_empty()
                || !draft.attachments.is_empty()
            {
                return Err(ApiError(StatusCode::BAD_REQUEST, "本机应用指令仅支持文字"));
            }
            // Even a replay must still target only the owner and their personal assistant.
            let private = self.db.prepare_cached(
                "SELECT count(*) FROM chat_members WHERE roomId=?1 AND endSeq IS NULL HAVING count(*)=2
                 AND sum(kind='agent' AND participantId='agent:'||?2)=1",
            )?.exists([&room.id, &self.user.id])?;
            if !private {
                return Err(FORBIDDEN);
            }
        }
        let hash = input::fingerprint(&draft)?;
        let client_id = format!("send:{}", draft.client_message_id);
        let existing = self.db.prepare_cached(
            "SELECT id,seq,fingerprint FROM chat_messages WHERE conversationId=? AND senderId=? AND clientId=?",
        )?.query_row(params![room.id, self.user.id, client_id], |row| {
            Ok((row.get::<_, String>(0)?,row.get::<_, i64>(1)?,row.get::<_, Option<String>>(2)?))
        }).optional()?;
        if let Some((id, seq, prior)) = existing {
            // Do not let a fingerprint comparison probe data from a previous membership.
            if seq < room.start {
                return Err(NOT_VISIBLE);
            }
            if prior.as_ref() != Some(&hash) {
                return Err(ApiError(StatusCode::CONFLICT, "消息 ID 已用于不同内容"));
            }
            return self.message(room, &id);
        }
        if draft.execution.is_some() && !personal {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "只能在本人的主对话或话题中选择设备",
            ));
        }
        self.validate_targets(room, &draft)?;
        self.verify_files(&mut draft.attachments)?;

        let (seq, now): (i64, i64) = self
            .db
            .prepare_cached(
                "UPDATE chat_rooms SET lastSeq=lastSeq+1,updatedAt=CAST(unixepoch('subsec')*1000 AS INTEGER)
                 WHERE id=? RETURNING lastSeq,updatedAt",
            )?
            .query_row([&room.id], |row| Ok((row.get(0)?, row.get(1)?)))?;
        let id = Uuid::new_v4().to_string();
        let sender = json!({"id":self.user.id,"name":self.user.name,"kind":"human"});
        let attachments = serde_json::to_string(&draft.attachments).map_err(|_| INTERNAL_ERROR)?;
        // Omit the new column entirely for human sends so pre-migration databases work.
        let (column, value) = if draft.local_app.is_some() {
            (",localApp", ",1")
        } else {
            ("", "")
        };
        self.db
            .prepare_cached(&format!(
            "INSERT INTO chat_messages(id,conversationId,seq,senderId,sender,createdAt,text,status,
              mentions,attachments,replyTo,clientId,fingerprint{column})
             VALUES(?,?,?,?,?,?,?,'sent',?,?,?,?,?{value})"
        ))?
            .execute(params![
                id,
                room.id,
                seq,
                self.user.id,
                sender,
                now,
                draft.text,
                json!(draft.mentions),
                attachments,
                draft.reply_to,
                client_id,
                hash
            ])?;
        for file in &draft.attachments {
            self.db
                .prepare_cached(
                    "INSERT OR IGNORE INTO attachment_access(attachment_id,user_id,room_id)
                 SELECT ?,participantId,roomId FROM chat_members
                 WHERE roomId=? AND kind='human' AND endSeq IS NULL AND startSeq<=?",
                )?
                .execute(params![file.id, room.id, seq])?;
        }
        self.notify_room(&room.id)?;
        self.queue_push(&room.id, seq)?;
        self.message(room, &id)
    }

    fn validate_targets(&self, room: &Room, draft: &Draft) -> Result<(), ApiError> {
        if draft.local_app.is_some() {
            if !self
                .db
                .prepare_cached(
                    "SELECT 1 FROM pragma_table_info('chat_messages') WHERE name='localApp'",
                )?
                .exists([])?
            {
                return Err(ApiError(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "请升级实例后再发送本机应用消息",
                ));
            }
            return Ok(());
        }
        if !matches!(room.kind.as_str(), "direct" | "group") {
            return Err(ASSISTANT_UNAVAILABLE);
        }
        let mut statement = self.db.prepare_cached(
            "SELECT participantId,kind,startSeq FROM chat_members WHERE roomId=? AND endSeq IS NULL",
        )?;
        let mut rows = statement.query([&room.id])?;
        let mut shared_from = room.start;
        let mut mentions: HashSet<_> = draft.mentions.iter().map(String::as_str).collect();
        let mut participants = 0;
        while let Some(row) = rows.next()? {
            participants += 1;
            shared_from = shared_from.max(row.get::<_, i64>(2)?);
            let mentioned = mentions.remove(row.get::<_, String>(0)?.as_str());
            if row.get::<_, String>(1)? != "human" && (room.kind == "direct" || mentioned) {
                return Err(ASSISTANT_UNAVAILABLE);
            }
        }
        if room.kind == "direct" && participants != 2 {
            return Err(FORBIDDEN);
        }
        if !mentions.is_empty() {
            return Err(ApiError(StatusCode::FORBIDDEN, "提及对象不在当前会话中"));
        }
        if let Some(reply) = &draft.reply_to {
            let kind: String = self
                .db
                .prepare_cached(
                    "SELECT json_extract(sender,'$.kind') FROM chat_messages
                 WHERE conversationId=? AND id=? AND seq>=?",
                )?
                .query_row(params![room.id, reply, shared_from], |row| row.get(0))
                .optional()?
                .ok_or(NOT_VISIBLE)?;
            if kind != "human" {
                return Err(ASSISTANT_UNAVAILABLE);
            }
        }
        Ok(())
    }

    fn verify_files(&self, files: &mut [Attachment]) -> Result<(), ApiError> {
        if files.len() > 6 {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "每条消息最多可附 6 个文件。",
            ));
        }
        let mut seen = HashSet::new();
        for file in files {
            if file.id.encode_utf16().count() != 36 || !seen.insert(file.id.as_str()) {
                return Err(FILE_UNAVAILABLE);
            }
            (file.name, file.mime, file.size) = self.db.prepare_cached(
                "SELECT name,mime,size FROM files_attachments WHERE id=? AND owner_id=? AND state='ready'",
            )?.query_row([&file.id, &self.user.id], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)))
                .optional()?.ok_or(FILE_UNAVAILABLE)?;
            if file.size > 8 * 1024 * 1024 {
                return Err(ApiError(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "每个附件最大 8 MiB。",
                ));
            }
            self.db.prepare_cached(
                "UPDATE files_attachments SET due_at=NULL WHERE id=? AND storage<>'sqlite' AND due_at IS NOT NULL",
            )?.execute([&file.id])?;
        }
        Ok(())
    }

    fn queue_push(&self, room: &str, seq: i64) -> rusqlite::Result<()> {
        // Hono's mobile_push_insert is TEMP and only exists on the Node connection.
        if self.db.table_exists(None, "mobile_push_pending")? {
            self.db
                .prepare_cached(
                    "INSERT INTO mobile_push_pending(registrationId,roomId,seq,due,expires)
                     SELECT t.registrationId,m.roomId,?1,unixepoch()*1000+3000,unixepoch()*1000+600000
                     FROM chat_members m JOIN auth_session s ON s.userId=m.participantId
                     JOIN mobile_push_targets t ON t.sessionId=s.id
                     WHERE m.roomId=?2 AND m.kind='human' AND m.endSeq IS NULL AND m.participantId<>?3
                       AND ?1>=m.startSeq AND ?1>m.readSeq AND julianday(s.expiresAt)>julianday('now')
                     ON CONFLICT(registrationId,roomId) DO UPDATE SET seq=excluded.seq,attempts=0,
                       due=min(mobile_push_pending.due,excluded.due),expires=excluded.expires
                       WHERE excluded.seq>mobile_push_pending.seq",
                )?
                .execute(params![seq, room, self.user.id])?;
        }
        Ok(())
    }
}
