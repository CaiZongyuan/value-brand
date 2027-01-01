use std::sync::{Arc, Mutex};

use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use tower::ServiceExt;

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
async fn local_app_uses_the_core_once_and_rechecks_access_on_replay_and_receipt() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE instance(id TEXT);
         INSERT INTO instance VALUES('here');
         CREATE TABLE auth_user(id TEXT,name TEXT,role TEXT);
         INSERT INTO auth_user VALUES('alice','Alice','user');
         CREATE TABLE auth_session(id TEXT,userId TEXT,expiresAt TEXT);
         INSERT INTO auth_session VALUES('phone','alice','2099-01-01');
         CREATE TABLE chat_rooms(id TEXT,kind TEXT,ownerId TEXT,title TEXT,updatedAt INTEGER,lastSeq INTEGER,closed INTEGER,audienceVersion INTEGER);
         INSERT INTO chat_rooms VALUES('travel','topic','alice','',1,0,0,1);
         CREATE TABLE chat_members(roomId TEXT,participantId TEXT,kind TEXT,startSeq INTEGER,endSeq INTEGER,readSeq INTEGER);
         INSERT INTO chat_members VALUES('travel','alice','human',1,NULL,0),('travel','agent:alice','agent',1,NULL,0);
         CREATE TABLE chat_messages(id TEXT,conversationId TEXT,seq INTEGER,senderId TEXT,sender TEXT,createdAt INTEGER,
           version INTEGER DEFAULT 1,text TEXT,status TEXT,mentions TEXT,attachments TEXT,replyTo TEXT,runId TEXT,
           clientId TEXT,fingerprint TEXT,voiceCall INTEGER DEFAULT 0,localApp INTEGER DEFAULT 0);
         CREATE TABLE chat_execution(sourceId TEXT,deviceId TEXT,allowHandoff INTEGER);
         CREATE TABLE chat_tool_steps(runId TEXT,name TEXT,status TEXT);
         CREATE TABLE auth_changes(user_id TEXT,seq INTEGER,kind TEXT,key TEXT);
         CREATE TABLE auth_outbox(user_id TEXT,session_id TEXT,seq INTEGER);
         CREATE TRIGGER changes AFTER INSERT ON auth_changes BEGIN
           INSERT INTO auth_outbox VALUES(new.user_id,'',new.seq);
         END;",
    ).unwrap();
    let state = Snapshot::from_connection(db, false).unwrap();
    let worker = Router::new().fallback(|| async { StatusCode::IM_A_TEAPOT });
    let (_, endpoint) = tokio::sync::watch::channel(Some(worker));
    let fallback = crate::worker::fallback(
        Some(endpoint),
        routes().with_state(state.clone()),
        state.clone(),
    );
    let app = crate::read_routes()
        .with_state(state.clone())
        .fallback_service(fallback);
    let post = |action: &str, data: Value| {
        let login = extracted(&state);
        let request = Request::post(format!("/api/conversations/travel/{action}"))
            .extension(crate::VerifiedIdentity {
                instance_id: "here".into(),
                user_id: "alice".into(),
            })
            .extension(login.user)
            .extension(login.session)
            .body(Body::from(data.to_string()))
            .unwrap();
        let app = app.clone();
        async move {
            let response = app.oneshot(request).await.unwrap();
            let status = response.status().as_u16();
            let bytes = to_bytes(response.into_body(), 8192).await.unwrap();
            (
                status,
                serde_json::from_slice::<Value>(&bytes).unwrap_or_default(),
            )
        }
    };
    let local = "messages?localApp=1";
    let key = json!({"clientMessageId":"trip"});
    let draft = json!({"clientMessageId":"trip","text":"做个旅行记账本"});
    assert_eq!(post("messages", draft.clone()).await.0, 418);
    assert_eq!(post("message-receipt", key.clone()).await.0, 204);
    let saved = post(local, draft.clone()).await;
    assert_eq!(saved.0, 200);
    assert_eq!(saved.1["localApp"], true);
    assert_eq!(post("messages?%6cocalApp=1", draft.clone()).await, saved);
    assert_eq!(post("message-receipt", key.clone()).await, saved);
    assert_eq!(
        post("messages?localApp=1&localApp=0", draft.clone())
            .await
            .0,
        400
    );
    let mut delegated = draft.clone();
    delegated["execution"] = json!({"deviceId":"other","allowHandoff":true});
    assert_eq!(post(local, delegated).await.0, 400);
    let change = |sql: &str| state.connection().unwrap().execute_batch(sql).unwrap();
    change("UPDATE chat_members SET participantId='agent:bob' WHERE kind='agent'");
    assert_eq!(post(local, draft.clone()).await.0, 403);
    change("UPDATE chat_rooms SET ownerId='bob'");
    assert_eq!(post("message-receipt", key.clone()).await.0, 403);
    change("UPDATE chat_rooms SET ownerId='alice'; DELETE FROM auth_session");
    assert_eq!(post("message-receipt", key).await.0, 401);
    assert_eq!(post(local, draft).await.0, 401);
    let db = state.connection().unwrap();
    for table in ["chat_messages", "auth_outbox"] {
        let count: i64 = db
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 1);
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
         CREATE TABLE chat_rooms(id TEXT,kind TEXT,ownerId TEXT,title TEXT,updatedAt INTEGER,lastSeq INTEGER,closed INTEGER,audienceVersion INTEGER);
         INSERT INTO chat_rooms VALUES('ops','ops','alice','private',1,10,0,1);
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

