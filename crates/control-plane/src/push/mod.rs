//! Mobile push target registration (APNs / FCM), JWT signers (ES256 / RS256), and queue drainer.
//! Exact parity with `packages/auth/mobile-push.ts` and `apps/server/mobile-push.ts`.
#[cfg(test)]
mod tests;

use std::{
    env, fs,
    future::Future,
    pin::Pin,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    Extension, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{StatusCode, header},
    routing::{delete, put},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use p256::{
    ecdsa::{
        Signature as P256Signature, SigningKey as P256SigningKey, signature::Signer as P256Signer,
    },
    pkcs8::DecodePrivateKey as P256DecodePrivateKey,
};
use reqwest::Client;
use rsa::{
    RsaPrivateKey, pkcs1v15::SigningKey as RsaSigningKey, sha2::Sha256 as RsaSha256,
    signature::SignatureEncoding as RsaSignatureEncoding,
};
use rusqlite::{TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    sync::{Mutex as AsyncMutex, watch},
    task::{JoinHandle, spawn_blocking},
    time::{sleep, timeout},
};
use uuid::Uuid;

use crate::{ApiError, AuthSession, INTERNAL_ERROR, Snapshot, UNAUTHORIZED, User};

const TOKEN_TTL_MS: i64 = 45 * 60_000;
const DELIVERY_TIMEOUT: Duration = Duration::from_secs(10);
const DRAIN_INTERVAL: Duration = Duration::from_secs(2);
const MAX_ATTEMPTS: i64 = 6;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PushPlatform {
    Android,
    Ios,
}

impl PushPlatform {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Android => "android",
            Self::Ios => "ios",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Wakeup {
    pub platform: PushPlatform,
    pub token: String,
    pub generation: String,
    pub locale: String,
    pub room_id: String,
    pub seq: i64,
}

/// Delivery result from APNs or FCM.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeliveryOutcome {
    Sent,
    Expired,
    Retry,
}

/// Pluggable delivery backend for a single platform (APNs or FCM).
pub trait PushDelivery: Send + Sync {
    fn deliver(&self, wakeup: Wakeup)
    -> Pin<Box<dyn Future<Output = DeliveryOutcome> + Send + '_>>;
}

/// Configured push delivery channels.
#[derive(Clone, Default)]
pub struct PushChannels {
    pub android: Option<Arc<dyn PushDelivery>>,
    pub ios: Option<Arc<dyn PushDelivery>>,
}

impl PushChannels {
    pub fn is_empty(&self) -> bool {
        self.android.is_none() && self.ios.is_none()
    }

    pub fn has(&self, platform: PushPlatform) -> bool {
        match platform {
            PushPlatform::Android => self.android.is_some(),
            PushPlatform::Ios => self.ios.is_some(),
        }
    }

    pub fn get(&self, platform: PushPlatform) -> Option<&Arc<dyn PushDelivery>> {
        match platform {
            PushPlatform::Android => self.android.as_ref(),
            PushPlatform::Ios => self.ios.as_ref(),
        }
    }

    /// Load configured channels from `FIOLY_FCM_CREDENTIALS` and `FIOLY_APNS_CREDENTIALS`.
    pub fn from_env() -> Result<Self, String> {
        let mut channels = Self::default();
        if let Ok(path) = env::var("FIOLY_FCM_CREDENTIALS")
            && !path.is_empty()
        {
            let raw =
                fs::read_to_string(&path).map_err(|e| format!("read FCM credentials: {e}"))?;
            let cfg: FcmConfig =
                serde_json::from_str(&raw).map_err(|e| format!("parse FCM credentials: {e}"))?;
            channels.android = Some(Arc::new(FcmChannel::new(cfg)?));
        }
        if let Ok(path) = env::var("FIOLY_APNS_CREDENTIALS")
            && !path.is_empty()
        {
            let raw =
                fs::read_to_string(&path).map_err(|e| format!("read APNs credentials: {e}"))?;
            let cfg: ApnsConfig =
                serde_json::from_str(&raw).map_err(|e| format!("parse APNs credentials: {e}"))?;
            channels.ios = Some(Arc::new(ApnsChannel::new(cfg)?));
        }
        Ok(channels)
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn wakeup_data(wakeup: &Wakeup) -> Value {
    json!({
        "generation": wakeup.generation,
        "roomId": wakeup.room_id,
        "seq": wakeup.seq.to_string(),
    })
}

// ---------- APNs ES256 (p256) Signer & Sender ----------

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApnsConfig {
    pub team_id: String,
    pub key_id: String,
    pub topic: String,
    pub private_key: String,
    pub sandbox: bool,
    #[serde(default)]
    pub endpoint_override: Option<String>,
}

/// Pure ES256 JWT signer for Apple Push Notification service (APNs).
#[derive(Clone)]
pub struct ApnsSigner {
    team_id: String,
    key_id: String,
    key: P256SigningKey,
}

impl ApnsSigner {
    pub fn new(team_id: String, key_id: String, private_key_pem: &str) -> Result<Self, String> {
        if team_id.is_empty()
            || !team_id
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        {
            return Err("invalid APNs teamId".into());
        }
        if key_id.is_empty()
            || !key_id
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        {
            return Err("invalid APNs keyId".into());
        }
        let key = P256SigningKey::from_pkcs8_pem(private_key_pem)
            .map_err(|e| format!("invalid APNs PKCS#8 private key: {e}"))?;
        Ok(Self {
            team_id,
            key_id,
            key,
        })
    }

    /// Sign an APNs provider JWT with explicit `iat` Unix timestamp (seconds).
    pub fn sign_at(&self, iat: i64) -> String {
        let header = json!({ "alg": "ES256", "kid": self.key_id }).to_string();
        let claims = json!({ "iss": self.team_id, "iat": iat }).to_string();
        let signing_input = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header.as_bytes()),
            URL_SAFE_NO_PAD.encode(claims.as_bytes())
        );
        let sig: P256Signature = self.key.sign(signing_input.as_bytes());
        format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(sig.to_bytes()))
    }

    pub fn sign_now(&self) -> String {
        self.sign_at(now_secs())
    }
}

