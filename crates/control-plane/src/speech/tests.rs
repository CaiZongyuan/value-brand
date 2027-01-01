use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
    routing::post,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::Notify};
use tower::ServiceExt;
use uuid::Uuid;

use super::{
    SpeechConfig, VOICE_SAMPLE_RATE, VoiceReference, router_with_config, speech_language,
    validate_wav_sample,
};
use crate::{AuthSession, Snapshot, User, VerifiedIdentity, migrations};

fn make_valid_wav(seconds: usize, amplitude: i16) -> Vec<u8> {
    let samples = VOICE_SAMPLE_RATE * seconds;
    let data_len = (samples * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_len as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(data_len + 36).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes()); // fmt chunk size
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&(VOICE_SAMPLE_RATE as u32).to_le_bytes());
    wav.extend_from_slice(&((VOICE_SAMPLE_RATE * 2) as u32).to_le_bytes()); // byte rate
    wav.extend_from_slice(&2u16.to_le_bytes()); // block align
    wav.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    for i in 0..samples {
        let sample = if i % 2 == 0 { amplitude } else { -amplitude };
        wav.extend_from_slice(&sample.to_le_bytes());
    }
    wav
}

fn multipart_voice(id: &str, name: &str, transcript: &str, wav: &[u8]) -> (String, Vec<u8>) {
    let boundary = "VOICEBOUNDARY99";
    let mut body = Vec::new();
    for (k, v) in [("id", id), ("name", name), ("transcript", transcript)] {
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n")
                .as_bytes(),
        );
    }
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"reference\"; filename=\"ref.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(wav);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

