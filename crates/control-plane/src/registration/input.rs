use axum::http::StatusCode;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use uuid::{Uuid, Variant};

use super::{ApiError, GONE, INVALID, MAX_PASSWORD_LENGTH, digest, min_password_length};

const BAD_CODE: ApiError = ApiError(StatusCode::BAD_REQUEST, "请检查邀请码和实例");
const BAD_CLAIM: ApiError = ApiError(StatusCode::BAD_REQUEST, "请检查邀请码、姓名、邮箱和密码");
const BAD_SIGNUP: ApiError = ApiError(StatusCode::BAD_REQUEST, "请检查实例、姓名、邮箱和密码");

// Serde also accepts positional arrays for structs. All registration bodies are strict objects.
fn object<T: DeserializeOwned>(body: &[u8]) -> Option<T> {
    let value: Value = serde_json::from_slice(body).ok()?;
    if !value.is_object() {
        return None;
    }
    serde_json::from_value(value).ok()
}

fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

// z.uuid() keeps the original spelling, which is also an input to the invitation HMAC.
fn valid_id(value: &str) -> bool {
    value.len() == 36
        && Uuid::parse_str(value).is_ok_and(|id| {
            id.is_nil()
                || value == "ffffffff-ffff-ffff-ffff-ffffffffffff"
                || (id.get_variant() == Variant::RFC4122 && (1..=8).contains(&id.get_version_num()))
        })
}

fn valid_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    let Some((host, suffix)) = domain.rsplit_once('.') else {
        return false;
    };
    // Match z.email() in the installed Zod version, including its final local-part character.
    email.len() <= 254
        && !local.ends_with('\'')
        && local.split('.').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_'+-".contains(&c))
        })
        && host.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        && suffix.len() >= 2
        && suffix.bytes().all(|c| c.is_ascii_alphabetic())
}

fn code_hash(value: &str) -> Option<String> {
    let code = trim(value);
    (code.len() == 22
        && code
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
    .then(|| digest(code))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Creation {
    request_id: String,
}

pub(super) fn creation(body: &[u8]) -> Result<String, ApiError> {
    let input: Creation = object(body).ok_or(INVALID)?;
    if !valid_id(&input.request_id) {
        return Err(INVALID);
    }
    Ok(input.request_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    instance_id: String,
    mode: String,
    version: f64,
}

pub(super) fn change(body: &[u8], instance: &str) -> Result<(String, i64), ApiError> {
    let input: Change = object(body).ok_or(INVALID)?;
    if input.instance_id != instance
        || !matches!(input.mode.as_str(), "invite" | "open")
        || input.version.fract() != 0.0
        || !(0.0..=9_007_199_254_740_991.0).contains(&input.version)
    {
        return Err(INVALID);
    }
    Ok((input.mode, input.version as i64))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Verification {
    instance_id: String,
    code: String,
}

pub(super) fn verification(body: &[u8], instance: &str) -> Result<String, ApiError> {
    let input: Verification = object(body).ok_or(BAD_CODE)?;
    let hash = code_hash(&input.code).ok_or(BAD_CODE)?;
    if input.instance_id != instance {
        return Err(GONE);
    }
    Ok(hash)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Signup {
    pub request_id: String,
    pub instance_id: String,
    pub name: String,
    pub email: String,
    pub password: String,
}

impl Signup {
    fn validate(mut self, instance: &str, invited: bool) -> Result<Self, ApiError> {
        self.name = trim(&self.name).to_owned();
        self.email = trim(&self.email).to_lowercase();
        if !valid_id(&self.request_id)
            || !valid_email(&self.email)
            || !(1..=80).contains(&self.name.encode_utf16().count())
            || !(min_password_length()..=MAX_PASSWORD_LENGTH)
                .contains(&self.password.encode_utf16().count())
        {
            return Err(if invited { BAD_CLAIM } else { BAD_SIGNUP });
        }
        if self.instance_id != instance {
            return Err(if invited { GONE } else { BAD_SIGNUP });
        }
        Ok(self)
    }

    pub fn open(body: &[u8], instance: &str) -> Result<Self, ApiError> {
        object::<Self>(body)
            .ok_or(BAD_SIGNUP)?
            .validate(instance, false)
    }

    pub fn claim(body: &[u8], instance: &str) -> Result<(Self, String), ApiError> {
        let mut value: Value = serde_json::from_slice(body).map_err(|_| BAD_CLAIM)?;
        let code = value
            .as_object_mut()
            .and_then(|map| map.remove("code"))
            .ok_or(BAD_CLAIM)?;
        let hash = code.as_str().and_then(code_hash).ok_or(BAD_CLAIM)?;
        let signup: Self = serde_json::from_value(value).map_err(|_| BAD_CLAIM)?;
        Ok((signup.validate(instance, true)?, hash))
    }
}