struct CachedToken {
    value: Option<(String, i64)>,
}

pub struct ApnsChannel {
    signer: ApnsSigner,
    topic: String,
    base_url: String,
    http: Client,
    cache: AsyncMutex<CachedToken>,
}

impl ApnsChannel {
    pub fn new(config: ApnsConfig) -> Result<Self, String> {
        if config.topic.is_empty()
            || !config
                .topic
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        {
            return Err("invalid APNs topic".into());
        }
        let signer = ApnsSigner::new(config.team_id, config.key_id, &config.private_key)?;
        let base_url = config.endpoint_override.unwrap_or_else(|| {
            if config.sandbox {
                "https://api.sandbox.push.apple.com".to_owned()
            } else {
                "https://api.push.apple.com".to_owned()
            }
        });
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(DELIVERY_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("APNs HTTP client error: {e}"))?;
        Ok(Self {
            signer,
            topic: config.topic,
            base_url,
            http,
            cache: AsyncMutex::new(CachedToken { value: None }),
        })
    }

    async fn token(&self) -> String {
        let mut cache = self.cache.lock().await;
        let now = now_ms();
        if let Some((ref tok, expires)) = cache.value
            && expires > now
        {
            return tok.clone();
        }
        let fresh = self.signer.sign_now();
        cache.value = Some((fresh.clone(), now + TOKEN_TTL_MS));
        fresh
    }

    async fn invalidate(&self) {
        self.cache.lock().await.value = None;
    }
}

