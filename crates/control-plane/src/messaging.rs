mod history;
mod input;
mod rooms;
mod send;
#[cfg(test)]
mod tests;

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{FromRequestParts, Path, RawQuery},
    http::{StatusCode, request::Parts},
    routing::get,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};
use rooms::Room;

const FORBIDDEN: ApiError = ApiError(StatusCode::FORBIDDEN, "无权访问该会话");
const NOT_VISIBLE: ApiError = ApiError(StatusCode::FORBIDDEN, "消息不存在或已超出可见范围");
const ASSISTANT_UNAVAILABLE: ApiError = ApiError(
    StatusCode::SERVICE_UNAVAILABLE,
    "助手服务暂不可用，请稍后重试",
);

pub(crate) fn routes() -> Router<Snapshot> {
    Router::new()
        .route("/api/participants", get(participants))
        .route("/api/conversations", get(list).post(create))
        .route("/api/conversations/{id}/messages", get(history).post(send))
}

pub(super) struct Account {
    state: Snapshot,
    user: User,
    session: AuthSession,
}

impl FromRequestParts<Snapshot> for Account {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &Snapshot) -> Result<Self, ApiError> {
        let user = User::from_request_parts(parts, state).await?;
        let Extension(session) = Extension::<AuthSession>::from_request_parts(parts, state)
            .await
            .map_err(|_| UNAUTHORIZED)?;
        if user.id != session.user_id || state.instance_id != session.instance_id {
            return Err(UNAUTHORIZED);
        }
        Ok(Self {
            state: state.clone(),
            user,
            session,
        })
    }
}

struct Chat<'a> {
    db: &'a Connection,
    user: &'a User,
    community: bool,
}

type Response = Result<Json<Value>, ApiError>;

impl Account {
    async fn run(
        self,
        behavior: TransactionBehavior,
        operation: impl FnOnce(&Chat<'_>) -> Result<Value, ApiError> + Send + 'static,
    ) -> Response {
        // Contention on SQLite's writer lock must not block the HTTP/SSE runtime.
        tokio::task::spawn_blocking(move || self.transaction(behavior, operation))
            .await
            .map_err(|_| INTERNAL_ERROR)?
    }

    fn transaction(
        self,
        behavior: TransactionBehavior,
        operation: impl FnOnce(&Chat<'_>) -> Result<Value, ApiError>,
    ) -> Response {
        let execute = |tx: rusqlite::Transaction<'_>| -> Response {
            // Reading a slow body can outlive the session. Check it and the role in the same
            // snapshot that authorizes the membership interval and commits the receipt.
            let mut user = self.user;
            (user.name, user.role) = tx
                .prepare_cached(
                    "SELECT u.name, CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END
                     FROM auth_session s JOIN auth_user u ON u.id=s.userId
                     WHERE s.id=? AND s.userId=? AND julianday(s.expiresAt)>julianday('now')
                       AND (SELECT id FROM instance)=?",
                )?
                .query_row(
                    params![self.session.session_id, user.id, self.state.instance_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )
                .optional()?
                .ok_or(UNAUTHORIZED)?;
            let result = operation(&Chat {
                db: &tx,
                user: &user,
                community: self.state.community,
            })?;
            tx.commit()?;
            Ok(Json(result))
        };
        if matches!(behavior, TransactionBehavior::Deferred) {
            let mut db = self.state.read_connection()?;
            let tx = db.transaction_with_behavior(behavior)?;
            execute(tx)
        } else {
            let mut db = self.state.write_connection()?;
            let tx = db.transaction_with_behavior(behavior)?;
            execute(tx)
        }
    }
}

impl Chat<'_> {
    fn notify(&self, user: &str, kind: &str, room: &str) -> Result<(), ApiError> {
        // The persistent auth_change_pending trigger advances the shared outbox. A
        // partially migrated database must not acknowledge an unqueued message.
        let seq: i64 = self.db.prepare_cached(
            "INSERT INTO auth_changes(user_id,seq,kind,key)
             SELECT ?1,coalesce(max(seq),0)+1,?2,?3 FROM auth_changes WHERE user_id=?1 RETURNING seq",
        )?.query_row([user, kind, room], |row| row.get(0))?;
        if !self
            .db
            .prepare_cached(
                "SELECT 1 FROM auth_outbox WHERE user_id=? AND session_id='' AND seq=?",
            )?
            .exists(params![user, seq])?
        {
            return Err(INTERNAL_ERROR);
        }
        Ok(())
    }

    fn notify_room(&self, room: &str) -> Result<(), ApiError> {
        let mut recipients = self.db.prepare_cached(
            "SELECT participantId FROM chat_members WHERE roomId=? AND kind='human' AND endSeq IS NULL",
        )?;
        for user in recipients.query_map([room], |row| row.get::<_, String>(0))? {
            self.notify(&user?, "conversation", room)?;
        }
        Ok(())
    }
}

async fn participants(account: Account) -> Response {
    account
        .run(TransactionBehavior::Deferred, |chat| chat.participants())
        .await
}

async fn list(account: Account) -> Response {
    // Like Hono, the first inbox load also creates the account's main room.
    account
        .run(TransactionBehavior::Immediate, |chat| chat.list())
        .await
}

async fn create(account: Account, body: Bytes) -> Response {
    let command = input::create(&body)?;
    account
        .run(TransactionBehavior::Immediate, move |chat| {
            chat.create(command)
        })
        .await
}

async fn history(account: Account, Path(id): Path<String>, RawQuery(query): RawQuery) -> Response {
    account
        .run(TransactionBehavior::Deferred, move |chat| {
            let room = chat.access(&id)?;
            let page = input::page(query.as_deref().unwrap_or_default())?;
            chat.history(&room, page)
        })
        .await
}

async fn send(
    account: Account,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    let mut modes = form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .filter(|(key, _)| key == "localApp");
    let mode = modes.next();
    if mode.as_ref().is_some_and(|(_, value)| value != "1") || modes.next().is_some() {
        return Err(ApiError(StatusCode::BAD_REQUEST, "本机应用指令无效"));
    }
    let draft = input::draft(&body, mode.is_some())?;
    account
        .run(TransactionBehavior::Immediate, move |chat| {
            let room = chat.access(&id)?;
            chat.send(&room, draft)
        })
        .await
}

pub(super) async fn receipt(
    account: Account,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<axum::response::Response, ApiError> {
    let client_id = crate::receipt::client_message_id(&body)?;
    let Json(found) = account
        .run(TransactionBehavior::Deferred, move |chat| {
            let room = chat.access(&id)?;
            crate::receipt::find(chat.db, &room.id, &chat.user.id, &client_id, room.start)
        })
        .await?;
    Ok(crate::receipt::response(found))
}

pub(super) async fn mark_read(account: Account, Path(id): Path<String>, body: Bytes) -> Response {
    let seq = input::read_seq(&body)?;
    account
        .run(TransactionBehavior::Immediate, move |chat| {
            let room = chat.access(&id)?;
            let until = seq.unwrap_or(room.last).min(room.last);
            let changed = chat
                .db
                .prepare_cached(
                    "UPDATE chat_members SET readSeq=?1 WHERE roomId=?2 AND participantId=?3
                 AND kind='human' AND endSeq IS NULL AND readSeq<?1 AND startSeq<=?1",
                )?
                .execute(params![until, id, chat.user.id])?;
            if changed > 0 {
                chat.notify(&chat.user.id, "read", &id)?;
            }
            Ok(json!({ "ok": true }))
        })
        .await
}
