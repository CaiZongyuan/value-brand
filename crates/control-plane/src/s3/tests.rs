use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    extract::{Path, State},
    http::{HeaderMap, Request, StatusCode, header},
    response::Response,
    routing::put,
};
use chrono::{TimeZone, Utc};
use rusqlite::Connection;
use serde_json::Value;
use tokio::net::TcpListener;
use tower::ServiceExt;

use super::{
    ByteRange, S3Client, S3Config, router,
    sigv4::{
        EMPTY_PAYLOAD_SHA256, canonical_request, derive_signing_key, sha256_hex, sign_request,
    },
};
use crate::{AuthSession, Snapshot, User, VerifiedIdentity, migrations};

#[test]
fn sigv4_matches_aws_s3_get_object_test_vector() {
    // Official AWS S3 SigV4 docs: Example GET Object
    let ts = Utc.with_ymd_and_hms(2013, 5, 24, 0, 0, 0).unwrap();
    let signed = sign_request(
        "GET",
        "/test.txt",
        &[],
        &[
            ("host", "examplebucket.s3.amazonaws.com"),
            ("range", "bytes=0-9"),
        ],
        b"",
        "AKIAIOSFODNN7EXAMPLE",
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        "us-east-1",
        "s3",
        ts,
    );

    let expected_canonical = format!(
        "GET\n\
         /test.txt\n\
         \n\
         host:examplebucket.s3.amazonaws.com\n\
         range:bytes=0-9\n\
         x-amz-content-sha256:{EMPTY_PAYLOAD_SHA256}\n\
         x-amz-date:20130524T000000Z\n\
         \n\
         host;range;x-amz-content-sha256;x-amz-date\n\
         {EMPTY_PAYLOAD_SHA256}"
    );
    assert_eq!(signed.canonical_request, expected_canonical);
    assert_eq!(
        signed.string_to_sign,
        "AWS4-HMAC-SHA256\n\
         20130524T000000Z\n\
         20130524/us-east-1/s3/aws4_request\n\
         7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972"
    );
    assert_eq!(
        signed.signature,
        "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
    );
    assert_eq!(
        signed.authorization,
        "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
    );
}

#[test]
fn sigv4_matches_aws_s3_put_object_and_list_query_vectors() {
    let ts = Utc.with_ymd_and_hms(2013, 5, 24, 0, 0, 0).unwrap();

    // Official AWS S3 SigV4 docs: Example PUT Object (special char `$` in URI)
    let put = sign_request(
        "PUT",
        "/test$file.text",
        &[],
        &[
            ("date", "Fri, 24 May 2013 00:00:00 GMT"),
            ("host", "examplebucket.s3.amazonaws.com"),
            ("x-amz-storage-class", "REDUCED_REDUNDANCY"),
        ],
        b"Welcome to Amazon S3.",
        "AKIAIOSFODNN7EXAMPLE",
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        "us-east-1",
        "s3",
        ts,
    );
    assert_eq!(
        put.payload_sha256,
        "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072"
    );
    assert_eq!(
        put.signature,
        "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd"
    );

    // Official AWS S3 SigV4 docs: Example GET Bucket (List Objects with query params)
    let list = sign_request(
        "GET",
        "/",
        &[("prefix", "J"), ("max-keys", "2")],
        &[("host", "examplebucket.s3.amazonaws.com")],
        b"",
        "AKIAIOSFODNN7EXAMPLE",
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        "us-east-1",
        "s3",
        ts,
    );
    assert_eq!(
        list.signature,
        "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"
    );

    // Verify signing key derivation directly is deterministic.
    let key = derive_signing_key(
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        "20130524",
        "us-east-1",
        "s3",
    );
    assert_eq!(key.len(), 32);
    let (cr, sh) = canonical_request(
        "GET",
        "/a b/c",
        &[("b", "2"), ("a", "1")],
        &[("Host", "example.com")],
        EMPTY_PAYLOAD_SHA256,
    );
    assert!(cr.contains("/a%20b/c\na=1&b=2\n"));
    assert_eq!(sh, "host");
}

#[derive(Clone)]
struct StoredObject {
    data: Vec<u8>,
    sha256_meta: Option<String>,
    content_type: String,
    last_auth: String,
}