impl PushDelivery for ApnsChannel {
    fn deliver(
        &self,
        wakeup: Wakeup,
    ) -> Pin<Box<dyn Future<Output = DeliveryOutcome> + Send + '_>> {
        Box::pin(async move {
            let jwt = self.token().await;
            let url = format!(
                "{}/3/device/{}",
                self.base_url.trim_end_matches('/'),
                wakeup.token
            );
            let alert = if wakeup.locale == "en" {
                "You have a new message."
            } else {
                "你有新的消息，点击查看"
            };
            let mut body = json!({
                "aps": { "alert": alert, "sound": "default" },
            });
            if let (Some(obj), Some(extra)) =
                (body.as_object_mut(), wakeup_data(&wakeup).as_object())
            {
                for (k, v) in extra {
                    obj.insert(k.clone(), v.clone());
                }
            }

            let resp = self
                .http
                .post(&url)
                .header(header::AUTHORIZATION, format!("bearer {jwt}"))
                .header("apns-topic", &self.topic)
                .header("apns-push-type", "alert")
                .header("apns-expiration", (now_secs() + 600).to_string())
                .header("apns-collapse-id", &wakeup.room_id)
                .json(&body)
                .send()
                .await;

            match resp {
                Ok(r) => match r.status().as_u16() {
                    200 => DeliveryOutcome::Sent,
                    410 => DeliveryOutcome::Expired,
                    403 => {
                        self.invalidate().await;
                        DeliveryOutcome::Retry
                    }
                    _ => DeliveryOutcome::Retry,
                },
                Err(_) => DeliveryOutcome::Retry,
            }
        })
    }
}

// ---------- FCM RS256 (rsa) OAuth2 Signer & Sender ----------

#[derive(Clone, Debug, Deserialize)]
pub struct FcmConfig {
    pub project_id: String,
    pub client_email: String,
    pub private_key: String,
    #[serde(default)]
    pub token_endpoint_override: Option<String>,
    #[serde(default)]
    pub api_base_override: Option<String>,
}

/// Pure RS256 JWT assertion signer for Google OAuth2 / Firebase Cloud Messaging (FCM v1).
#[derive(Clone)]
pub struct FcmSigner {
    client_email: String,
    audience: String,
    key: RsaSigningKey<RsaSha256>,
}

impl FcmSigner {
    pub fn new(
        client_email: String,
        audience: String,
        private_key_pem: &str,
    ) -> Result<Self, String> {
        if !client_email.contains('@') || client_email.trim().is_empty() {
            return Err("invalid FCM client_email".into());
        }
        let rsa_key = RsaPrivateKey::from_pkcs8_pem(private_key_pem)
            .map_err(|e| format!("invalid FCM PKCS#8 RSA key: {e}"))?;
        let key = RsaSigningKey::<RsaSha256>::new(rsa_key);
        Ok(Self {
            client_email,
            audience,
            key,
        })
    }

    /// Sign an OAuth2 JWT bearer assertion with explicit `iat` Unix timestamp (seconds).
    pub fn sign_assertion_at(&self, iat: i64) -> String {
        let header = json!({ "alg": "RS256", "typ": "JWT" }).to_string();
        let claims = json!({
            "iss": self.client_email,
            "scope": "https://www.googleapis.com/auth/firebase.messaging",
            "aud": self.audience,
            "iat": iat,
            "exp": iat + 3600,
        })
        .to_string();
        let signing_input = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header.as_bytes()),
            URL_SAFE_NO_PAD.encode(claims.as_bytes())
        );
        let sig = self.key.sign(signing_input.as_bytes());
        format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(sig.to_bytes()))
    }

    pub fn sign_assertion_now(&self) -> String {
        self.sign_assertion_at(now_secs())
    }
}

pub struct FcmChannel {
    signer: FcmSigner,
    token_endpoint: String,
    send_url: String,
    http: Client,
    cache: AsyncMutex<CachedToken>,
}

