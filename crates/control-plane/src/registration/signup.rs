use axum::http::StatusCode;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::json;
use uuid::Uuid;

use super::{
    ApiError, CLAIMED, GONE, INTERNAL_ERROR, Invitation, ResultBody, Snapshot, input::Signup,
    now_ms,
};
use crate::auth::credentials::{hash_password, verify_password};

const CONFLICT: ApiError = ApiError(StatusCode::CONFLICT, "请求 ID 已用于另一项操作");
const UNAVAILABLE: ApiError = ApiError(StatusCode::SERVICE_UNAVAILABLE, INTERNAL_ERROR.1);
const CLOSED: ApiError = ApiError(StatusCode::FORBIDDEN, "当前仅限凭邀请码注册");

enum Admission {
    Open,
    Invited(String),
    Replay(String),
}

fn admission(
    db: &Connection,
    input: &Signup,
    code_hash: Option<&str>,
    now: i64,
) -> Result<Admission, ApiError> {
    if let Some(hash) = code_hash {
        let item = Invitation::find(db, &input.instance_id, hash, now)?;
        if item.status == "active" {
            return Ok(Admission::Invited(item.id));
        }
        let password = db.query_row(
            "SELECT a.password FROM auth_member_invites i
             JOIN auth_user u ON u.id=i.claimedBy JOIN auth_account a ON a.userId=u.id AND a.providerId='credential'
             WHERE i.id=? AND i.claimRequestId=? AND u.name=? AND u.email=? AND a.password IS NOT NULL",
            params![item.id, input.request_id, input.name, input.email], |row| row.get(0),
        ).optional()?.ok_or(CLAIMED)?;
        return Ok(Admission::Replay(password));
    }

    // A successful open registration can still be replayed after the instance returns to invite-only.
    let previous: Option<(String, String, Option<String>)> = db.query_row(
        "SELECT u.name, u.email, a.password FROM auth_registrations r
         JOIN auth_user u ON u.id=r.userId JOIN auth_account a ON a.userId=u.id AND a.providerId='credential'
         WHERE r.requestId=?",
        [&input.request_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional()?;
    if let Some((name, email, password)) = previous {
        if name != input.name || email != input.email {
            return Err(CONFLICT);
        }
        return Ok(Admission::Replay(password.ok_or(CONFLICT)?));
    }
    if !db
        .prepare_cached(
            "SELECT 1 FROM auth_registration_settings WHERE instanceId=? AND mode='open'",
        )?
        .exists([&input.instance_id])?
    {
        return Err(CLOSED);
    }
    Ok(Admission::Open)
}

fn insert_account(
    tx: &Transaction<'_>,
    input: &Signup,
    user: &str,
    password_hash: &str,
) -> Result<(), ApiError> {
    let date: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
        row.get(0)
    })?;
    if tx.execute(
        "INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt, role)
         VALUES (?, ?, ?, 0, ?, ?, 'user') ON CONFLICT(email) DO NOTHING",
        params![user, input.name, input.email, date, date],
    )? != 1
    {
        return Err(ApiError(
            StatusCode::UNPROCESSABLE_ENTITY,
            "此邮箱已注册，请登录",
        ));
    }
    if tx.execute(
        "INSERT INTO auth_account (id, userId, accountId, providerId, password, createdAt, updatedAt)
         VALUES (?, ?, ?, 'credential', ?, ?, ?)",
        params![Uuid::new_v4().simple().to_string(), user, user, password_hash, date, date],
    )? != 1 {
        return Err(UNAVAILABLE);
    }
    // Use the same free, enrolled defaults as packages/membership/store.ts.
    if tx.execute(
        "INSERT OR IGNORE INTO membership_users(userId) VALUES (?)",
        [user],
    )? != 1
    {
        return Err(UNAVAILABLE);
    }
    Ok(())
}

