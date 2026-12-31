use std::sync::{Arc, Mutex};

use super::*;

fn extracted(state: &Snapshot) -> Account {
    Account {
        state: state.clone(),
        user: User {
            id: "alice".into(),
            name: "Alice".into(),
            email: "alice@example.test".into(),
            role: "admin".into(),
        },
        session: AuthSession {
            instance_id: "here".into(),
            user_id: "alice".into(),
            session_id: "phone".into(),
            expires_at: "2099-01-01T00:00:00.000Z".into(),
            role: "admin".into(),
        },
    }
}

#[tokio::test]
async fn rechecks_identity_and_role_after_extraction_before_committing_a_read() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE instance(id TEXT);
         INSERT INTO instance VALUES('here');
         CREATE TABLE auth_user(id TEXT,name TEXT,role TEXT);
         INSERT INTO auth_user VALUES('alice','Alice','admin');
         CREATE TABLE auth_session(id TEXT,userId TEXT,expiresAt TEXT);
         INSERT INTO auth_session VALUES('phone','alice','2099-01-01');
         CREATE TABLE chat_rooms(id TEXT,kind TEXT,ownerId TEXT,title TEXT,updatedAt INTEGER,lastSeq INTEGER,closed INTEGER);
         INSERT INTO chat_rooms VALUES('ops','ops','alice','private',1,10,0);
         CREATE TABLE chat_members(roomId TEXT,participantId TEXT,kind TEXT,startSeq INTEGER,endSeq INTEGER,readSeq INTEGER);
         INSERT INTO chat_members VALUES('ops','alice','human',1,NULL,0);",
    ).unwrap();
    let state = Snapshot {
        db: Arc::new(Mutex::new(db)),
        instance_id: "here".into(),
        community: true,
    };
    for (change, status) in [
        ("UPDATE auth_user SET role='user'", 403),
        ("UPDATE auth_session SET userId='bob'", 401),
        (
            "UPDATE auth_session SET userId='alice',expiresAt='2000-01-01'",
            401,
        ),
        ("DELETE FROM auth_session", 401),
    ] {
        let account = extracted(&state);
        state.connection().unwrap().execute_batch(change).unwrap();
        let result = mark_read(account, Path("ops".to_owned()), Bytes::new()).await;
        assert_eq!(result.unwrap_err().0.as_u16(), status);
        let db = state.connection().unwrap();
        assert_eq!(
            db.query_row("SELECT readSeq FROM chat_members", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}

#[test]
fn preserves_javascript_ids_and_normalizes_drafts_before_hashing() {
    let valid = "🧳".repeat(128);
    let submit = |id: &str| {
        input::draft(
            json!({
                "text":"询价", "clientMessageId":id, "senderId":"forged", "localApp":true,
                "mentions":["bob","alice","bob"], "attachments":[]
            })
            .to_string()
            .as_bytes(),
            false,
        )
    };
    for invalid in ["\u{feff} ", "bad\0id", &format!("{valid}x")] {
        assert!(submit(invalid).is_err());
    }
    let draft = submit(&valid).unwrap();
    assert_eq!(
        serde_json::to_value(draft).unwrap(),
        json!({
            "text":"询价", "clientMessageId":valid, "mentions":["bob","alice"], "attachments":[]
        })
    );
}