impl FcmChannel {
    pub fn new(config: FcmConfig) -> Result<Self, String> {
        if config.project_id.is_empty()
            || !config
                .project_id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err("invalid FCM project_id".into());
        }
        let token_endpoint = config
            .token_endpoint_override
            .unwrap_or_else(|| "https://oauth2.googleapis.com/token".to_owned());
        let api_base = config
            .api_base_override
            .unwrap_or_else(|| "https://fcm.googleapis.com".to_owned());
        let send_url = format!(
            "{}/v1/projects/{}/messages:send",
            api_base.trim_end_matches('/'),
            config.project_id
        );
        let signer = FcmSigner::new(
            config.client_email,
            token_endpoint.clone(),
            &config.private_key,
        )?;
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(DELIVERY_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("FCM HTTP client error: {e}"))?;
        Ok(Self {
            signer,
            token_endpoint,
            send_url,
            http,
            cache: AsyncMutex::new(CachedToken { value: None }),
        })
    }

    async fn access_token(&self) -> Result<String, ()> {
        let mut cache = self.cache.lock().await;
        let now = now_ms();
        if let Some((ref tok, expires)) = cache.value
            && expires > now
        {
            return Ok(tok.clone());
        }
        let assertion = self.signer.sign_assertion_now();
        let form = [
            ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
            ("assertion", assertion.as_str()),
        ];
        let resp = self
            .http
            .post(&self.token_endpoint)
            .form(&form)
            .send()
            .await
            .map_err(|_| ())?;
        if !resp.status().is_success() {
            return Err(());
        }
        let json: Value = resp.json().await.map_err(|_| ())?;
        let tok = json["access_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(())?
            .to_owned();
        cache.value = Some((tok.clone(), now + TOKEN_TTL_MS));
        Ok(tok)
    }

    async fn invalidate(&self) {
        self.cache.lock().await.value = None;
    }
}

impl PushDelivery for FcmChannel {
    fn deliver(
        &self,
        wakeup: Wakeup,
    ) -> Pin<Box<dyn Future<Output = DeliveryOutcome> + Send + '_>> {
        Box::pin(async move {
            let Ok(access_token) = self.access_token().await else {
                return DeliveryOutcome::Retry;
            };
            let payload = json!({
                "message": {
                    "token": wakeup.token,
                    "data": wakeup_data(&wakeup),
                    "android": { "priority": "HIGH", "ttl": "600s" },
                }
            });
            let resp = self
                .http
                .post(&self.send_url)
                .header(header::AUTHORIZATION, format!("Bearer {access_token}"))
                .json(&payload)
                .send()
                .await;
            let Ok(resp) = resp else {
                return DeliveryOutcome::Retry;
            };
            if resp.status().is_success() {
                return DeliveryOutcome::Sent;
            }
            if resp.status() == StatusCode::UNAUTHORIZED {
                self.invalidate().await;
            }
            let body: Option<Value> = resp.json().await.ok();
            let unregistered = body
                .as_ref()
                .and_then(|v| v.pointer("/error/details"))
                .and_then(Value::as_array)
                .is_some_and(|details| {
                    details
                        .iter()
                        .any(|d| d.get("errorCode").and_then(Value::as_str) == Some("UNREGISTERED"))
                });
            if unregistered {
                DeliveryOutcome::Expired
            } else {
                DeliveryOutcome::Retry
            }
        })
    }
}

// ---------- HTTP Registration & Deletion Routes ----------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PushRegistrationInput {
    platform: PushPlatform,
    token: String,
    generation: String,
    locale: String,
}

fn valid_push_token(token: &str) -> bool {
    (32..=4096).contains(&token.len())
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'-'))
}

fn valid_ios_token(token: &str) -> bool {
    (32..=512).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_hexdigit())
}

