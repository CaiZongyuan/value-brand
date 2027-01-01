//! NeuTTS voice profile CRUD and speech synthesis proxy routes.
//! Exact parity with `apps/server/speech.ts` and `packages/contracts/index.ts`.
#[cfg(test)]
mod tests;

use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Extension, Json, Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path as AxumPath, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use futures_util::StreamExt;
use multer::Multipart;
use reqwest::{Client, multipart};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use tokio::task::spawn_blocking;
use uuid::Uuid;

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};

pub const SPEECH_VOICES: [&str; 2] = ["katy", "rick"];
pub const VOICE_SAMPLE_RATE: usize = 24_000;
pub const VOICE_SAMPLE_SECONDS: usize = 20;
const MIN_WAV_BYTES: usize = 44 + VOICE_SAMPLE_RATE * 2;
const MAX_WAV_BYTES: usize = 44 + VOICE_SAMPLE_RATE * VOICE_SAMPLE_SECONDS * 2;
const MAX_UPLOAD_BYTES: usize = 8 * 1024 * 1024;
const MAX_TTS_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MAX_CONCURRENT_SYNTH: usize = 4;
const DEFAULT_NEUTTS_URL: &str = "http://127.0.0.1:7860/api/tts";

/// Reference audio and transcript for a built-in or user-cloned voice.
#[derive(Clone, Debug)]
pub struct VoiceReference {
    pub transcript: String,
    pub sample: Bytes,
}

/// Configuration for the speech router.
#[derive(Clone)]
pub struct SpeechConfig {
    pub neutts_url: String,
    pub voices: HashMap<String, VoiceReference>,
    pub reference_dir: Option<PathBuf>,
    pub timeout: Duration,
}

impl Default for SpeechConfig {
    fn default() -> Self {
        let neutts_url = env::var("NEUTTS_URL")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_NEUTTS_URL.to_owned());
        Self {
            neutts_url,
            voices: HashMap::new(),
            reference_dir: None,
            timeout: Duration::from_secs(45),
        }
    }
}

/// Load built-in voices (`transcript.txt` + `katy.wav`, `rick.wav`) from a directory.
pub fn load_voices(dir: &Path) -> Result<HashMap<String, VoiceReference>, std::io::Error> {
    let transcript = fs::read_to_string(dir.join("transcript.txt"))?
        .trim()
        .to_owned();
    if transcript.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Missing voice transcript",
        ));
    }
    let mut voices = HashMap::with_capacity(SPEECH_VOICES.len());
    for id in SPEECH_VOICES {
        let sample = Bytes::from(fs::read(dir.join(format!("{id}.wav")))?);
        voices.insert(
            id.to_owned(),
            VoiceReference {
                transcript: transcript.clone(),
                sample,
            },
        );
    }
    Ok(voices)
}

/// Determine synthesis language (`"zh"` if the text contains any Han ideograph, else `"en"`),
/// matching `speechLanguage()` in `packages/contracts/index.ts`.
pub fn speech_language(text: &str) -> &'static str {
    if text.chars().any(is_han) { "zh" } else { "en" }
}

fn is_han(ch: char) -> bool {
    matches!(
        ch as u32,
        0x2E80..=0x2EFF
            | 0x2F00..=0x2FDF
            | 0x3005
            | 0x3007
            | 0x3021..=0x3029
            | 0x3038..=0x303B
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x20000..=0x2A6DF
            | 0x2A700..=0x2B73F
            | 0x2B740..=0x2B81F
            | 0x2B820..=0x2CEAF
            | 0x2CEB0..=0x2EBEF
            | 0x2F800..=0x2FA1F
            | 0x30000..=0x323AF
    )
}