#[test]
fn participants_batch_resolution_matches_all_assistant_fallback_layers() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE auth_user(id TEXT PRIMARY KEY, name TEXT);
         INSERT INTO auth_user VALUES
             ('u1','PersonalNew'),
             ('u2','PersonalLegacy'),
             ('u3','LegacyVivian'),
             ('u4','CommunityUser'),
             ('u5','ExtraGroup'),
             ('u6','PrimaryGroup'),
             ('u7','DefaultGroup'),
             ('u8','CommunityDefault');
         CREATE TABLE personal_entries(owner TEXT, kind TEXT, id TEXT, data TEXT);
         INSERT INTO personal_entries VALUES
             ('u1','settings','u1','{\"profile\":{\"assistant\":\"小星\"},\"customized\":[\"assistant\"]}'),
             ('u2','settings','u2','{\"profile\":{\"assistant\":\"旧定制\"}}'),
             ('u3','settings','u3','{\"profile\":{\"assistant\":\"Vivian\"}}'),
             ('u4','settings','u4','{\"profile\":{\"assistant\":\"未勾选项\"},\"customized\":[]}');
         CREATE TABLE community_assistants(scope TEXT, target TEXT, assistant TEXT, groups TEXT);
         INSERT INTO community_assistants VALUES
             ('default','','社群助手','[]'),
             ('group','雅集会员','雅集助手','[]'),
             ('group','茶室','','[]'),
             ('group','书房','书房助手','[]'),
             ('group','贵宾','贵宾助手','[]'),
             ('user','u4','专属助手','[\"书房\"]'),
             ('user','u5','','[\"茶室\",\"书房\",\"贵宾\"]');
         CREATE TABLE community_members(userId TEXT PRIMARY KEY, groupName TEXT);
         INSERT INTO community_members VALUES
             ('u6','贵宾'),
             ('u8','茶室');",
    )
    .unwrap();
    let user = User {
        id: "u1".into(),
        name: "PersonalNew".into(),
        email: "u1@example.test".into(),
        role: "user".into(),
    };
    let chat = Chat {
        db: &db,
        user: &user,
        community: true,
    };
    let roster = chat.participants().unwrap();
    let assistants: Vec<(&str, &str)> = roster
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["kind"] == "agent")
        .map(|entry| {
            (
                entry["id"].as_str().unwrap(),
                entry["name"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        assistants,
        vec![
            ("agent:u1", "小星"),
            ("agent:u2", "旧定制"),
            ("agent:u3", "雅集助手"),
            ("agent:u4", "专属助手"),
            ("agent:u5", "书房助手"),
            ("agent:u6", "贵宾助手"),
            ("agent:u7", "雅集助手"),
            ("agent:u8", "社群助手"),
            ("agent:events", "活动助手"),
        ]
    );
    let non_community = Chat {
        db: &db,
        user: &user,
        community: false,
    };
    let default_name = crate::server::default_assistant().unwrap();
    let fallback_roster = non_community.participants().unwrap();
    let fallback: Vec<(&str, &str)> = fallback_roster
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["kind"] == "agent")
        .map(|entry| {
            (
                entry["id"].as_str().unwrap(),
                entry["name"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        fallback,
        vec![
            ("agent:u1", "小星"),
            ("agent:u2", "旧定制"),
            ("agent:u3", default_name),
            ("agent:u4", default_name),
            ("agent:u5", default_name),
            ("agent:u6", default_name),
            ("agent:u7", default_name),
            ("agent:u8", default_name),
        ]
    );
}
