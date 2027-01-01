use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, FromRequest, FromRequestParts, Path, Request, State},
    http::{StatusCode, request::Parts},
    routing::{delete, get, post},
};
use rusqlite::{Transaction, TransactionBehavior};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::{INVALID, SpaceMutation, apply, input, read, transaction};
use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, VerifiedIdentity};

type Reply = Result<Json<Value>, ApiError>;

pub(crate) fn routes() -> Router<Snapshot> {
    let spaces = Router::new()
        .route("/", get(list).post(create))
        .route("/contacts", get(contacts))
        .route("/invites", get(invitations))
        .route("/invites/{invite_id}/accept", post(accept))
        .route("/invites/{invite_id}/decline", post(decline))
        .route("/{id}", get(detail).put(replace).delete(delete_space))
        .route("/{id}/items", post(item))
        .route("/{id}/invites", get(pending).post(invite))
        .route("/{id}/invites/{invite_id}", delete(revoke))
        .route("/{id}/members/{user_id}", delete(remove))
        .layer(DefaultBodyLimit::max(896 * 1024));
    Router::new().nest("/api/light-apps/spaces", spaces)
}

struct Input<T>(T);

impl<T: DeserializeOwned> FromRequest<Snapshot> for Input<T> {
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &Snapshot) -> Result<Self, ApiError> {
        let bytes = Bytes::from_request(request, state).await.map_err(|error| {
            if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
                ApiError(StatusCode::PAYLOAD_TOO_LARGE, "空间请求过大")
            } else {
                INVALID
            }
        })?;
        let value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        input::object(value).map(Input)
    }
}

struct Caller {
    snapshot: Snapshot,
    session: AuthSession,
}

impl FromRequestParts<Snapshot> for Caller {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &Snapshot) -> Result<Self, ApiError> {
        type Context = (
            State<Snapshot>,
            Extension<VerifiedIdentity>,
            Extension<AuthSession>,
        );
        let (State(snapshot), Extension(identity), Extension(session)) =
            Context::from_request_parts(parts, state)
                .await
                .map_err(|_| UNAUTHORIZED)?;
        if session.instance_id != snapshot.instance_id
            || session.instance_id != identity.instance_id
            || session.user_id != identity.user_id
        {
            return Err(UNAUTHORIZED);
        }
        crate::check_expected(&parts.headers, &session.user_id)?;
        Ok(Self { snapshot, session })
    }
}

impl Caller {
    async fn run<T: Send + 'static>(
        &self,
        behavior: TransactionBehavior,
        operation: impl FnOnce(&Transaction<'_>, &str) -> Result<T, ApiError> + Send + 'static,
    ) -> Result<T, ApiError> {
        let snapshot = self.snapshot.clone();
        let session = self.session.clone();
        tokio::task::spawn_blocking(move || {
            let execute = |tx: Transaction<'_>| -> Result<T, ApiError> {
                let result = operation(&tx, &session.user_id)?;
                tx.commit()?;
                Ok(result)
            };
            if matches!(behavior, TransactionBehavior::Deferred) {
                let mut db = snapshot.read_connection()?;
                let tx = transaction(
                    &mut db,
                    behavior,
                    &session.instance_id,
                    &session.user_id,
                    &session.session_id,
                )?;
                execute(tx)
            } else {
                let mut db = snapshot.write_connection()?;
                let tx = transaction(
                    &mut db,
                    behavior,
                    &session.instance_id,
                    &session.user_id,
                    &session.session_id,
                )?;
                execute(tx)
            }
        })
        .await
        .map_err(|_| INTERNAL_ERROR)?
    }

    async fn read(
        &self,
        query: impl FnOnce(&Transaction<'_>, &str) -> Result<Value, ApiError> + Send + 'static,
    ) -> Reply {
        self.run(TransactionBehavior::Deferred, query)
            .await
            .map(Json)
    }

    async fn commit(&self, command: SpaceMutation) -> Result<String, ApiError> {
        self.run(TransactionBehavior::Immediate, move |tx, actor| {
            apply(tx, actor, command)
        })
        .await
    }

    async fn detail(&self, id: String) -> Reply {
        self.read(move |tx, actor| read::detail(tx, actor, &id))
            .await
    }

    async fn write_detail(
        &self,
        prepare: impl FnOnce(&Transaction<'_>, &str) -> Result<SpaceMutation, ApiError> + Send + 'static,
    ) -> Reply {
        self.run(TransactionBehavior::Immediate, move |tx, actor| {
            let id = apply(tx, actor, prepare(tx, actor)?)?;
            // Return the current projection from the same write transaction, including on retries.
            read::detail(tx, actor, &id)
        })
        .await
        .map(Json)
    }
}

async fn list(caller: Caller) -> Reply {
    caller.read(read::list).await
}

async fn contacts(caller: Caller) -> Reply {
    caller.read(read::contacts).await
}

async fn invitations(caller: Caller) -> Reply {
    caller.read(read::invitations).await
}

async fn detail(caller: Caller, Path(id): Path<String>) -> Reply {
    caller.detail(id).await
}

async fn pending(caller: Caller, Path(id): Path<String>) -> Reply {
    caller
        .read(move |tx, actor| read::pending(tx, actor, &id))
        .await
}

async fn create(caller: Caller, Input(body): Input<input::Create>) -> Reply {
    let command = input::create(&caller.session.user_id, body)?;
    caller.write_detail(move |_, _| Ok(command)).await
}

async fn replace(
    caller: Caller,
    Path(id): Path<String>,
    Input(body): Input<input::Replace>,
) -> Reply {
    caller
        .write_detail(move |tx, actor| input::replace(tx, actor, id, body))
        .await
}

async fn item(
    caller: Caller,
    Path(id): Path<String>,
    Input(body): Input<input::ItemEdit>,
) -> Reply {
    caller
        .write_detail(move |tx, actor| input::item(tx, actor, id, body))
        .await
}

async fn invite(
    caller: Caller,
    Path(id): Path<String>,
    Input(body): Input<input::Invite>,
) -> Reply {
    let command = input::invite(id, body)?;
    caller.write_detail(move |_, _| Ok(command)).await
}

async fn accept(caller: Caller, Path(invite_id): Path<String>, _: Input<input::Decision>) -> Reply {
    caller.commit(SpaceMutation::Accept { invite_id }).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn decline(
    caller: Caller,
    Path(invite_id): Path<String>,
    _: Input<input::Decision>,
) -> Reply {
    caller.commit(SpaceMutation::Decline { invite_id }).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn revoke(
    caller: Caller,
    Path((space_id, invite_id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    caller
        .commit(SpaceMutation::Revoke {
            space_id,
            invite_id,
        })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn remove(
    caller: Caller,
    Path((space_id, user_id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    caller
        .commit(SpaceMutation::Remove { space_id, user_id })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_space(
    caller: Caller,
    Path(space_id): Path<String>,
) -> Result<StatusCode, ApiError> {
    caller.commit(SpaceMutation::Delete { space_id }).await?;
    Ok(StatusCode::NO_CONTENT)
}
