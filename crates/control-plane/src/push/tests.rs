use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};

use axum::{
    Json, Router,
    body::Body,
    http::{HeaderMap, Request, StatusCode, header},
    routing::post,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use p256::{
    SecretKey,
    ecdsa::{
        Signature as P256Sig, VerifyingKey as P256VerifyingKey, signature::Verifier as P256Verifier,
    },
    pkcs8::{EncodePrivateKey as P256EncodePrivateKey, LineEnding as P256LineEnding},
};
use rsa::{
    BigUint, RsaPrivateKey,
    pkcs1v15::{Signature as RsaSig, VerifyingKey as RsaVerifyingKey},
    pkcs8::LineEnding as RsaLineEnding,
    sha2::Sha256 as RsaSha256,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tower::ServiceExt;
use uuid::Uuid;

use super::{
    ApnsChannel, ApnsConfig, ApnsSigner, FcmChannel, FcmConfig, FcmSigner, PushChannels,
    PushDrainer, router,
};
use crate::{AuthSession, Snapshot, User, VerifiedIdentity, migrations};

fn test_p256_pem() -> (String, P256VerifyingKey) {
    let secret = SecretKey::from_slice(&[0x42u8; 32]).unwrap();
    let pem = secret.to_pkcs8_pem(P256LineEnding::LF).unwrap().to_string();
    let verify = P256VerifyingKey::from(&secret.public_key());
    (pem, verify)
}

fn test_rsa_pem() -> (String, RsaVerifyingKey<RsaSha256>) {
    let parse_hex = |s: &str| BigUint::from_bytes_be(&hex::decode(s).unwrap());
    let n = parse_hex(
        "ae3dd26c706f39b8119911a432129cf3c5e486b72c4cc9fa1582d9c4086148638fd18a4292a0a32fbe9fc44dfbd7f93965d23707f22e58f5caf91f736b0ed9b9e6bfd22b668a753d9c73635050f3b3e577f0f02526e150e74544ddee3d76cfe1adac7c637926a5d18e0eeddf12f03ca4eb5ec76c62ecab3805f3a8b6041263b9",
    );
    let e = parse_hex("010001");
    let d = parse_hex(
        "74ef0c5eb5fe0f1056cf1125ce6ceb6435f4adec1410dca3b6f7ffc92d8e8c14351a7cdd3ca60d9e2721f58e186bd2d8105b498f4d9a891d3b408138e62a2b3719ebb50919815e9a7e2bf2802db8b79be12961bc0e65f4277b561051d81b770a7a145b40d5fef4f696fadcf85e6abdc0b12f46fc98415de0f5af141fdf735c61",
    );
    let p = parse_hex(
        "d93125db38bd38e0311dd106dc7a5a56999d498adf7a69761c4abdcd729c86c66f09b5fd0631e9b474736a93df17fed4e5be8b0271151df0bc940e62dc80b1fd",
    );
    let q = parse_hex(
        "cd600583b30b159fc1ee16ecd939065dfb9ec10df7b7e954c82f0952dbbf7b23ec245838bd1c75dcb39f6cb0f01938a2b591f08f9eaa97d2cbe1c36c91d2776d",
    );
    let key = RsaPrivateKey::from_components(n, e, d, vec![p, q]).unwrap();
    let verify = RsaVerifyingKey::<RsaSha256>::new(key.to_public_key());
    let pem = key.to_pkcs8_pem(RsaLineEnding::LF).unwrap().to_string();
    (pem, verify)
}

#[test]
fn apns_es256_and_fcm_rs256_signers_produce_verifiable_jwts() {
    let (p256_pem, p256_pub) = test_p256_pem();
    let apns = ApnsSigner::new("TEAM123456".into(), "KEY9876543".into(), &p256_pem).unwrap();
    let jwt = apns.sign_at(1_700_000_000);
    let parts: Vec<&str> = jwt.split('.').collect();
    assert_eq!(parts.len(), 3);
    let header: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).unwrap()).unwrap();
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
    assert_eq!(header, json!({ "alg": "ES256", "kid": "KEY9876543" }));
    assert_eq!(claims, json!({ "iss": "TEAM123456", "iat": 1_700_000_000 }));
    let sig_bytes = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
    assert_eq!(sig_bytes.len(), 64);
    let sig = P256Sig::from_slice(&sig_bytes).unwrap();
    p256_pub
        .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig)
        .unwrap();

    let (rsa_pem, rsa_pub) = test_rsa_pem();
    let fcm = FcmSigner::new(
        "push@demo-project.iam.gserviceaccount.com".into(),
        "https://oauth2.googleapis.com/token".into(),
        &rsa_pem,
    )
    .unwrap();
    let assertion = fcm.sign_assertion_at(1_700_000_000);
    let fparts: Vec<&str> = assertion.split('.').collect();
    assert_eq!(fparts.len(), 3);
    let fheader: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(fparts[0]).unwrap()).unwrap();
    let fclaims: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(fparts[1]).unwrap()).unwrap();
    assert_eq!(fheader["alg"], "RS256");
    assert_eq!(
        fclaims["scope"],
        "https://www.googleapis.com/auth/firebase.messaging"
    );
    assert_eq!(fclaims["exp"], 1_700_003_600);
    let rsa_sig_bytes = URL_SAFE_NO_PAD.decode(fparts[2]).unwrap();
    let rsa_sig = RsaSig::try_from(rsa_sig_bytes.as_slice()).unwrap();
    rsa_pub
        .verify(format!("{}.{}", fparts[0], fparts[1]).as_bytes(), &rsa_sig)
        .unwrap();
}