fn commit(
    state: &Snapshot,
    input: &Signup,
    code_hash: Option<&str>,
    password_hash: &str,
) -> Result<Option<String>, ApiError> {
    let mut db = state.write_connection()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = now_ms()?;
    let user = Uuid::new_v4().simple().to_string();
    // Re-evaluate the mode, expiry, revocation and competing claims after scrypt, under the write lock.
    match admission(&tx, input, code_hash, now)? {
        Admission::Replay(previous) => return Ok(Some(previous)),
        Admission::Open => {
            insert_account(&tx, input, &user, password_hash)?;
            if tx.execute(
                "INSERT INTO auth_registrations(requestId,userId) VALUES (?,?)",
                [&input.request_id, &user],
            )? != 1
            {
                return Err(UNAVAILABLE);
            }
        }
        Admission::Invited(id) => {
            if tx.execute(
                "UPDATE auth_member_invites SET claimedAt=?, claimedBy=?, claimRequestId=?
                 WHERE instanceId=? AND id=? AND revokedAt IS NULL AND claimedAt IS NULL AND expiresAt>?",
                params![now, user, input.request_id, input.instance_id, id, now],
            )? != 1 {
                return Err(GONE);
            }
            insert_account(&tx, input, &user, password_hash)?;
        }
    }
    tx.commit()?;
    Ok(None)
}

fn submit(state: &Snapshot, input: Signup, code_hash: Option<&str>) -> ResultBody {
    let check = {
        let db = state.read_connection()?;
        admission(&db, &input, code_hash, now_ms()?)?
    };
    // Both the initial and racing retry verify the stored credential outside the SQLite lock.
    let previous = match check {
        Admission::Replay(previous) => Some(previous),
        _ => commit(state, &input, code_hash, &hash_password(&input.password)?)?,
    };
    if let Some(previous) = previous
        && !verify_password(Some(&previous), &input.password)?
    {
        return Err(if code_hash.is_some() {
            CLAIMED
        } else {
            CONFLICT
        });
    }
    Ok(json!({ "success": true }))
}

pub(super) fn register(state: &Snapshot, body: &[u8]) -> ResultBody {
    submit(state, Signup::open(body, &state.instance_id)?, None)
}

pub(super) fn claim(state: &Snapshot, body: &[u8]) -> ResultBody {
    let (input, hash) = Signup::claim(body, &state.instance_id)?;
    submit(state, input, Some(&hash))
}

#[test]
fn admission_is_rechecked_if_registration_closes_or_the_invite_is_revoked_during_hashing() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE instance(id); INSERT INTO instance VALUES('here');
         CREATE TABLE auth_registration_settings(instanceId, mode);
         INSERT INTO auth_registration_settings VALUES('here','open');
         CREATE TABLE auth_registrations(requestId, userId);
         CREATE TABLE auth_user(id, name, email);
         CREATE TABLE auth_account(userId, providerId, password);
         CREATE TABLE auth_member_invites(id, instanceId, codeHash, createdAt, expiresAt, claimedAt, revokedAt);
         INSERT INTO auth_member_invites VALUES('invite','here','code',0,9999999999999,NULL,NULL);",
    ).unwrap();
    let input = Signup {
        instance_id: "here".into(),
        request_id: Uuid::new_v4().to_string(),
        name: "Member".into(),
        email: "member@example.test".into(),
        password: String::new(),
    };
    let now = now_ms().unwrap();
    assert!(matches!(
        admission(&db, &input, None, now),
        Ok(Admission::Open)
    ));
    assert!(matches!(
        admission(&db, &input, Some("code"), now),
        Ok(Admission::Invited(_))
    ));
    db.execute_batch(
        "UPDATE auth_registration_settings SET mode='invite';
         UPDATE auth_member_invites SET revokedAt=1;",
    )
    .unwrap();
    let state = Snapshot::from_connection(db, false).unwrap();
    assert_eq!(
        commit(&state, &input, None, "unused").unwrap_err().0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        commit(&state, &input, Some("code"), "unused")
            .unwrap_err()
            .0,
        StatusCode::GONE
    );
    assert!(state.connection().unwrap().is_autocommit());
}