#[derive(Clone)]
struct MockS3 {
    objects: Arc<Mutex<HashMap<String, StoredObject>>>,
    get_count: Arc<AtomicUsize>,
    put_count: Arc<AtomicUsize>,
}

async fn spawn_mock_s3() -> (String, MockS3) {
    let mock = MockS3 {
        objects: Arc::new(Mutex::new(HashMap::new())),
        get_count: Arc::new(AtomicUsize::new(0)),
        put_count: Arc::new(AtomicUsize::new(0)),
    };
    let app =
        Router::new()
            .route(
                "/{bucket}/{*key}",
                put(
                    |State(mock): State<MockS3>,
                     Path((bucket, key)): Path<(String, String)>,
                     headers: HeaderMap,
                     body: Bytes| async move {
                        let auth = headers
                            .get(header::AUTHORIZATION)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or_default()
                            .to_owned();
                        if !auth.starts_with("AWS4-HMAC-SHA256 Credential=") {
                            return Response::builder()
                                .status(StatusCode::FORBIDDEN)
                                .body(Body::from("missing sigv4"))
                                .unwrap();
                        }
                        let sha256_meta = headers
                            .get("x-amz-meta-sha256")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        let content_type = headers
                            .get(header::CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("application/octet-stream")
                            .to_owned();
                        mock.put_count.fetch_add(1, Ordering::SeqCst);
                        mock.objects.lock().unwrap().insert(
                            format!("{bucket}/{key}"),
                            StoredObject {
                                data: body.to_vec(),
                                sha256_meta,
                                content_type,
                                last_auth: auth,
                            },
                        );
                        Response::builder()
                            .status(StatusCode::OK)
                            .body(Body::empty())
                            .unwrap()
                    },
                )
                .get(
                    |State(mock): State<MockS3>,
                     Path((bucket, key)): Path<(String, String)>,
                     headers: HeaderMap| async move {
                        mock.get_count.fetch_add(1, Ordering::SeqCst);
                        let auth = headers
                            .get(header::AUTHORIZATION)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or_default();
                        if !auth.starts_with("AWS4-HMAC-SHA256 Credential=") {
                            return Response::builder()
                                .status(StatusCode::FORBIDDEN)
                                .body(Body::empty())
                                .unwrap();
                        }
                        let Some(obj) = mock
                            .objects
                            .lock()
                            .unwrap()
                            .get(&format!("{bucket}/{key}"))
                            .cloned()
                        else {
                            return Response::builder()
                                .status(StatusCode::NOT_FOUND)
                                .body(Body::empty())
                                .unwrap();
                        };
                        if let Some(range) =
                            headers.get(header::RANGE).and_then(|v| v.to_str().ok())
                        {
                            let spec = range.strip_prefix("bytes=").unwrap();
                            let (s, e) = spec.split_once('-').unwrap();
                            let start: usize = s.parse().unwrap();
                            let end: usize = e.parse().unwrap();
                            let slice = obj.data[start..=end].to_vec();
                            let mut b = Response::builder()
                                .status(StatusCode::PARTIAL_CONTENT)
                                .header(header::CONTENT_LENGTH, slice.len())
                                .header(
                                    header::CONTENT_RANGE,
                                    format!("bytes {start}-{end}/{}", obj.data.len()),
                                )
                                .header(header::CONTENT_TYPE, obj.content_type);
                            if let Some(meta) = obj.sha256_meta {
                                b = b.header("x-amz-meta-sha256", meta);
                            }
                            return b.body(Body::from(slice)).unwrap();
                        }
                        let mut b = Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_LENGTH, obj.data.len())
                            .header(header::CONTENT_TYPE, obj.content_type);
                        if let Some(meta) = obj.sha256_meta {
                            b = b.header("x-amz-meta-sha256", meta);
                        }
                        b.body(Body::from(obj.data)).unwrap()
                    },
                )
                .head(
                    |State(mock): State<MockS3>,
                     Path((bucket, key)): Path<(String, String)>| async move {
                        let Some(obj) = mock
                            .objects
                            .lock()
                            .unwrap()
                            .get(&format!("{bucket}/{key}"))
                            .cloned()
                        else {
                            return Response::builder()
                                .status(StatusCode::NOT_FOUND)
                                .body(Body::empty())
                                .unwrap();
                        };
                        let mut b = Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_LENGTH, obj.data.len());
                        if let Some(meta) = obj.sha256_meta {
                            b = b.header("x-amz-meta-sha256", meta);
                        }
                        b.body(Body::empty()).unwrap()
                    },
                )
                .delete(
                    |State(mock): State<MockS3>,
                     Path((bucket, key)): Path<(String, String)>| async move {
                        mock.objects.lock().unwrap().remove(&format!("{bucket}/{key}"));
                        Response::builder()
                            .status(StatusCode::NO_CONTENT)
                            .body(Body::empty())
                            .unwrap()
                    },
                ),
            )
            .with_state(mock.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), mock)
}