/// Validate a 44-byte RIFF/WAVE 24 kHz mono PCM16 WAV sample (1s..=20s, non-silent).
#[allow(private_interfaces)]
pub fn validate_wav_sample(wav: &[u8]) -> Result<(), ApiError> {
    let bad_format = ApiError(StatusCode::BAD_REQUEST, "请提交 1 到 20 秒的单声道语音样本");
    if wav.len() < MIN_WAV_BYTES
        || wav.len() > MAX_WAV_BYTES
        || !wav.len().is_multiple_of(2)
        || &wav[0..4] != b"RIFF"
        || u32::from_le_bytes(wav[4..8].try_into().unwrap()) != (wav.len() - 8) as u32
        || &wav[8..16] != b"WAVEfmt "
        || u32::from_le_bytes(wav[16..20].try_into().unwrap()) != 16
        || u16::from_le_bytes(wav[20..22].try_into().unwrap()) != 1
        || u16::from_le_bytes(wav[22..24].try_into().unwrap()) != 1
        || u32::from_le_bytes(wav[24..28].try_into().unwrap()) != VOICE_SAMPLE_RATE as u32
        || u32::from_le_bytes(wav[28..32].try_into().unwrap()) != (VOICE_SAMPLE_RATE * 2) as u32
        || u16::from_le_bytes(wav[32..34].try_into().unwrap()) != 2
        || u16::from_le_bytes(wav[34..36].try_into().unwrap()) != 16
        || &wav[36..40] != b"data"
        || u32::from_le_bytes(wav[40..44].try_into().unwrap()) != (wav.len() - 44) as u32
    {
        return Err(bad_format);
    }
    let has_sound = wav[44..]
        .as_chunks::<2>()
        .0
        .iter()
        .any(|sample| i32::from(i16::from_le_bytes(*sample)).abs() > 100);
    if !has_sound {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "没有检测到声音，请重新录音",
        ));
    }
    Ok(())
}

struct SpeechState {
    config: SpeechConfig,
    http: Client,
    busy: Arc<Mutex<HashSet<String>>>,
}

struct BusyGuard {
    busy: Arc<Mutex<HashSet<String>>>,
    user_id: String,
}

impl BusyGuard {
    fn acquire(busy: &Arc<Mutex<HashSet<String>>>, user_id: &str) -> Result<Self, ApiError> {
        let mut set = busy.lock().map_err(|_| INTERNAL_ERROR)?;
        if set.contains(user_id) || set.len() >= MAX_CONCURRENT_SYNTH {
            return Err(ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "语音合成繁忙，请稍后重试",
            ));
        }
        set.insert(user_id.to_owned());
        Ok(Self {
            busy: busy.clone(),
            user_id: user_id.to_owned(),
        })
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = self.busy.lock() {
            set.remove(&self.user_id);
        }
    }
}

#[derive(Serialize)]
struct VoiceProfile {
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SpeechInput {
    text: String,
    speaker: Option<String>,
}

fn verify_live_session(
    state: &Snapshot,
    session: &AuthSession,
    user: &User,
) -> Result<(), ApiError> {
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(UNAUTHORIZED);
    }
    Ok(())
}