async fn put_push(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
    Extension(channels): Extension<Arc<PushChannels>>,
    body: Bytes,
) -> Result<StatusCode, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(UNAUTHORIZED);
    }
    const BAD: ApiError = ApiError(StatusCode::BAD_REQUEST, "该设备暂时无法登记通知");
    let input: PushRegistrationInput = serde_json::from_slice(&body).map_err(|_| BAD)?;
    if !channels.has(input.platform)
        || !valid_push_token(&input.token)
        || Uuid::parse_str(&input.generation).is_err()
        || !matches!(input.locale.as_str(), "zh-CN" | "en")
    {
        return Err(BAD);
    }
    if input.platform == PushPlatform::Ios && !valid_ios_token(&input.token) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "设备通知标识无效"));
    }

    let platform = input.platform.as_str().to_owned();
    let token = input.token;
    let generation = input.generation;
    let locale = input.locale;
    let reg_id = Uuid::new_v4().to_string();

    spawn_blocking(move || -> Result<(), ApiError> {
        let mut db = state.write_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let active = tx
            .prepare_cached(
                "SELECT 1 FROM auth_session WHERE id=? AND userId=? AND julianday(expiresAt)>julianday('now')",
            )?
            .exists([&session.session_id, &session.user_id])?;
        if !active {
            return Err(UNAUTHORIZED);
        }
        tx.execute(
            "DELETE FROM mobile_push_targets
             WHERE (platform=?1 AND token=?2 AND sessionId<>?3)
                OR (sessionId=?3 AND generation<>?4)",
            params![&platform, &token, &session.session_id, &generation],
        )?;
        tx.execute(
            "INSERT INTO mobile_push_targets(sessionId, registrationId, platform, token, generation, locale)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(sessionId) DO UPDATE SET
               platform=excluded.platform,
               token=excluded.token,
               generation=excluded.generation,
               locale=excluded.locale",
            params![
                &session.session_id,
                &reg_id,
                &platform,
                &token,
                &generation,
                &locale
            ],
        )?;
        tx.commit()?;
        Ok(())
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;

    Ok(StatusCode::NO_CONTENT)
}

async fn delete_push(
    State(state): State<Snapshot>,
    user: User,
    session: Option<Extension<AuthSession>>,
) -> Result<StatusCode, ApiError> {
    let Extension(session) = session.ok_or(UNAUTHORIZED)?;
    if state.instance_id != session.instance_id || user.id != session.user_id {
        return Err(UNAUTHORIZED);
    }
    spawn_blocking(move || -> Result<(), ApiError> {
        let db = state.write_connection()?;
        db.execute(
            "DELETE FROM mobile_push_targets WHERE sessionId=?",
            [&session.session_id],
        )?;
        Ok(())
    })
    .await
    .map_err(|_| INTERNAL_ERROR)??;
    Ok(StatusCode::NO_CONTENT)
}

/// Build the `/api/mobile/push` router. Returns an empty router when no channels are enabled,
/// matching `mountMobilePush()` in `packages/auth/mobile-push.ts`.
#[allow(private_interfaces)]
pub fn router(channels: PushChannels) -> Router<Snapshot> {
    if channels.is_empty() {
        return Router::new();
    }
    Router::new()
        .route(
            "/api/mobile/push",
            put(put_push).layer(DefaultBodyLimit::max(8192)),
        )
        .route("/api/mobile/push", delete(delete_push))
        .layer(Extension(Arc::new(channels)))
}

// ---------- Background Queue Drainer ----------

#[derive(Clone)]
struct PendingItem {
    registration_id: String,
    room_id: String,
    seq: i64,
    attempts: i64,
    platform: PushPlatform,
    token: String,
    locale: String,
    generation: String,
    allowed: bool,
}

/// Drains `mobile_push_pending` (populated by the permanent SQLite triggers from `migrations.rs`).
#[derive(Clone)]
pub struct PushDrainer {
    state: Snapshot,
    channels: Arc<PushChannels>,
}

impl PushDrainer {
    #[allow(private_interfaces)]
    pub fn new(state: Snapshot, channels: PushChannels) -> Self {
        Self {
            state,
            channels: Arc::new(channels),
        }
    }

    /// Drain one batch of up to 16 due push wakeups. Returns the number of items processed.
    #[allow(private_interfaces)]
    pub async fn flush_once(&self) -> Result<usize, ApiError> {
        let now = now_ms();
        let state_read = self.state.clone();
        let batch = spawn_blocking(move || -> Result<Vec<PendingItem>, ApiError> {
            let db = state_read.read_connection()?;
            let mut stmt = db.prepare_cached(
                "SELECT p.registrationId, p.roomId, p.seq, p.attempts,
                        t.platform, t.token, t.locale, t.generation,
                        (p.expires > ?1 AND julianday(s.expiresAt) > julianday('now') AND EXISTS (
                            SELECT 1 FROM chat_members m JOIN chat_rooms r ON r.id = m.roomId
                            WHERE m.roomId = p.roomId AND m.participantId = s.userId AND m.endSeq IS NULL
                              AND r.closed = 0 AND r.kind <> 'ops' AND m.startSeq <= p.seq AND m.readSeq < p.seq
                        )) AS allowed
                 FROM mobile_push_pending p
                 JOIN mobile_push_targets t ON t.registrationId = p.registrationId
                 JOIN auth_session s ON s.id = t.sessionId
                 WHERE p.due <= ?1
                 ORDER BY p.due
                 LIMIT 16",
            )?;
            let rows = stmt
                .query_map([now], |row| {
                    let platform_str: String = row.get(4)?;
                    let platform = match platform_str.as_str() {
                        "ios" => PushPlatform::Ios,
                        _ => PushPlatform::Android,
                    };
                    Ok(PendingItem {
                        registration_id: row.get(0)?,
                        room_id: row.get(1)?,
                        seq: row.get(2)?,
                        attempts: row.get(3)?,
                        platform,
                        token: row.get(5)?,
                        locale: row.get(6)?,
                        generation: row.get(7)?,
                        allowed: row.get::<_, i64>(8)? != 0,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
        .await
        .map_err(|_| INTERNAL_ERROR)??;

        let count = batch.len();
        let mut handles = Vec::with_capacity(count);
        for item in batch {
            let channels = self.channels.clone();
            let state = self.state.clone();
            handles.push(tokio::spawn(async move {
                deliver_item(state, channels, item).await;
            }));
        }
        for handle in handles {
            let _ = handle.await;
        }
        Ok(count)
    }

    /// Spawn the background drain loop until `shutdown` signals `true`.
    pub fn spawn(self, mut shutdown: watch::Receiver<bool>) -> JoinHandle<()> {
        tokio::spawn(async move {
            loop {
                if *shutdown.borrow() {
                    return;
                }
                if self.flush_once().await.is_err() {
                    eprintln!("手机通知队列暂时无法处理");
                }
                tokio::select! {
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            return;
                        }
                    }
                    _ = sleep(DRAIN_INTERVAL) => {}
                }
            }
        })
    }
}

async fn deliver_item(state: Snapshot, channels: Arc<PushChannels>, item: PendingItem) {
    let outcome = if item.allowed {
        if let Some(channel) = channels.get(item.platform) {
            let wakeup = Wakeup {
                platform: item.platform,
                token: item.token.clone(),
                generation: item.generation.clone(),
                locale: item.locale.clone(),
                room_id: item.room_id.clone(),
                seq: item.seq,
            };
            timeout(DELIVERY_TIMEOUT, channel.deliver(wakeup))
                .await
                .unwrap_or(DeliveryOutcome::Retry)
        } else {
            DeliveryOutcome::Sent
        }
    } else {
        DeliveryOutcome::Sent
    };

    let _ = spawn_blocking(move || -> Result<(), ApiError> {
        let db = state.write_connection()?;
        match outcome {
            DeliveryOutcome::Expired => {
                db.execute(
                    "DELETE FROM mobile_push_targets WHERE registrationId=?1 AND token=?2 AND generation=?3",
                    params![item.registration_id, item.token, item.generation],
                )?;
            }
            DeliveryOutcome::Retry if item.attempts < MAX_ATTEMPTS => {
                let backoff = 2000i64.saturating_mul(1i64 << (item.attempts.clamp(0, 20) as u32));
                db.execute(
                    "UPDATE mobile_push_pending SET attempts=attempts+1, due=?1
                     WHERE registrationId=?2 AND roomId=?3 AND seq=?4",
                    params![now_ms() + backoff, item.registration_id, item.room_id, item.seq],
                )?;
            }
            _ => {
                db.execute(
                    "DELETE FROM mobile_push_pending WHERE registrationId=?1 AND roomId=?2 AND seq=?3",
                    params![item.registration_id, item.room_id, item.seq],
                )?;
            }
        }
        Ok(())
    })
    .await;
}
