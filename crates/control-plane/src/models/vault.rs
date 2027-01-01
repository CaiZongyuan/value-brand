//! AES-256-GCM credential vault with 1:1 wire-format parity to:
//! - `packages/model-gateway/channels.ts` (`model-channels.key`)
//! - `packages/new-api/secrets.ts` (`NEW_API_ENCRYPTION_KEY` + rotation key)
//!
//! Wire format for both: `12-byte IV || ciphertext || 16-byte GCM auth tag`.
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
};

use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, Payload},
};
use serde::{Deserialize, Serialize};

pub const KEY_LEN: usize = 32;
pub const IV_LEN: usize = 12;
pub const TAG_LEN: usize = 16;
pub const MIN_CIPHERTEXT_LEN: usize = IV_LEN + TAG_LEN;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VaultError {
    MissingDataDir,
    InvalidKeyLength,
    InvalidHexKey,
    Io(String),
    CryptoFailed,
    InvalidUtf8,
    InvalidJson,
}

impl std::fmt::Display for VaultError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingDataDir => write!(f, "missing instance data directory"),
            Self::InvalidKeyLength => write!(f, "vault key must be exactly 32 bytes"),
            Self::InvalidHexKey => write!(f, "vault hex key must be 64 hex characters"),
            Self::Io(msg) => write!(f, "vault I/O error: {msg}"),
            Self::CryptoFailed => write!(f, "vault encryption/decryption failed"),
            Self::InvalidUtf8 => write!(f, "decrypted credential is not valid UTF-8"),
            Self::InvalidJson => write!(f, "decrypted vault payload is not valid JSON"),
        }
    }
}

impl std::error::Error for VaultError {}

fn random_bytes<const N: usize>() -> Result<[u8; N], VaultError> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).map_err(|_| VaultError::CryptoFailed)?;
    Ok(buf)
}

/// Low-level AES-256-GCM seal returning `iv (12) || ciphertext || tag (16)`.
pub fn seal_raw(key: &[u8], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, VaultError> {
    if key.len() != KEY_LEN {
        return Err(VaultError::InvalidKeyLength);
    }
    let iv = random_bytes::<IV_LEN>()?;
    seal_raw_with_iv(key, &iv, aad, plaintext)
}

/// Deterministic-IV seal (used internally and in cross-implementation parity tests).
pub fn seal_raw_with_iv(
    key: &[u8],
    iv: &[u8; IV_LEN],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, VaultError> {
    if key.len() != KEY_LEN {
        return Err(VaultError::InvalidKeyLength);
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| VaultError::InvalidKeyLength)?;
    let nonce = Nonce::from(*iv);
    let mut ct_and_tag = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| VaultError::CryptoFailed)?;
    let mut out = Vec::with_capacity(IV_LEN + ct_and_tag.len());
    out.extend_from_slice(iv);
    out.append(&mut ct_and_tag);
    Ok(out)
}

/// Low-level AES-256-GCM open expecting `iv (12) || ciphertext || tag (16)`.
pub fn open_raw(key: &[u8], aad: &[u8], blob: &[u8]) -> Result<Vec<u8>, VaultError> {
    if key.len() != KEY_LEN {
        return Err(VaultError::InvalidKeyLength);
    }
    if blob.len() < MIN_CIPHERTEXT_LEN {
        return Err(VaultError::CryptoFailed);
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| VaultError::InvalidKeyLength)?;
    let iv_arr: [u8; IV_LEN] = blob[..IV_LEN]
        .try_into()
        .map_err(|_| VaultError::CryptoFailed)?;
    let nonce = Nonce::from(iv_arr);
    cipher
        .decrypt(
            &nonce,
            Payload {
                msg: &blob[IV_LEN..],
                aad,
            },
        )
        .map_err(|_| VaultError::CryptoFailed)
}

// ============================================================================
// Direct Model Channels Vault (`model-channels.key`)
// Matches `packages/model-gateway/channels.ts` byte-for-byte.
// ============================================================================

/// Read (and optionally create with `0o600` permissions) `<dir>/model-channels.key`.
pub fn load_or_create_channel_key(
    dir: Option<&Path>,
    create: bool,
) -> Result<[u8; KEY_LEN], VaultError> {
    let dir = dir.ok_or(VaultError::MissingDataDir)?;
    let file = dir.join("model-channels.key");
    if create && !file.exists() {
        fs::create_dir_all(dir).map_err(|e| VaultError::Io(e.to_string()))?;
        let key = random_bytes::<KEY_LEN>()?;
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&file) {
            Ok(mut handle) => {
                handle
                    .write_all(&key)
                    .map_err(|e| VaultError::Io(e.to_string()))?;
                handle
                    .sync_all()
                    .map_err(|e| VaultError::Io(e.to_string()))?;
                return Ok(key);
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                // Another writer created it concurrently; fall through and read it.
            }
            Err(err) => return Err(VaultError::Io(err.to_string())),
        }
    }
    let bytes = fs::read(&file).map_err(|e| VaultError::Io(e.to_string()))?;
    if bytes.len() != KEY_LEN {
        return Err(VaultError::InvalidKeyLength);
    }
    let mut key = [0u8; KEY_LEN];
    key.copy_from_slice(&bytes);
    Ok(key)
}

