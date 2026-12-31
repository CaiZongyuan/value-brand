use axum::http::{
    HeaderMap, HeaderValue,
    header::{AUTHORIZATION, COOKIE, SET_COOKIE},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use hmac::{Hmac, KeyInit, Mac};
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use unicode_normalization::UnicodeNormalization;

use super::{ApiError, UNAVAILABLE};

// @better-auth/utils 0.5.3 password.node.mjs passes the ASCII hex salt to scrypt.
fn derive_key(salt: &str, password: &str) -> Result<String, ApiError> {
    let params = scrypt::Params::new(14, 16, 1).map_err(|_| UNAVAILABLE)?;
    let mut derived = [0; 64];
    let normalized: String = password.nfkc().collect();
    scrypt::scrypt(
        normalized.as_bytes(),
        salt.as_bytes(),
        &params,
        &mut derived,
    )
    .map_err(|_| UNAVAILABLE)?;
    Ok(hex::encode(derived))
}

pub(crate) fn hash_password(password: &str) -> Result<String, ApiError> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| UNAVAILABLE)?;
    let salt = hex::encode(bytes);
    let key = derive_key(&salt, password)?;
    Ok(format!("{salt}:{key}"))
}

// Run the same KDF for unknown accounts, and never take cost parameters from the DB.
pub(crate) fn verify_password(stored: Option<&str>, password: &str) -> Result<bool, ApiError> {
    let parsed = stored
        .and_then(|hash| hash.split_once(':'))
        .filter(|(salt, key)| {
            salt.len() == 32 && salt.bytes().all(|b| b.is_ascii_hexdigit()) && key.len() == 128
        });
    let (salt, key) = parsed.unwrap_or(("00000000000000000000000000000000", ""));
    let derived = derive_key(salt, password)?;
    Ok(bool::from(derived.as_bytes().ct_eq(key.as_bytes())))
}

pub(super) fn new_token() -> Result<String, ApiError> {
    let mut bytes = [0; 24];
    getrandom::fill(&mut bytes).map_err(|_| UNAVAILABLE)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub(super) struct Cookies {
    signer: Hmac<Sha256>,
    prefix: &'static str,
    secure: bool,
}

impl Cookies {
    pub fn new(secret: &str, secure: bool) -> Result<Self, &'static str> {
        Ok(Self {
            signer: Hmac::new_from_slice(secret.as_bytes()).map_err(|_| "invalid auth secret")?,
            prefix: if secure {
                "__Secure-better-auth."
            } else {
                "better-auth."
            },
            secure,
        })
    }

    // better-call 1.4.6 signs the unescaped value and uses padded standard Base64.
    fn sign(&self, value: &str) -> String {
        let mut mac = self.signer.clone();
        mac.update(value.as_bytes());
        let signature = STANDARD.encode(mac.finalize().into_bytes());
        format!(
            "{value}.{}",
            utf8_percent_encode(&signature, NON_ALPHANUMERIC)
        )
    }

    fn verify(&self, encoded: &str) -> Option<String> {
        let decoded = percent_decode_str(encoded).decode_utf8().ok()?;
        let (value, signature) = decoded.split_once('.')?;
        let mut mac = self.signer.clone();
        mac.update(value.as_bytes());
        mac.verify_slice(&STANDARD.decode(signature).ok()?).ok()?;
        Some(value.to_owned())
    }

    fn cookie<'a>(&self, headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
        let mut found = None;
        for header in headers.get_all(COOKIE) {
            for part in header.to_str().ok()?.split(';') {
                let Some((key, value)) = part.trim().split_once('=') else {
                    continue;
                };
                if key.strip_prefix(self.prefix) == Some(name) {
                    if found.is_some() {
                        return None;
                    }
                    found = Some(value);
                }
            }
        }
        found
    }

    pub fn token(&self, headers: &HeaderMap) -> Option<String> {
        // Any Authorization header takes precedence, including malformed or stale credentials.
        if let Some(header) = headers.get(AUTHORIZATION) {
            if headers.get_all(AUTHORIZATION).iter().count() != 1 {
                return None;
            }
            let (scheme, value) = header.to_str().ok()?.split_once(' ')?;
            let value = value.trim();
            if !scheme.eq_ignore_ascii_case("Bearer") || value.is_empty() {
                return None;
            }
            return if value.contains('.') {
                self.verify(value)
            } else {
                Some(value.to_owned())
            };
        }
        self.verify(self.cookie(headers, "session_token")?)
    }

    pub fn temporary(&self, headers: &HeaderMap) -> bool {
        !headers.contains_key(AUTHORIZATION)
            && self
                .cookie(headers, "dont_remember")
                .and_then(|value| self.verify(value))
                .as_deref()
                == Some("true")
    }

    pub fn should_clear(&self, headers: &HeaderMap, revoked: Option<&str>) -> bool {
        if !headers.contains_key(AUTHORIZATION) || !headers.contains_key(COOKIE) {
            return true;
        }
        self.cookie(headers, "session_token")
            .is_some_and(|cookie| revoked.is_some() && self.verify(cookie).as_deref() == revoked)
    }

    fn set(&self, headers: &mut HeaderMap, name: &str, value: &str, age: Option<u32>) {
        let mut cookie = format!(
            "{}{name}={value}; Path=/; HttpOnly; SameSite=Lax",
            self.prefix
        );
        if let Some(age) = age {
            cookie.push_str(&format!("; Max-Age={age}"));
        }
        if self.secure {
            cookie.push_str("; Secure");
        }
        let mut header = HeaderValue::from_str(&cookie).expect("encoded cookie is ASCII");
        header.set_sensitive(true);
        headers.append(SET_COOKIE, header);
    }

    pub fn issue(&self, headers: &mut HeaderMap, token: &str, remember: bool) {
        self.set(
            headers,
            "session_token",
            &self.sign(token),
            remember.then_some(604800),
        );
        if !remember {
            self.set(headers, "dont_remember", &self.sign("true"), None);
        }
    }

    pub fn remember(&self, headers: &mut HeaderMap) {
        self.set(headers, "dont_remember", "", Some(0));
    }

    pub fn clear(&self, headers: &mut HeaderMap) {
        for name in ["session_token", "session_data", "dont_remember"] {
            self.set(headers, name, "", Some(0));
        }
    }
}