#[test]
fn wav_and_language_validation_match_contract() {
    assert_eq!(speech_language("你好世界"), "zh");
    assert_eq!(speech_language("Hello world"), "en");

    let good = make_valid_wav(2, 500);
    assert!(validate_wav_sample(&good).is_ok());

    let silent = make_valid_wav(1, 50);
    assert_eq!(
        validate_wav_sample(&silent).unwrap_err().0,
        StatusCode::BAD_REQUEST
    );

    let too_long = make_valid_wav(21, 500);
    assert_eq!(
        validate_wav_sample(&too_long).unwrap_err().0,
        StatusCode::BAD_REQUEST
    );

    let bad_header = b"NOT A WAV FILE AT ALL";
    assert_eq!(
        validate_wav_sample(bad_header).unwrap_err().0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn voice_crud_idempotency_conflict_and_synthesis_with_single_flight_guard() {
    let hold_start = Arc::new(Notify::new());
    let hold_release = Arc::new(Notify::new());
    let calls = Arc::new(AtomicUsize::new(0));
    let response_wav = Bytes::from(make_valid_wav(1, 800));

    let hs = hold_start.clone();
    let hr = hold_release.clone();
    let calls_c = calls.clone();
    let out_wav = response_wav.clone();
    let mock_tts = Router::new().route(
        "/api/tts",
        post(move |body: Bytes| {
            let hs = hs.clone();
            let hr = hr.clone();
            let calls_c = calls_c.clone();
            let out_wav = out_wav.clone();
            async move {
                let n = calls_c.fetch_add(1, Ordering::SeqCst);
                let text = String::from_utf8_lossy(&body);
                assert!(text.contains("name=\"mode\"\r\n\r\nclone"));
                if n == 1 {
                    hs.notify_one();
                    hr.notified().await;
                }
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "audio/wav")
                    .header(header::CONTENT_LENGTH, out_wav.len())
                    .body(Body::from(out_wav))
                    .unwrap()
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, mock_tts).await;
    });

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("speech.sqlite");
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
              ('u1','Alice','a@test.local',0,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','user');
             INSERT INTO auth_session VALUES
              ('s1','2099-01-01T00:00:00Z','t1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,NULL,'u1');",
        )
        .unwrap();
    }
    let snapshot = Snapshot::writable(&db_path, false).unwrap();

    let mut builtins = HashMap::new();
    builtins.insert(
        "katy".to_owned(),
        VoiceReference {
            transcript: "Built-in English voice".to_owned(),
            sample: Bytes::from(make_valid_wav(1, 500)),
        },
    );
    let app = router_with_config(SpeechConfig {
        neutts_url: format!("http://{addr}/api/tts"),
        voices: builtins,
        reference_dir: Some(dir.path().join("voice_refs")),
        timeout: Duration::from_secs(10),
    })
    .with_state(snapshot);

    let attach_auth = |req: axum::http::request::Builder| {
        req.extension(VerifiedIdentity {
            instance_id: instance_id.clone(),
            user_id: "u1".into(),
        })
        .extension(AuthSession {
            instance_id: instance_id.clone(),
            user_id: "u1".into(),
            session_id: "s1".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            role: "user".into(),
        })
        .extension(User {
            id: "u1".into(),
            name: "Alice".into(),
            email: "a@test.local".into(),
            role: "user".into(),
        })
    };

    // 1. Upload custom voice
    let voice_id = Uuid::new_v4().to_string();
    let wav = make_valid_wav(2, 600);
    let (ct, body) = multipart_voice(&voice_id, "温柔声线", "今天天气真好", &wav);
    let create = app
        .clone()
        .oneshot(
            attach_auth(
                Request::post("/api/speech/voices").header(header::CONTENT_TYPE, ct.clone()),
            )
            .body(Body::from(body.clone()))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(create.status(), StatusCode::OK);
    let created: Value =
        serde_json::from_slice(&to_bytes(create.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(created, json!({ "id": voice_id, "name": "温柔声线" }));

    // 2. Idempotent same-ID same-content replay -> 200
    let replay = app
        .clone()
        .oneshot(
            attach_auth(Request::post("/api/speech/voices").header(header::CONTENT_TYPE, ct))
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::OK);

    // 3. Same-ID different-content -> 409
    let (ct2, body2) = multipart_voice(&voice_id, "另一个名字", "今天天气真好", &wav);
    let conflict = app
        .clone()
        .oneshot(
            attach_auth(Request::post("/api/speech/voices").header(header::CONTENT_TYPE, ct2))
                .body(Body::from(body2))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(conflict.status(), StatusCode::CONFLICT);

    // 4. GET /api/speech/voices lists custom voice
    let list = app
        .clone()
        .oneshot(
            attach_auth(Request::get("/api/speech/voices"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(list.status(), StatusCode::OK);
    let listed: Value =
        serde_json::from_slice(&to_bytes(list.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(listed, json!([{ "id": voice_id, "name": "温柔声线" }]));

    // 5. POST /api/speech with > 320 UTF-16 code units -> 400
    let too_long_text = "a".repeat(321);
    let bad = app
        .clone()
        .oneshot(
            attach_auth(
                Request::post("/api/speech").header(header::CONTENT_TYPE, "application/json"),
            )
            .body(Body::from(json!({ "text": too_long_text }).to_string()))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);

    // 6. POST /api/speech with custom voice -> 200 audio/wav + no-store
    let synth = app
        .clone()
        .oneshot(
            attach_auth(
                Request::post("/api/speech").header(header::CONTENT_TYPE, "application/json"),
            )
            .body(Body::from(
                json!({ "text": "早上好", "speaker": voice_id }).to_string(),
            ))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(synth.status(), StatusCode::OK);
    assert_eq!(synth.headers()[header::CONTENT_TYPE], "audio/wav");
    assert_eq!(synth.headers()[header::CACHE_CONTROL], "no-store");
    let synth_bytes = to_bytes(synth.into_body(), 1024 * 1024).await.unwrap();
    assert_eq!(synth_bytes, response_wav);

    // 7. Single-flight per-account concurrency guard -> second concurrent request returns 429
    let app_bg = app.clone();
    let req1 =
        attach_auth(Request::post("/api/speech").header(header::CONTENT_TYPE, "application/json"))
            .body(Body::from(json!({ "text": "slow turn" }).to_string()))
            .unwrap();
    let first = tokio::spawn(async move { app_bg.oneshot(req1).await.unwrap() });
    hold_start.notified().await;

    let second = app
        .clone()
        .oneshot(
            attach_auth(
                Request::post("/api/speech").header(header::CONTENT_TYPE, "application/json"),
            )
            .body(Body::from(json!({ "text": "competing" }).to_string()))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(second.status(), StatusCode::TOO_MANY_REQUESTS);

    hold_release.notify_one();
    assert_eq!(first.await.unwrap().status(), StatusCode::OK);

    // 8. DELETE /api/speech/voices/{id} -> 204 and subsequent synthesis returns 404
    let del = app
        .clone()
        .oneshot(
            attach_auth(Request::delete(format!("/api/speech/voices/{voice_id}")))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(del.status(), StatusCode::NO_CONTENT);

    let gone = app
        .oneshot(
            attach_auth(
                Request::post("/api/speech").header(header::CONTENT_TYPE, "application/json"),
            )
            .body(Body::from(
                json!({ "text": "gone", "speaker": voice_id }).to_string(),
            ))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(gone.status(), StatusCode::NOT_FOUND);
}