async fn list_voices(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
) -> Result<Json<Vec<VoiceProfile>>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_live_session(&state, &session, &user)?;
    let user_id = user.id;
    let rows = spawn_blocking(move || -> Result<Vec<VoiceProfile>, ApiError> {
        let db = state.read_connection()?;
        let mut stmt =
            db.prepare_cached("SELECT id, name FROM speech_voices WHERE userId=? ORDER BY rowid")?;
        let voices = stmt
            .query_map([&user_id], |row| {
                Ok(VoiceProfile {
                    id: row.get(0)?,
                    name: row.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(voices)
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(Json(rows))
}

#[derive(Debug)]
struct UploadErr(ApiError);

impl std::fmt::Display for UploadErr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0.1)
    }
}

impl std::error::Error for UploadErr {}

async fn create_voice(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(speech): Extension<Arc<SpeechState>>,
    request: Request,
) -> Result<Json<VoiceProfile>, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_live_session(&state, &session, &user)?;
    const MISSING_FIELDS: ApiError =
        ApiError(StatusCode::BAD_REQUEST, "请填写音色名、样本和录音原文");
    const TOO_LARGE: ApiError = ApiError(StatusCode::PAYLOAD_TOO_LARGE, "语音样本过大");

    let headers = request.headers();
    if headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .is_some_and(|n| n > MAX_UPLOAD_BYTES as u64)
    {
        return Err(TOO_LARGE);
    }
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .ok_or(MISSING_FIELDS)?;
    let boundary = multer::parse_boundary(content_type).map_err(|_| MISSING_FIELDS)?;

    let mut received = 0usize;
    let mut stream =
        request
            .into_body()
            .into_data_stream()
            .map(|chunk| -> Result<Bytes, UploadErr> {
                let chunk = chunk.map_err(|_| UploadErr(MISSING_FIELDS))?;
                received += chunk.len();
                if received > MAX_UPLOAD_BYTES {
                    return Err(UploadErr(TOO_LARGE));
                }
                Ok(chunk)
            });
    let mut form = Multipart::new(&mut stream, boundary);

    let mut id: Option<String> = None;
    let mut name: Option<String> = None;
    let mut transcript: Option<String> = None;
    let mut reference: Option<Vec<u8>> = None;

    while let Some(field) = form.next_field().await.map_err(|err| {
        if let multer::Error::StreamReadFailed(source) = err
            && let Ok(upload_err) = source.downcast::<UploadErr>()
        {
            return upload_err.0;
        }
        MISSING_FIELDS
    })? {
        match field.name() {
            Some("id") => {
                id = Some(field.text().await.map_err(|_| MISSING_FIELDS)?);
            }
            Some("name") => {
                name = Some(field.text().await.map_err(|_| MISSING_FIELDS)?);
            }
            Some("transcript") => {
                transcript = Some(field.text().await.map_err(|_| MISSING_FIELDS)?);
            }
            Some("reference") => {
                let bytes = field.bytes().await.map_err(|_| MISSING_FIELDS)?;
                reference = Some(bytes.to_vec());
            }
            _ => {
                let _ = field.bytes().await.map_err(|_| MISSING_FIELDS)?;
            }
        }
    }

    let raw_id = id.ok_or(MISSING_FIELDS)?;
    if Uuid::parse_str(&raw_id).is_err() {
        return Err(MISSING_FIELDS);
    }
    let name = name.ok_or(MISSING_FIELDS)?.trim().to_owned();
    let transcript = transcript.ok_or(MISSING_FIELDS)?.trim().to_owned();
    let wav = reference.ok_or(MISSING_FIELDS)?;
    let name_units = name.encode_utf16().count();
    let transcript_units = transcript.encode_utf16().count();
    if !(1..=40).contains(&name_units) || !(1..=1000).contains(&transcript_units) {
        return Err(MISSING_FIELDS);
    }

    validate_wav_sample(&wav)?;

    let user_id = user.id;
    let voice_id = raw_id.clone();
    let voice_name = name.clone();
    let ref_dir = speech.config.reference_dir.clone();

    spawn_blocking(move || -> Result<(), ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Option<(String, String, Vec<u8>)> = tx
            .query_row(
                "SELECT name, transcript, sample FROM speech_voices WHERE userId=? AND id=?",
                params![&user_id, &voice_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        if let Some((old_name, old_transcript, old_sample)) = existing {
            if old_name != voice_name || old_transcript != transcript || old_sample != wav {
                return Err(ApiError(StatusCode::CONFLICT, "音色已保存，请刷新列表"));
            }
        } else {
            tx.execute(
                "INSERT INTO speech_voices (userId, id, name, transcript, sample) VALUES (?, ?, ?, ?, ?)",
                params![&user_id, &voice_id, &voice_name, &transcript, &wav],
            )?;
            if let Some(dir) = ref_dir {
                let user_dir = dir.join(&user_id);
                let _ = fs::create_dir_all(&user_dir);
                let _ = fs::write(user_dir.join(format!("{voice_id}.wav")), &wav);
            }
        }
        tx.commit()?;
        Ok(())
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    Ok(Json(VoiceProfile { id: raw_id, name }))
}

async fn delete_voice(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(speech): Extension<Arc<SpeechState>>,
    AxumPath(id): AxumPath<String>,
) -> Result<StatusCode, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_live_session(&state, &session, &user)?;
    let user_id = user.id;
    let ref_dir = speech.config.reference_dir.clone();
    spawn_blocking(move || -> Result<(), ApiError> {
        let db = state.write_connection()?;
        db.execute(
            "DELETE FROM speech_voices WHERE userId=? AND id=?",
            params![&user_id, &id],
        )?;
        if let Some(dir) = ref_dir
            && Uuid::parse_str(&id).is_ok()
        {
            let _ = fs::remove_file(dir.join(&user_id).join(format!("{id}.wav")));
        }
        Ok(())
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(StatusCode::NO_CONTENT)
}

async fn synthesize_upstream(
    http: &Client,
    url: &str,
    timeout: Duration,
    text: &str,
    voice: &VoiceReference,
) -> Result<Bytes, ApiError> {
    const UNAVAILABLE: ApiError = ApiError(
        StatusCode::SERVICE_UNAVAILABLE,
        "语音合成暂时不可用，请稍后重试",
    );
    let part = multipart::Part::bytes(voice.sample.to_vec())
        .file_name("reference.wav")
        .mime_str("audio/wav")
        .map_err(|_| UNAVAILABLE)?;
    let form = multipart::Form::new()
        .text("text", text.to_owned())
        .text("language", speech_language(&voice.transcript).to_owned())
        .text("mode", "clone")
        .part("reference", part)
        .text("transcript", voice.transcript.clone());

    let resp = http
        .post(url)
        .timeout(timeout)
        .multipart(form)
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;

    if resp.status() != StatusCode::OK {
        return Err(UNAVAILABLE);
    }
    let content_type = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if !content_type.starts_with("audio/wav") {
        return Err(UNAVAILABLE);
    }
    let declared_len = resp
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok())
        .ok_or(UNAVAILABLE)?;
    if declared_len <= 44 || declared_len > MAX_TTS_RESPONSE_BYTES {
        return Err(UNAVAILABLE);
    }
    let wav = resp.bytes().await.map_err(|_| UNAVAILABLE)?;
    if wav.len() != declared_len
        || wav.get(0..4) != Some(b"RIFF")
        || wav.get(8..12) != Some(b"WAVE")
    {
        return Err(UNAVAILABLE);
    }
    Ok(wav)
}

async fn synthesize(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(speech): Extension<Arc<SpeechState>>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    verify_live_session(&state, &session, &user)?;
    const BAD_INPUT: ApiError = ApiError(StatusCode::BAD_REQUEST, "请提交一段朗读文字");
    let parsed: SpeechInput = serde_json::from_slice(&body).map_err(|_| BAD_INPUT)?;
    let text = parsed.text.trim().to_owned();
    let text_units = text.encode_utf16().count();
    if !(1..=320).contains(&text_units) {
        return Err(BAD_INPUT);
    }
    let speaker = parsed.speaker.unwrap_or_else(|| "katy".to_owned());
    let is_builtin = SPEECH_VOICES.contains(&speaker.as_str());
    if !is_builtin && Uuid::parse_str(&speaker).is_err() {
        return Err(BAD_INPUT);
    }

    let _guard = BusyGuard::acquire(&speech.busy, &user.id)?;

    let voice = if let Some(v) = speech.config.voices.get(&speaker) {
        v.clone()
    } else {
        let state_c = state.clone();
        let user_id = user.id.clone();
        let speaker_c = speaker.clone();
        spawn_blocking(move || -> Result<Option<VoiceReference>, ApiError> {
            let db = state_c.read_connection()?;
            let row: Option<(String, Vec<u8>)> = db
                .query_row(
                    "SELECT transcript, sample FROM speech_voices WHERE userId=? AND id=?",
                    params![&user_id, &speaker_c],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            Ok(row.map(|(transcript, sample)| VoiceReference {
                transcript,
                sample: Bytes::from(sample),
            }))
        })
        .await
        .map_err(|_| INTERNAL_ERROR)??
        .ok_or(ApiError(StatusCode::NOT_FOUND, "音色已不可用，请重新选择"))?
    };

    let bytes = synthesize_upstream(
        &speech.http,
        &speech.config.neutts_url,
        speech.config.timeout,
        &text,
        &voice,
    )
    .await?;

    if !speech.config.voices.contains_key(&speaker) {
        let state_c = state.clone();
        let user_id = user.id.clone();
        let speaker_c = speaker.clone();
        let still_exists = spawn_blocking(move || -> Result<bool, ApiError> {
            let db = state_c.read_connection()?;
            Ok(db
                .prepare_cached("SELECT 1 FROM speech_voices WHERE userId=? AND id=?")?
                .exists(params![&user_id, &speaker_c])?)
        })
        .await
        .map_err(|_| INTERNAL_ERROR)??;
        if !still_exists {
            return Err(ApiError(StatusCode::NOT_FOUND, "音色已删除"));
        }
    }

    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "audio/wav"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from(bytes),
    )
        .into_response())
}

/// Build the NeuTTS speech router using environment defaults (`NEUTTS_URL`).
#[allow(private_interfaces)]
pub fn router() -> Router<Snapshot> {
    router_with_config(SpeechConfig::default())
}

/// Build the NeuTTS speech router with explicit configuration (built-in voices, upstream URL).
#[allow(private_interfaces)]
pub fn router_with_config(config: SpeechConfig) -> Router<Snapshot> {
    let http = Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("speech reqwest client builds");
    let speech = Arc::new(SpeechState {
        config,
        http,
        busy: Arc::new(Mutex::new(HashSet::new())),
    });

    Router::new()
        .route("/api/speech/voices", get(list_voices))
        .route(
            "/api/speech/voices",
            post(create_voice).layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES)),
        )
        .route("/api/speech/voices/{id}", delete(delete_voice))
        .route(
            "/api/speech",
            post(synthesize).layer(DefaultBodyLimit::max(4096)),
        )
        .layer(Extension(speech))
}
