use std::{
    collections::HashSet,
    fmt::Write,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::http::StatusCode;
use rusqlite::Transaction;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Number, Value, json};
use sha2::{Digest, Sha256};
use uuid::{Uuid, Variant};

use super::{CONFLICT, INVALID, SpaceMutation, content, editable, members};
use crate::{ApiError, INTERNAL_ERROR};

const INVALID_LIST: ApiError = ApiError(StatusCode::BAD_REQUEST, "请检查清单条目和编号");
const INVALID_WIDGET: ApiError = ApiError(StatusCode::BAD_REQUEST, "应用状态字段或层级有误");

// Serde structs also accept positional arrays. The public contract requires objects.
pub(super) fn object<T: DeserializeOwned>(value: Value) -> Result<T, ApiError> {
    if !value.is_object() {
        return Err(INVALID);
    }
    serde_json::from_value(value).map_err(|_| INVALID)
}

fn text(value: &str, limit: usize) -> bool {
    !value.contains('\0')
        && value.encode_utf16().count() <= limit
        && value
            .chars()
            .any(|c| c != '\u{feff}' && (!c.is_whitespace() || c == '\u{85}'))
}

fn uuid(value: &str) -> Result<(), ApiError> {
    // Match z.uuid(), including its nil and max sentinels. Grants remain case-sensitive.
    let id = Uuid::parse_str(value).map_err(|_| INVALID)?;
    if value.len() == 36
        && (id.is_nil()
            || value == "ffffffff-ffff-ffff-ffff-ffffffffffff"
            || (id.get_variant() == Variant::RFC4122 && (1..=8).contains(&id.get_version_num())))
    {
        Ok(())
    } else {
        Err(INVALID)
    }
}

fn request_id(id: String) -> Result<String, ApiError> {
    uuid(&id)?;
    Ok(id.to_ascii_lowercase())
}

fn version(number: Number) -> Result<i64, ApiError> {
    let value = number.as_f64().ok_or(INVALID)?;
    if value.fract() != 0.0 || !(1.0..=9_007_199_254_740_991.0).contains(&value) {
        return Err(INVALID);
    }
    Ok(value as i64)
}

fn fingerprint(fields: impl Serialize) -> Result<String, ApiError> {
    let bytes = serde_json::to_vec(&fields).map_err(|_| INTERNAL_ERROR)?;
    let mut hash = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        write!(hash, "{byte:02x}").map_err(|_| INTERNAL_ERROR)?;
    }
    Ok(hash)
}

// Field order is part of the hashes stored by packages/light-apps/spaces.ts.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Item {
    id: String,
    text: String,
    checked: bool,
}