#[tokio::test]
async fn client_put_range_get_head_and_delete_against_mock_s3() {
    let (endpoint, store) = spawn_mock_s3().await;
    let client = S3Client::new(S3Config {
        endpoint,
        bucket: "fioly-test".into(),
        region: "auto".into(),
        access_key_id: "test-access".into(),
        secret_access_key: "test-secret".into(),
    })
    .unwrap();

    let payload = b"0123456789abcdef-rustfs-r2";
    let digest = sha256_hex(payload);

    client
        .put_attachment("file-01", &digest, Bytes::from_static(payload))
        .await
        .unwrap();
    // Verify zero read-back GET requests on S3 upload (ADR 0029).
    assert_eq!(store.put_count.load(Ordering::SeqCst), 1);
    assert_eq!(store.get_count.load(Ordering::SeqCst), 0);
    assert!(
        store
            .objects
            .lock()
            .unwrap()
            .get("fioly-test/attachments/file-01")
            .unwrap()
            .last_auth
            .contains("/auto/s3/aws4_request")
    );

    client
        .head_attachment("file-01", payload.len(), &digest)
        .await
        .unwrap();

    let full = client
        .get_attachment("file-01", payload.len(), &digest, None)
        .await
        .unwrap();
    assert_eq!(full.as_ref(), payload);

    let partial = client
        .get_attachment(
            "file-01",
            payload.len(),
            &digest,
            Some(ByteRange { start: 4, end: 11 }),
        )
        .await
        .unwrap();
    assert_eq!(partial.as_ref(), b"456789ab");

    client.delete_attachment("file-01").await.unwrap();
    assert!(
        client
            .head_attachment("file-01", payload.len(), &digest)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn s3_files_router_uploads_downloads_range_and_enforces_attachment_access() {
    let (endpoint, _store) = spawn_mock_s3().await;
    let client = S3Client::new(S3Config {
        endpoint,
        bucket: "fioly-files".into(),
        region: "auto".into(),
        access_key_id: "k1".into(),
        secret_access_key: "s1".into(),
    })
    .unwrap();

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("app.sqlite");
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
              ('u1','Alice','alice@example.test',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user'),
              ('u2','Bob','bob@example.test',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user');
             INSERT INTO auth_session VALUES
              ('s1','2099-01-01T00:00:00Z','t1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'u1'),
              ('s2','2099-01-01T00:00:00Z','t2','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'u2');",
        )
        .unwrap();
    }

    let snapshot = Snapshot::writable(&db_path, false).unwrap();
    let app = router(client).with_state(snapshot.clone());

    let auth_u1 = (
        VerifiedIdentity {
            instance_id: instance_id.clone(),
            user_id: "u1".into(),
        },
        AuthSession {
            instance_id: instance_id.clone(),
            user_id: "u1".into(),
            session_id: "s1".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            role: "user".into(),
        },
        User {
            id: "u1".into(),
            name: "Alice".into(),
            email: "alice@example.test".into(),
            role: "user".into(),
        },
    );

    let boundary = "BOUNDARY123";
    let multipart_body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"note.txt\"\r\nContent-Type: text/plain\r\n\r\nhello s3 world!\r\n--{boundary}--\r\n"
    );
    let upload_resp = app
        .clone()
        .oneshot(
            Request::post("/api/files")
                .header(
                    header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .extension(auth_u1.0.clone())
                .extension(auth_u1.1.clone())
                .extension(auth_u1.2.clone())
                .body(Body::from(multipart_body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(upload_resp.status(), StatusCode::OK);
    let meta: Value =
        serde_json::from_slice(&to_bytes(upload_resp.into_body(), 8192).await.unwrap()).unwrap();
    let file_id = meta["id"].as_str().unwrap().to_owned();
    assert_eq!(meta["name"], "note.txt");
    assert_eq!(meta["mime"], "text/plain");
    assert_eq!(meta["size"], 15);

    // Owner range 206 download
    let range_resp = app
        .clone()
        .oneshot(
            Request::get(format!("/api/files/{file_id}"))
                .header(header::RANGE, "bytes=6-7")
                .extension(auth_u1.0.clone())
                .extension(auth_u1.1.clone())
                .extension(auth_u1.2.clone())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(range_resp.headers()[header::CONTENT_RANGE], "bytes 6-7/15");
    assert_eq!(
        to_bytes(range_resp.into_body(), 1024)
            .await
            .unwrap()
            .as_ref(),
        b"s3"
    );

    // Owner HEAD request
    let head_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("HEAD")
                .uri(format!("/api/files/{file_id}"))
                .extension(auth_u1.0.clone())
                .extension(auth_u1.1.clone())
                .extension(auth_u1.2.clone())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(head_resp.status(), StatusCode::OK);
    assert_eq!(head_resp.headers()[header::CONTENT_LENGTH], "15");

    // Stranger u2 denied before attachment_access grant
    let auth_u2 = (
        VerifiedIdentity {
            instance_id: instance_id.clone(),
            user_id: "u2".into(),
        },
        AuthSession {
            instance_id,
            user_id: "u2".into(),
            session_id: "s2".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            role: "user".into(),
        },
        User {
            id: "u2".into(),
            name: "Bob".into(),
            email: "bob@example.test".into(),
            role: "user".into(),
        },
    );
    let denied = app
        .clone()
        .oneshot(
            Request::get(format!("/api/files/{file_id}"))
                .extension(auth_u2.0.clone())
                .extension(auth_u2.1.clone())
                .extension(auth_u2.2.clone())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::NOT_FOUND);

    // Grant shared access via attachment_access + chat_rooms/members/messages
    {
        let db = snapshot.write_connection().unwrap();
        db.execute_batch(&format!(
            "INSERT INTO chat_rooms(id,kind,title,ownerId,updatedAt,lastSeq,closed) VALUES('r1','direct','D','u1',1,1,0);
             INSERT INTO chat_members(roomId,participantId,kind,startSeq,endSeq,readSeq) VALUES
               ('r1','u1','human',1,NULL,0), ('r1','u2','human',1,NULL,0);
             INSERT INTO chat_messages(id,conversationId,seq,senderId,sender,createdAt,text,status,mentions,attachments)
               VALUES('m1','r1',1,'u1','{{}}',1,'hi','sent','[]','[{{\"id\":\"{file_id}\"}}]');
             INSERT INTO attachment_access(attachment_id,user_id,room_id) VALUES('{file_id}','u2','r1');"
        ))
        .unwrap();
    }

    let allowed = app
        .oneshot(
            Request::get(format!("/api/files/{file_id}"))
                .extension(auth_u2.0)
                .extension(auth_u2.1)
                .extension(auth_u2.2)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(allowed.status(), StatusCode::OK);
    assert_eq!(
        to_bytes(allowed.into_body(), 1024).await.unwrap().as_ref(),
        b"hello s3 world!"
    );
}

#[tokio::test]
async fn s3_storage_port_streams_without_readback_enforces_strict_mime_and_supports_legacy_blob() {
    let (endpoint, mock) = spawn_mock_s3().await;
    let client = S3Client::new(S3Config {
        endpoint,
        bucket: "fioly-strict".into(),
        region: "auto".into(),
        access_key_id: "k2".into(),
        secret_access_key: "s2".into(),
    })
    .unwrap();

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("app.sqlite");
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
              ('u1','Alice','alice@example.test',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user');
             INSERT INTO auth_session VALUES
              ('s1','2099-01-01T00:00:00Z','t1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'u1');",
        )
        .unwrap();
    }

    let snapshot = Snapshot::writable(&db_path, false).unwrap();
    let app = router(client).with_state(snapshot.clone());
    let auth_u1 = (
        VerifiedIdentity {
            instance_id: instance_id.clone(),
            user_id: "u1".into(),
        },
        AuthSession {
            instance_id,
            user_id: "u1".into(),
            session_id: "s1".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            role: "user".into(),
        },
        User {
            id: "u1".into(),
            name: "Alice".into(),
            email: "alice@example.test".into(),
            role: "user".into(),
        },
    );

    let send_upload = |filename: &str, data: &[u8]| {
        let boundary = "S3STRICT";
        let mut body = Vec::new();
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(data);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        Request::post("/api/files")
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .extension(auth_u1.0.clone())
            .extension(auth_u1.1.clone())
            .extension(auth_u1.2.clone())
            .body(Body::from(body))
            .unwrap()
    };

    // 1. Upload >128 KiB file via unified streaming S3 StoragePort -> ZERO GET read-backs!
    let big_text = "s3-stream-line\n".repeat(10_000);
    let upload = app
        .clone()
        .oneshot(send_upload("large.txt", big_text.as_bytes()))
        .await
        .unwrap();
    assert_eq!(upload.status(), StatusCode::OK);
    assert_eq!(mock.put_count.load(Ordering::SeqCst), 1);
    assert_eq!(
        mock.get_count.load(Ordering::SeqCst),
        0,
        "S3 upload must NOT perform a full-RAM GET read-back"
    );

    // 2. Strict MIME rejection on S3 (closing old s3/mod.rs:815-882 weakened detect_mime drift):
    // Fake .ogg (only starts with OggS\0, missing OpusHead/vorbis) MUST be rejected with 415.
    let fake_ogg = b"OggS\0not-a-valid-ogg-packet-at-all";
    let rej_ogg = app
        .clone()
        .oneshot(send_upload("spoof.ogg", fake_ogg))
        .await
        .unwrap();
    assert_eq!(rej_ogg.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // Fake .webm (only EBML magic without audio-only webm tracks) MUST be rejected with 415.
    let fake_webm = b"\x1a\x45\xdf\xa3random-bytes-no-audio-track";
    let rej_webm = app
        .clone()
        .oneshot(send_upload("spoof.webm", fake_webm))
        .await
        .unwrap();
    assert_eq!(rej_webm.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // Fake .mp4 (only ftyp magic, missing moov/soun/mdat) MUST be rejected with 415.
    let fake_mp4 = b"\x00\x00\x00\x14ftypisom\x00\x00\x02\x00isom";
    let rej_mp4 = app
        .clone()
        .oneshot(send_upload("spoof.mp4", fake_mp4))
        .await
        .unwrap();
    assert_eq!(rej_mp4.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // Still zero extra PUTs from rejected uploads!
    assert_eq!(mock.put_count.load(Ordering::SeqCst), 1);

    // 3. 416 Range Not Satisfiable on S3 file.
    let meta: Value =
        serde_json::from_slice(&to_bytes(upload.into_body(), 8192).await.unwrap()).unwrap();
    let file_id = meta["id"].as_str().unwrap().to_owned();
    let bad_range = app
        .clone()
        .oneshot(
            Request::get(format!("/api/files/{file_id}"))
                .header(header::RANGE, "bytes=99999999-")
                .extension(auth_u1.0.clone())
                .extension(auth_u1.1.clone())
                .extension(auth_u1.2.clone())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_range.status(), StatusCode::RANGE_NOT_SATISFIABLE);

    // 4. Legacy SQLite BLOB fallback works seamlessly when running in S3 mode.
    let legacy = b"legacy-in-s3-mode";
    {
        let db = snapshot.write_connection().unwrap();
        db.execute(
            "INSERT INTO files_attachments(id,owner_id,name,mime,size,data,created_at,storage,digest,state,due_at)
             VALUES('legacy-s3','u1','old.txt','text/plain',?1,?2,1,'sqlite','','ready',0)",
            rusqlite::params![legacy.len() as i64, legacy.as_slice()],
        )
        .unwrap();
    }
    let fallback_resp = app
        .oneshot(
            Request::get("/api/files/legacy-s3")
                .extension(auth_u1.0)
                .extension(auth_u1.1)
                .extension(auth_u1.2)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(fallback_resp.status(), StatusCode::OK);
    assert_eq!(
        to_bytes(fallback_resp.into_body(), 1024).await.unwrap().as_ref(),
        legacy
    );
}