/// Exact AAD for direct channels: `Buffer.from(JSON.stringify([id, api, baseUrl]))`.
pub fn direct_channel_aad(id: &str, api: &str, base_url: &str) -> Vec<u8> {
    serde_json::to_vec(&[id, api, base_url]).expect("string array serialization never fails")
}

/// Encrypt a direct channel API key matching `seal()` in `packages/model-gateway/channels.ts`.
pub fn seal_direct_credential(
    key: &[u8; KEY_LEN],
    id: &str,
    api: &str,
    base_url: &str,
    credential: &str,
) -> Result<Vec<u8>, VaultError> {
    let aad = direct_channel_aad(id, api, base_url);
    seal_raw(key, &aad, credential.as_bytes())
}

/// Decrypt a direct channel API key matching `open()` in `packages/model-gateway/channels.ts`.
pub fn open_direct_credential(
    key: &[u8; KEY_LEN],
    id: &str,
    api: &str,
    base_url: &str,
    blob: &[u8],
) -> Result<String, VaultError> {
    let aad = direct_channel_aad(id, api, base_url);
    let plain = open_raw(key, &aad, blob)?;
    String::from_utf8(plain).map_err(|_| VaultError::InvalidUtf8)
}

// ============================================================================
// New API Shadow Account Secrets Vault (`NEW_API_ENCRYPTION_KEY`)
// Matches `packages/new-api/secrets.ts` byte-for-byte.
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewApiSecrets {
    pub password: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
}

/// Parse a 64-character hex string into a 32-byte AES-256 key.
pub fn parse_hex_key(raw: &str) -> Result<[u8; KEY_LEN], VaultError> {
    if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(VaultError::InvalidHexKey);
    }
    let decoded = hex::decode(raw).map_err(|_| VaultError::InvalidHexKey)?;
    let mut key = [0u8; KEY_LEN];
    key.copy_from_slice(&decoded);
    Ok(key)
}

/// Exact AAD for New API account secrets: `Buffer.from(JSON.stringify([origin, subject, username]))`.
pub fn new_api_aad(origin: &str, subject: &str, username: &str) -> Vec<u8> {
    serde_json::to_vec(&[origin, subject, username])
        .expect("string array serialization never fails")
}

/// Seal New API shadow account secrets with primary key `keys[0]`.
pub fn seal_new_api_secrets(
    keys: &[[u8; KEY_LEN]],
    origin: &str,
    subject: &str,
    username: &str,
    value: &NewApiSecrets,
) -> Result<Vec<u8>, VaultError> {
    let primary = keys.first().ok_or(VaultError::InvalidKeyLength)?;
    let aad = new_api_aad(origin, subject, username);
    let plaintext = serde_json::to_vec(value).map_err(|_| VaultError::InvalidJson)?;
    seal_raw(primary, &aad, &plaintext)
}

/// Open New API shadow account secrets, trying primary then optional rotation keys.
pub fn open_new_api_secrets(
    keys: &[[u8; KEY_LEN]],
    origin: &str,
    subject: &str,
    username: &str,
    blob: &[u8],
) -> Result<NewApiSecrets, VaultError> {
    let aad = new_api_aad(origin, subject, username);
    for key in keys {
        if let Ok(plain) = open_raw(key, &aad, blob) {
            return serde_json::from_slice(&plain).map_err(|_| VaultError::InvalidJson);
        }
    }
    Err(VaultError::CryptoFailed)
}