#[tokio::test]
async fn push_register_delete_and_drainer_deliver_via_mock_apns_and_fcm() {
    let (p256_pem, _) = test_p256_pem();
    let (rsa_pem, _) = test_rsa_pem();

    let apns_hits = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let apns_hits_c = apns_hits.clone();
    let apns_app = Router::new().route(
        "/3/device/{token}",
        post(move |headers: HeaderMap, Json(body): Json<Value>| {
            let apns_hits_c = apns_hits_c.clone();
            async move {
                let auth = headers
                    .get(header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default()
                    .to_owned();
                assert!(auth.starts_with("bearer "));
                assert_eq!(headers["apns-topic"], "app.fioly.mobile");
                apns_hits_c.lock().unwrap().push((auth, body));
                StatusCode::OK
            }
        }),
    );
    let apns_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let apns_addr = apns_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(apns_listener, apns_app).await;
    });

    let fcm_sends = Arc::new(AtomicUsize::new(0));
    let fcm_sends_c = fcm_sends.clone();
    let fcm_app = Router::new()
        .route(
            "/token",
            post(|| async { Json(json!({ "access_token": "mock-oauth-token" })) }),
        )
        .route(
            "/v1/projects/fioly-proj/messages:send",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let fcm_sends_c = fcm_sends_c.clone();
                async move {
                    assert_eq!(headers[header::AUTHORIZATION], "Bearer mock-oauth-token");
                    let n = fcm_sends_c.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        assert_eq!(body["message"]["android"]["priority"], "HIGH");
                        (StatusCode::OK, Json(json!({ "name": "ok" })))
                    } else {
                        (
                            StatusCode::NOT_FOUND,
                            Json(json!({
                                "error": { "details": [{ "errorCode": "UNREGISTERED" }] }
                            })),
                        )
                    }
                }
            }),
        );
    let fcm_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let fcm_addr = fcm_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(fcm_listener, fcm_app).await;
    });

    let apns = ApnsChannel::new(ApnsConfig {
        team_id: "TEAM123456".into(),
        key_id: "KEY1234567".into(),
        topic: "app.fioly.mobile".into(),
        private_key: p256_pem,
        sandbox: true,
        endpoint_override: Some(format!("http://{apns_addr}")),
    })
    .unwrap();
    let fcm = FcmChannel::new(FcmConfig {
        project_id: "fioly-proj".into(),
        client_email: "svc@fioly-proj.iam.gserviceaccount.com".into(),
        private_key: rsa_pem,
        token_endpoint_override: Some(format!("http://{fcm_addr}/token")),
        api_base_override: Some(format!("http://{fcm_addr}")),
    })
    .unwrap();
    let channels = PushChannels {
        ios: Some(Arc::new(apns)),
        android: Some(Arc::new(fcm)),
    };

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("push.sqlite");
    let instance_id = migrations::initialize_with_options(
        &db_path,
        migrations::InitOptions {
            production: false,
            seed_demo: false,
            bootstrap_file: None,
        },
    )
    .unwrap();
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "INSERT INTO auth_user VALUES
              ('alice','Alice','a@t.local',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user'),
              ('bob','Bob','b@t.local',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user');
             INSERT INTO auth_session VALUES
              ('sess-ios','2099-01-01T00:00:00Z','t1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'bob'),
              ('sess-and','2099-01-01T00:00:00Z','t2','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'bob');
             INSERT INTO chat_rooms(id,kind,title,ownerId,updatedAt,lastSeq,closed)
              VALUES('room-1','direct','Direct','alice',1000,1,0);
             INSERT INTO chat_members(roomId,participantId,kind,startSeq,endSeq,readSeq) VALUES
              ('room-1','alice','human',1,NULL,0),
              ('room-1','bob','human',1,NULL,0);",
        )
        .unwrap();
    }
    let snapshot = Snapshot::writable(&db_path, false).unwrap();
    let app = router(channels.clone()).with_state(snapshot.clone());

    let make_req = |method: &str, session_id: &str, body: Body| {
        Request::builder()
            .method(method)
            .uri("/api/mobile/push")
            .header(header::CONTENT_TYPE, "application/json")
            .extension(VerifiedIdentity {
                instance_id: instance_id.clone(),
                user_id: "bob".into(),
            })
            .extension(AuthSession {
                instance_id: instance_id.clone(),
                user_id: "bob".into(),
                session_id: session_id.into(),
                expires_at: "2099-01-01T00:00:00Z".into(),
                role: "user".into(),
            })
            .extension(User {
                id: "bob".into(),
                name: "Bob".into(),
                email: "b@t.local".into(),
                role: "user".into(),
            })
            .body(body)
            .unwrap()
    };

    // Invalid iOS token (non-hex) -> 400
    let bad_ios = app
        .clone()
        .oneshot(make_req(
            "PUT",
            "sess-ios",
            Body::from(
                json!({
                    "platform": "ios",
                    "token": "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
                    "generation": Uuid::new_v4().to_string(),
                    "locale": "zh-CN"
                })
                .to_string(),
            ),
        ))
        .await
        .unwrap();
    assert_eq!(bad_ios.status(), StatusCode::BAD_REQUEST);

    // Valid iOS + Android registrations -> 204
    let ios_gen = Uuid::new_v4().to_string();
    let and_gen = Uuid::new_v4().to_string();
    let reg_ios = app
        .clone()
        .oneshot(make_req(
            "PUT",
            "sess-ios",
            Body::from(
                json!({
                    "platform": "ios",
                    "token": "0123456789abcdef0123456789abcdef",
                    "generation": ios_gen,
                    "locale": "en"
                })
                .to_string(),
            ),
        ))
        .await
        .unwrap();
    assert_eq!(reg_ios.status(), StatusCode::NO_CONTENT);

    let reg_and = app
        .clone()
        .oneshot(make_req(
            "PUT",
            "sess-and",
            Body::from(
                json!({
                    "platform": "android",
                    "token": "fcm_token_abcdefghijklmnopqrstuvwxyz_012345",
                    "generation": and_gen,
                    "locale": "zh-CN"
                })
                .to_string(),
            ),
        ))
        .await
        .unwrap();
    assert_eq!(reg_and.status(), StatusCode::NO_CONTENT);

    // Insert a sent chat message -> permanent trigger enqueues into mobile_push_pending!
    {
        let db = snapshot.write_connection().unwrap();
        db.execute_batch(
            "INSERT INTO chat_messages(id,conversationId,seq,senderId,sender,createdAt,text,status,mentions,attachments)
              VALUES('m1','room-1',1,'alice','{}',1000,'hello','sent','[]','[]');
             UPDATE mobile_push_pending SET due = 0;",
        )
        .unwrap();
    }

    // Drain batch -> delivers to BOTH mock APNs and mock FCM and clears mobile_push_pending!
    let drainer = PushDrainer::new(snapshot.clone(), channels);
    let processed = drainer.flush_once().await.unwrap();
    assert_eq!(processed, 2);
    assert_eq!(apns_hits.lock().unwrap().len(), 1);
    assert_eq!(
        apns_hits.lock().unwrap()[0].1["aps"]["alert"],
        "You have a new message."
    );
    assert_eq!(fcm_sends.load(Ordering::SeqCst), 1);

    // Second message -> mock FCM returns UNREGISTERED -> retires Android target automatically!
    {
        let db = snapshot.write_connection().unwrap();
        db.execute_batch(
            "INSERT INTO chat_messages(id,conversationId,seq,senderId,sender,createdAt,text,status,mentions,attachments)
              VALUES('m2','room-1',2,'alice','{}',2000,'again','sent','[]','[]');
             UPDATE mobile_push_pending SET due = 0;",
        )
        .unwrap();
    }
    let processed2 = drainer.flush_once().await.unwrap();
    assert_eq!(processed2, 2);
    {
        let db = snapshot.read_connection().unwrap();
        let remaining_targets: i64 = db
            .query_row("SELECT count(*) FROM mobile_push_targets", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining_targets, 1); // only iOS target remains
    }

    // DELETE /api/mobile/push removes the iOS target -> 204
    let del = app
        .oneshot(make_req("DELETE", "sess-ios", Body::empty()))
        .await
        .unwrap();
    assert_eq!(del.status(), StatusCode::NO_CONTENT);
    let db = snapshot.read_connection().unwrap();
    let count: i64 = db
        .query_row("SELECT count(*) FROM mobile_push_targets", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
async fn drainer_retries_with_backoff_on_transient_failure() {
    let (p256_pem, _) = test_p256_pem();
    let apns_app = Router::new().route(
        "/3/device/{token}",
        post(|| async { StatusCode::BAD_GATEWAY }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, apns_app).await;
    });

    let apns = ApnsChannel::new(ApnsConfig {
        team_id: "TEAM123456".into(),
        key_id: "KEY1234567".into(),
        topic: "app.fioly.mobile".into(),
        private_key: p256_pem,
        sandbox: true,
        endpoint_override: Some(format!("http://{addr}")),
    })
    .unwrap();
    let channels = PushChannels {
        ios: Some(Arc::new(apns)),
        android: None,
    };

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("retry.sqlite");
    migrations::initialize_with_options(
        &db_path,
        migrations::InitOptions {
            production: false,
            seed_demo: false,
            bootstrap_file: None,
        },
    )
    .unwrap();
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "INSERT INTO auth_user VALUES
          ('a','A','a@t.local',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user'),
          ('b','B','b@t.local',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user');
         INSERT INTO auth_session VALUES
          ('s1','2099-01-01T00:00:00Z','t1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'b');
         INSERT INTO mobile_push_targets VALUES
          ('s1','reg-1','ios','0123456789abcdef0123456789abcdef','gen-1','zh-CN');
         INSERT INTO chat_rooms(id,kind,title,ownerId,updatedAt,lastSeq,closed) VALUES('r1','direct','D','a',1,1,0);
         INSERT INTO chat_members(roomId,participantId,kind,startSeq,endSeq,readSeq) VALUES
          ('r1','a','human',1,NULL,0),('r1','b','human',1,NULL,0);
         INSERT INTO chat_messages(id,conversationId,seq,senderId,sender,createdAt,text,status,mentions,attachments)
          VALUES('m1','r1',1,'a','{}',1,'hi','sent','[]','[]');
         UPDATE mobile_push_pending SET due = 0;",
    )
    .unwrap();
    drop(conn);

    let snapshot = Snapshot::writable(&db_path, false).unwrap();
    let drainer = PushDrainer::new(snapshot.clone(), channels);
    assert_eq!(drainer.flush_once().await.unwrap(), 1);
    let db = snapshot.read_connection().unwrap();
    let (attempts, due): (i64, i64) = db
        .query_row(
            "SELECT attempts, due FROM mobile_push_pending WHERE registrationId='reg-1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(attempts, 1);
    assert!(due > 0);
}
