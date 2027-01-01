use axum::http::HeaderMap;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use uuid::Uuid;

use super::{ApiError, Credentials, INVALID_LOGIN, UNAVAILABLE, credentials};
use crate::{AuthSession, Snapshot, UNAUTHORIZED, User, check_expected};

// The full record is only returned by the legacy Better Auth session endpoint.
// Business handlers receive AuthSession, which contains no login token.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Account {
    #[serde(flatten)]
    pub profile: User,
    email_verified: bool,
    image: Option<String>,
    created_at: String,
    updated_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Session {
    id: String,
    user_id: String,
    pub token: String,
    expires_at: String,
    created_at: String,
    updated_at: String,
    ip_address: Option<String>,
    user_agent: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Login {
    pub user: Account,
    pub session: Session,
    #[serde(skip)]
    pub renewed: bool,
}

impl Login {
    pub fn identity(&self, instance_id: &str) -> AuthSession {
        AuthSession {
            instance_id: instance_id.to_owned(),
            user_id: self.session.user_id.clone(),
            session_id: self.session.id.clone(),
            expires_at: self.session.expires_at.clone(),
            role: self.user.profile.role.clone(),
        }
    }
}

const SESSION: &str = "SELECT s.id, s.userId, s.expiresAt, s.createdAt, s.updatedAt, s.ipAddress,
    s.userAgent, u.name, u.email, CASE WHEN u.role='admin' THEN 'admin' ELSE 'user' END AS role,
    u.emailVerified, u.image, u.createdAt AS userCreated, u.updatedAt AS userUpdated,
    julianday(s.expiresAt)>julianday('now') AS valid,
    julianday(s.expiresAt)<=julianday('now','+6 days') AS due
    FROM auth_session s JOIN auth_user u ON u.id=s.userId
    WHERE s.token=? AND (SELECT id FROM instance)=?";

const CREDENTIAL: &str =
    "SELECT a.userId, a.password FROM auth_user u JOIN auth_account a ON a.userId=u.id
    WHERE u.email=? AND a.providerId='credential' AND a.accountId=u.id AND a.password IS NOT NULL";

pub(super) fn validate_schema(db: &Connection) -> rusqlite::Result<()> {
    db.prepare(SESSION)?;
    db.prepare(CREDENTIAL)?;
    db.prepare("SELECT user_id, seq, kind, key FROM auth_changes")?;
    Ok(())
}

enum ResolveOutcome {
    Missing,
    Expired(String),
    Valid(Login),
    NeedsRenewal(Login),
}

fn query_session(
    db: &Connection,
    instance: &str,
    token: &str,
    headers: &HeaderMap,
    refresh: bool,
) -> Result<ResolveOutcome, ApiError> {
    let row = db
        .prepare_cached(SESSION)?
        .query_row([token, instance], |row| {
            let session = Session {
                id: row.get("id")?,
                user_id: row.get("userId")?,
                token: token.to_owned(),
                expires_at: row.get("expiresAt")?,
                created_at: row.get("createdAt")?,
                updated_at: row.get("updatedAt")?,
                ip_address: row.get("ipAddress")?,
                user_agent: row.get("userAgent")?,
            };
            let user = Account {
                profile: User {
                    id: session.user_id.clone(),
                    name: row.get("name")?,
                    email: row.get("email")?,
                    role: row.get("role")?,
                },
                email_verified: row.get("emailVerified")?,
                image: row.get("image")?,
                created_at: row.get("userCreated")?,
                updated_at: row.get("userUpdated")?,
            };
            let valid = row.get::<_, Option<bool>>("valid")?.unwrap_or(false);
            let due = row.get::<_, Option<bool>>("due")?.unwrap_or(false);
            Ok((user, session, valid, due))
        })
        .optional()?;
    let Some((user, session, valid, due)) = row else {
        return Ok(ResolveOutcome::Missing);
    };
    if !valid {
        return Ok(ResolveOutcome::Expired(session.id));
    }
    check_expected(headers, &session.user_id)?;
    let login = Login {
        user,
        session,
        renewed: false,
    };
    // Better Auth 1.7.32 has a seven-day lifetime and one-day updateAge.
    if refresh && due {
        Ok(ResolveOutcome::NeedsRenewal(login))
    } else {
        Ok(ResolveOutcome::Valid(login))
    }
}

/// Fast read-pool session lookup: only acquires the writer lock on expiry cleanup or daily renewal.
pub(super) fn resolve_with_pool(
    state: &Snapshot,
    token: &str,
    headers: &HeaderMap,
    refresh: bool,
) -> Result<Option<Login>, ApiError> {
    let outcome = {
        let db = state.read_connection()?;
        query_session(&db, &state.instance_id, token, headers, refresh)?
    };
    match outcome {
        ResolveOutcome::Missing => Ok(None),
        ResolveOutcome::Valid(login) => Ok(Some(login)),
        ResolveOutcome::Expired(session_id) => {
            let db = state.write_connection()?;
            db.execute(
                "DELETE FROM auth_session WHERE id=? AND julianday(expiresAt)<=julianday('now')",
                [&session_id],
            )?;
            Ok(None)
        }
        ResolveOutcome::NeedsRenewal(mut login) => {
            let db = state.write_connection()?;
            let dates = db
                .query_row(
                    "UPDATE auth_session SET expiresAt=strftime('%Y-%m-%dT%H:%M:%fZ','now','+7 days'),
                         updatedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now')
                     WHERE id=? AND token=? AND julianday(expiresAt)>julianday('now') RETURNING expiresAt, updatedAt",
                    [&login.session.id, token],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?
                .ok_or(UNAUTHORIZED)?;
            (login.session.expires_at, login.session.updated_at) = dates;
            login.renewed = true;
            Ok(Some(login))
        }
    }
}

pub(super) fn resolve(
    db: &Connection,
    instance: &str,
    token: &str,
    headers: &HeaderMap,
    refresh: bool,
) -> Result<Option<Login>, ApiError> {
    match query_session(db, instance, token, headers, refresh)? {
        ResolveOutcome::Missing => Ok(None),
        ResolveOutcome::Valid(login) => Ok(Some(login)),
        ResolveOutcome::Expired(session_id) => {
            db.execute(
                "DELETE FROM auth_session WHERE id=? AND julianday(expiresAt)<=julianday('now')",
                [&session_id],
            )?;
            Ok(None)
        }
        ResolveOutcome::NeedsRenewal(mut login) => {
            let dates = db
                .query_row(
                    "UPDATE auth_session SET expiresAt=strftime('%Y-%m-%dT%H:%M:%fZ','now','+7 days'),
                         updatedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now')
                     WHERE id=? AND token=? AND julianday(expiresAt)>julianday('now') RETURNING expiresAt, updatedAt",
                    [&login.session.id, token],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?
                .ok_or(UNAUTHORIZED)?;
            (login.session.expires_at, login.session.updated_at) = dates;
            login.renewed = true;
            Ok(Some(login))
        }
    }
}

pub(super) fn sign_in(
    state: &Snapshot,
    input: Credentials,
    remember: bool,
    ip: String,
    user_agent: String,
) -> Result<Login, ApiError> {
    let email = input.email.trim().to_lowercase();
    let credential = state
        .read_connection()?
        .query_row(CREDENTIAL, [&email], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .optional()?;
    // Release SQLite while computing scrypt. Recheck the credential under the write lock.
    let hash = credential.as_ref().map(|(_, hash)| hash.as_str());
    if !credentials::verify_password(hash, &input.password)? {
        return Err(INVALID_LOGIN);
    }
    let (user, hash) = credential.ok_or(INVALID_LOGIN)?;
    let token = credentials::new_token()?;
    let id = Uuid::new_v4().simple().to_string();
    let lifetime = if remember { "+7 days" } else { "+1 day" };
    let mut db = state.write_connection()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let inserted = tx.execute(
        "INSERT INTO auth_session(id, token, userId, createdAt, updatedAt, expiresAt, ipAddress, userAgent)
         SELECT ?, ?, u.id, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'),
             strftime('%Y-%m-%dT%H:%M:%fZ','now',?), ?, ?
         FROM auth_user u JOIN auth_account a ON u.id=a.userId
         WHERE u.id=? AND u.email=? AND a.accountId=u.id AND a.providerId='credential' AND a.password=?",
        params![id, token, lifetime, ip, user_agent, user, email, hash],
    )?;
    if inserted != 1 {
        return Err(INVALID_LOGIN);
    }
    let login =
        resolve(&tx, &state.instance_id, &token, &HeaderMap::new(), false)?.ok_or(UNAVAILABLE)?;
    tx.commit()?;
    Ok(login)
}

pub(super) fn revoke(state: &Snapshot, token: &str, headers: &HeaderMap) -> Result<bool, ApiError> {
    let mut db = state.write_connection()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let login = resolve(&tx, &state.instance_id, token, headers, false)?;
    if let Some(login) = &login {
        // Foreign keys remove this device's bindings. auth_session_removed enqueues its disconnect.
        let id = &login.session.id;
        if tx.execute("DELETE FROM auth_session WHERE id=?", [id])? != 1
            || tx
                .prepare("SELECT 1 FROM auth_session WHERE id=?")?
                .exists([id])?
        {
            return Err(UNAVAILABLE);
        }
    }
    tx.commit()?;
    Ok(login.is_some())
}