impl Item {
    fn valid(&self) -> bool {
        text(&self.id, 128) && text(&self.text, 240)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct List {
    items: Vec<Item>,
}

impl List {
    fn parse(value: Value) -> Result<Self, ApiError> {
        let items = value["items"].as_array().ok_or(INVALID_LIST)?;
        if items.len() > 100 || !items.iter().all(Value::is_object) {
            return Err(INVALID_LIST);
        }
        let list: List = object(value).map_err(|_| INVALID_LIST)?;
        let mut ids = HashSet::new();
        if list
            .items
            .iter()
            .any(|item| !item.valid() || !ids.insert(&item.id))
        {
            return Err(INVALID_LIST);
        }
        Ok(list)
    }

    fn encode(&self) -> Result<String, ApiError> {
        if self.items.len() > 100 {
            return Err(INVALID_LIST);
        }
        serde_json::to_string(self).map_err(|_| INTERNAL_ERROR)
    }

    fn update(&mut self, change: Change) -> Result<(), ApiError> {
        match change {
            Change::Add { item } => {
                if self.items.iter().any(|entry| entry.id == item.id) {
                    return Err(CONFLICT);
                }
                self.items.push(item);
            }
            Change::Check { item_id, checked } => self.find(&item_id)?.checked = checked,
            Change::Rename { item_id, text } => self.find(&item_id)?.text = text,
            Change::Remove { item_id } => {
                let index = self
                    .items
                    .iter()
                    .position(|entry| entry.id == item_id)
                    .ok_or(CONFLICT)?;
                self.items.remove(index);
            }
        }
        Ok(())
    }

    fn find(&mut self, id: &str) -> Result<&mut Item, ApiError> {
        self.items
            .iter_mut()
            .find(|entry| entry.id == id)
            .ok_or(CONFLICT)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Change {
    Add { item: Item },
    Check { item_id: String, checked: bool },
    Rename { item_id: String, text: String },
    Remove { item_id: String },
}

impl Change {
    fn parse(value: Value) -> Result<Self, ApiError> {
        if value["op"] == "add" && !value["item"].is_object() {
            return Err(INVALID);
        }
        let change = object(value)?;
        let valid = match &change {
            Self::Add { item } => item.valid(),
            Self::Check { item_id, .. } | Self::Remove { item_id } => text(item_id, 128),
            Self::Rename {
                item_id,
                text: name,
            } => text(item_id, 128) && text(name, 240),
        };
        valid.then_some(change).ok_or(INVALID)
    }
}

// JSON.stringify emits array-index keys first, then other keys in insertion order.
fn array_index(key: &str) -> u32 {
    if key.starts_with('+') || (key.len() > 1 && key.starts_with('0')) {
        return u32::MAX;
    }
    key.parse().unwrap_or(u32::MAX)
}

fn widget_json(value: &Value, depth: usize, out: &mut String) -> Result<(), ApiError> {
    if depth > 32 {
        return Err(INVALID_WIDGET);
    }
    match value {
        Value::Object(fields) => {
            out.push('{');
            let mut fields: Vec<_> = fields.iter().collect();
            fields.sort_by_key(|(key, _)| array_index(key));
            for (index, (key, field)) in fields.into_iter().enumerate() {
                if matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
                    return Err(INVALID_WIDGET);
                }
                if index != 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).map_err(|_| INVALID_WIDGET)?);
                out.push(':');
                widget_json(field, depth + 1, out)?;
            }
            out.push('}');
        }
        Value::Array(entries) => {
            out.push('[');
            for (index, entry) in entries.iter().enumerate() {
                if index != 0 {
                    out.push(',');
                }
                widget_json(entry, depth + 1, out)?;
            }
            out.push(']');
        }
        Value::Number(number) => {
            let value = number
                .as_f64()
                .filter(|n| n.is_finite())
                .ok_or(INVALID_WIDGET)?;
            out.push_str(ryu_js::Buffer::new().format_finite(value));
        }
        _ => out.push_str(&value.to_string()),
    }
    if out.len() > 64 * 1024 {
        return Err(ApiError(
            StatusCode::PAYLOAD_TOO_LARGE,
            "应用状态超过 64 KiB",
        ));
    }
    Ok(())
}

fn encode(kind: &str, state: Value) -> Result<String, ApiError> {
    if !state.is_object() {
        return Err(INVALID);
    }
    match kind {
        "list" => List::parse(state)?.encode(),
        "widget" => {
            let mut encoded = String::new();
            widget_json(&state, 0, &mut encoded)?;
            Ok(encoded)
        }
        _ => Err(CONFLICT),
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Create {
    List {
        request_id: String,
        title: String,
        state: Value,
    },
    Widget {
        request_id: String,
        title: String,
        html: String,
        state: Value,
    },
}

pub(super) fn create(actor: &str, input: Create) -> Result<SpaceMutation, ApiError> {
    let (kind, request, title, html, state) = match input {
        Create::List {
            request_id,
            title,
            state,
        } => ("list", request_id, title, None, state),
        Create::Widget {
            request_id,
            title,
            html,
            state,
        } => ("widget", request_id, title, Some(html), state),
    };
    let request_id = request_id(request)?;
    if !text(&title, 80)
        || html.as_ref().is_some_and(|s| !text(s, usize::MAX))
        || !state.is_object()
    {
        return Err(INVALID);
    }
    let html_bytes = html.as_ref().map_or(0, String::len);
    if html_bytes > 128 * 1024 {
        return Err(ApiError(
            StatusCode::PAYLOAD_TOO_LARGE,
            "应用源码超过 128 KiB",
        ));
    }
    let content = encode(kind, state)?;
    let hash = fingerprint((kind, &title, &html, &content))?;
    let space_id = Uuid::new_v4().to_string();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| INTERNAL_ERROR)?
        .as_millis() as i64;
    let metadata = json!({
        "id": space_id, "ownerId": actor, "requestId": request_id, "kind": kind,
        "title": title, "version": 1, "updatedAt": now, "hash": hash,
    });
    let bytes = (metadata.to_string().len() + content.len() + html_bytes) as i64;
    Ok(SpaceMutation::Create(content::Create {
        space_id,
        request_id,
        kind: kind.into(),
        title,
        html,
        content,
        hash,
        bytes,
        now,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Replace {
    request_id: String,
    version: Number,
    state: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ItemEdit {
    request_id: String,
    version: Number,
    item_grant: String,
    change: Value,
}

pub(super) fn replace(
    tx: &Transaction<'_>,
    actor: &str,
    space_id: String,
    input: Replace,
) -> Result<SpaceMutation, ApiError> {
    let request_id = request_id(input.request_id)?;
    let version = version(input.version)?;
    if !input.state.is_object() {
        return Err(INVALID);
    }
    let kind = editable(tx, actor, &space_id)?.kind;
    let content = encode(&kind, input.state)?;
    let hash = fingerprint((version, &content))?;
    Ok(SpaceMutation::Edit(content::Edit {
        space_id,
        request_id,
        kind,
        version,
        content: Some(content),
        hash,
        item_grant: None,
    }))
}

pub(super) fn item(
    tx: &Transaction<'_>,
    actor: &str,
    space_id: String,
    input: ItemEdit,
) -> Result<SpaceMutation, ApiError> {
    let request_id = request_id(input.request_id)?;
    let version = version(input.version)?;
    let grant = input.item_grant;
    uuid(&grant)?;
    let change = Change::parse(input.change)?;
    let space = editable(tx, actor, &space_id)?;
    if space.kind != "list" {
        return Err(ApiError(StatusCode::BAD_REQUEST, "请选择清单空间"));
    }
    if space.grant != grant {
        return Err(CONFLICT);
    }
    let hash = fingerprint(("item", version, &grant, &change))?;
    // A stale version can still match a receipt. Never reapply a change to a newer list.
    let content = if version == space.version {
        let state = tx
            .prepare_cached("SELECT state FROM light_spaces WHERE id=?")?
            .query_row([&space_id], |row| row.get(0))?;
        let mut list = List::parse(state)?;
        list.update(change)?;
        Some(list.encode()?)
    } else {
        None
    };
    Ok(SpaceMutation::Edit(content::Edit {
        space_id,
        request_id,
        kind: space.kind,
        version,
        content,
        hash,
        item_grant: Some(grant),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Invite {
    request_id: String,
    recipient_id: String,
    role: String,
}

pub(super) fn invite(space_id: String, input: Invite) -> Result<SpaceMutation, ApiError> {
    let request_id = request_id(input.request_id)?;
    let recipient_id = input.recipient_id;
    let role = input.role;
    if !text(&recipient_id, 128) || !matches!(role.as_str(), "viewer" | "editor") {
        return Err(INVALID);
    }
    let invite_id = Uuid::new_v4().to_string();
    let bytes = json!({
        "id": space_id, "requestId": request_id, "inviteId": invite_id,
        "recipientId": recipient_id, "role": role,
    })
    .to_string()
    .len() as i64;
    Ok(SpaceMutation::Invite(members::Invite {
        space_id,
        request_id,
        recipient_id,
        role,
        invite_id,
        bytes,
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Decision {}
