use std::collections::{HashMap, HashSet};

use rusqlite::params;
use serde_json::{Value, json};
use uuid::Uuid;

use super::{PersonalStore, Ref, Source, plans, sha256_hex};
use crate::{
    User,
    social::{DomainError, now_ms},
};

pub(crate) fn contains_secret(text: &str) -> bool {
    const CN: &[&str] = &[
        "密码",
        "密钥",
        "验证码",
        "动态码",
        "口令",
        "凭据",
        "令牌",
        "私钥",
        "助记词",
        "授权码",
        "访问码",
        "校验码",
        "安全码",
    ];
    if CN.iter().any(|kw| text.contains(kw)) {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    for kw in ["password", "passcode", "token", "secret"] {
        if lower.contains(kw) {
            return true;
        }
    }
    if lower.contains("bearer ") || lower.contains("bearer\t") {
        return true;
    }
    for prefix in ["api", "access", "private"] {
        if let Some(pos) = lower.find(prefix) {
            let rest = &lower[pos + prefix.len()..];
            if rest.starts_with("key")
                || rest.starts_with("_key")
                || rest.starts_with("-key")
                || rest.starts_with(" key")
            {
                return true;
            }
        }
    }
    for word in ["otp", "pin"] {
        if has_ascii_word(&lower, word) {
            return true;
        }
    }
    if let Some(pos) = text.find("sk-") {
        let tail = &text[pos + 3..];
        let count = tail
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
            .count();
        if count >= 8 {
            return true;
        }
    }
    if let Some(pos) = text.find("eyJ") {
        let tail = &text[pos..];
        let parts: Vec<&str> = tail
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.'))
            .next()
            .unwrap_or("")
            .split('.')
            .collect();
        if parts.len() == 3 && parts.iter().all(|p| !p.is_empty()) {
            return true;
        }
    }
    false
}

fn has_ascii_word(lower: &str, word: &str) -> bool {
    let bytes = lower.as_bytes();
    let wlen = word.len();
    let mut i = 0;
    while let Some(pos) = lower[i..].find(word) {
        let start = i + pos;
        let end = start + wlen;
        let before_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let after_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        i = start + 1;
    }
    false
}

pub(crate) fn contains_sensitive(text: &str) -> bool {
    const CN: &[&str] = &[
        "健康",
        "医",
        "病",
        "过敏",
        "症",
        "药",
        "孕",
        "手术",
        "血",
        "诊",
        "心理",
        "抑郁",
        "焦虑",
        "失眠",
        "残疾",
        "身高",
        "体重",
        "家庭",
        "家人",
        "亲属",
        "父",
        "母",
        "爸",
        "妈",
        "哥",
        "姐",
        "弟",
        "妹",
        "先生",
        "太太",
        "伴侣",
        "婚",
        "丈夫",
        "妻",
        "老公",
        "老婆",
        "孩子",
        "子女",
        "儿子",
        "女儿",
        "宝宝",
        "资产",
        "财产",
        "收入",
        "工资",
        "年薪",
        "月薪",
        "薪资",
        "存款",
        "存折",
        "余额",
        "房产",
        "投资",
        "负债",
        "贷款",
        "银行",
        "账户",
        "身份证",
        "护照",
        "电话",
        "手机号",
        "地址",
        "住址",
        "住在",
        "宗教",
        "性取向",
    ];
    if CN.iter().any(|kw| text.contains(kw)) {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    const EN: &[&str] = &[
        "health", "allerg", "family", "salary", "income", "bank", "medical", "diagnos", "pregnan",
        "asset",
    ];
    if EN.iter().any(|kw| lower.contains(kw)) {
        return true;
    }
    // 7+ consecutive digits
    let mut digits = 0usize;
    for c in text.chars() {
        if c.is_ascii_digit() {
            digits += 1;
            if digits >= 7 {
                return true;
            }
        } else {
            digits = 0;
        }
    }
    false
}

pub(crate) fn is_temporary(text: &str) -> bool {
    const KEYWORDS: &[&str] = &[
        "这次",
        "本次",
        "这回",
        "今天",
        "明天",
        "后天",
        "今晚",
        "明晚",
        "这周",
        "周一",
        "周二",
        "周三",
        "周四",
        "周五",
        "周六",
        "周日",
        "周天",
        "本周",
        "下周",
        "这个月",
        "本月",
        "暂时",
        "临时",
        "现在想",
        "这两天",
        "最近",
    ];
    if KEYWORDS.iter().any(|kw| text.contains(kw)) {
        return true;
    }
    if let Some(pos) = text.find("张票") {
        let prefix = &text[..pos];
        if let Some(prev) = prefix.chars().next_back()
            && (prev.is_ascii_digit()
                || matches!(
                    prev,
                    '一' | '二' | '三' | '四' | '五' | '六' | '七' | '八' | '九' | '十'
                ))
        {
            return true;
        }
    }
    false
}

fn strip_optional_prefixes<'a>(mut s: &'a str, prefixes: &[&str]) -> &'a str {
    for p in prefixes {
        if let Some(rest) = s.strip_prefix(p) {
            s = rest;
        }
    }
    s
}

pub(crate) fn strip_withdrawal(text: &str) -> Option<&str> {
    let mut s = text;
    if let Some(rest) = s.strip_prefix("请").or_else(|| s.strip_prefix("麻烦")) {
        s = rest;
    }
    if let Some(rest) = s.strip_prefix("你") {
        s = rest;
    }
    if let Some(rest) = s.strip_prefix("帮我") {
        s = rest;
    }
    for verb in ["不要再记住", "删除记忆", "别再记", "忘记", "忘掉"] {
        if let Some(rest) = s.strip_prefix(verb) {
            return Some(rest.trim_start_matches(['，', ',', '：', ':', ' ', '\t']));
        }
    }
    None
}

pub(crate) fn is_withdrawal_request(text: &str) -> bool {
    strip_withdrawal(text.trim()).is_some()
}

pub(crate) fn strip_explicit(text: &str) -> Option<&str> {
    let mut s = text;
    if let Some(rest) = s.strip_prefix("请").or_else(|| s.strip_prefix("麻烦")) {
        s = rest;
    }
    if let Some(rest) = s.strip_prefix("你") {
        s = rest;
    }
    if let Some(rest) = s.strip_prefix("帮我") {
        s = rest;
    }
    for verb in ["请记住", "长期记住", "永久记住", "记住", "记下", "记得"] {
        if let Some(rest) = s.strip_prefix(verb) {
            return Some(rest.trim_start_matches(['，', ',', '：', ':', ' ', '\t']));
        }
    }
    None
}

pub(crate) fn strip_change(text: &str) -> Option<&str> {
    let mut s = text;
    if let Some(rest) = s.strip_prefix("请").or_else(|| s.strip_prefix("麻烦")) {
        s = rest;
    }
    if let Some(rest) = s.strip_prefix("你") {
        s = rest;
    }
    if let Some(rest) = s.strip_prefix("帮我") {
        s = rest;
    }
    for adv in ["以后", "永久", "长期", "今后"] {
        if let Some(rest) = s.strip_prefix(adv) {
            s = rest;
            break;
        }
    }
    if let Some(rest) = s.strip_prefix("把").or_else(|| s.strip_prefix("将")) {
        let mut inner = rest;
        if let Some(r) = inner.strip_prefix("我的") {
            inner = r;
        }
        if let Some(r) = inner.strip_prefix("长期") {
            inner = r;
        }
        if let Some(r) = inner.strip_prefix("偏好") {
            s = r;
        }
    }
    if let Some(rest) = s.strip_prefix("永久") {
        s = rest;
    }
    for verb in [
        "更正为",
        "更正",
        "纠正为",
        "纠正",
        "修改为",
        "修改成",
        "改为",
        "改成",
        "调整为",
        "调整成",
    ] {
        if let Some(rest) = s.strip_prefix(verb) {
            return Some(rest.trim_start_matches(['，', ',', '：', ':', ' ', '\t']));
        }
    }
    None
}

pub(crate) fn strip_correction(text: &str) -> Option<&str> {
    for p in ["从现在起", "以后", "永久", "今后"] {
        if let Some(rest) = text.strip_prefix(p) {
            return Some(rest);
        }
    }
    None
}

pub(crate) fn strip_stable(text: &str) -> Option<&str> {
    if let Some(rest) = text.strip_prefix("我的偏好是") {
        return Some(rest);
    }
    if let Some(rest) = text.strip_prefix("以后") {
        for p in ["帮我", "优先", "都", "请"] {
            if let Some(r) = rest.strip_prefix(p) {
                return Some(r);
            }
        }
    }
    if let Some(mut rest) = text.strip_prefix("我") {
        for adv in [
            "一直", "平时", "通常", "一般", "比较", "特别", "向来", "总是", "更", "很", "最", "都",
        ] {
            if let Some(r) = rest.strip_prefix(adv) {
                rest = r;
                break;
            }
        }
        for verb in [
            "倾向于",
            "不喜欢",
            "喜欢",
            "偏爱",
            "偏好",
            "讨厌",
            "习惯",
            "爱好",
        ] {
            if let Some(r) = rest.strip_prefix(verb) {
                return Some(r);
            }
        }
    }
    None
}

pub(crate) fn preference_phrase(text: &str) -> String {
    let mut s = strip_correction(text).unwrap_or(text);
    if let Some(rest) = strip_stable(s) {
        s = rest;
    }
    s = strip_optional_prefixes(s, &["我的", "我"]);
    for verb in ["都优先", "优先", "喜欢", "偏爱", "偏好"] {
        if let Some(rest) = s.strip_prefix(verb) {
            s = rest;
            break;
        }
    }
    let trimmed = s.trim();
    if trimmed.chars().count() >= 2 {
        trimmed.to_owned()
    } else {
        text.to_owned()
    }
}

pub(crate) fn classify_topic(text: &str) -> &'static str {
    if ["展览", "看展", "美术馆", "画展"]
        .iter()
        .any(|k| text.contains(k))
    {
        return "展览";
    }
    if ["人少", "安静", "清静", "热闹", "拥挤"]
        .iter()
        .any(|k| text.contains(k))
    {
        return "环境";
    }
    if ["上午", "下午", "傍晚", "晚上", "早上", "早场", "晚场"]
        .iter()
        .any(|k| text.contains(k))
    {
        return "时间";
    }
    if ["口味", "吃", "饮食", "辣", "素食"]
        .iter()
        .any(|k| text.contains(k))
    {
        return "饮食";
    }
    "个人偏好"
}

pub(crate) fn withdraw(
    store: &PersonalStore<'_>,
    owner: &str,
    source: &Source,
    phrase: &str,
    through: &Source,
) -> Result<(), DomainError> {
    if let Some(ref msg_id) = source.message_id {
        let key = format!("withdraw:{msg_id}");
        store.once(owner, &key, &Value::Null, || Ok(None))?;
    }
    if phrase.is_empty() {
        return Ok(());
    }
    store
        .db
        .prepare_cached(
            "INSERT INTO personal_entries(owner,kind,id,data) VALUES (?1,'memoryRevision',?1,'1')
             ON CONFLICT(owner,kind,id) DO UPDATE SET data=CAST(data AS INTEGER)+1",
        )?
        .execute([owner])?;
    let char_len = phrase.chars().count();
    if char_len >= 2 {
        let id = sha256_hex(phrase.as_bytes());
        if let Some(prev) = store.get(owner, "withdrawal", &id)? {
            let prev_at = prev["updated"].as_i64().unwrap_or(0);
            let prev_msg = prev["messageId"].as_str();
            if store.later(prev_at, prev_msg, through.at, through.message_id.as_deref())? {
                return Ok(());
            }
        }
        let mut marker = json!({
            "id": id,
            "length": char_len,
            "updated": through.at,
        });
        if let Some(ref mid) = through.message_id {
            marker["messageId"] = json!(mid);
        }
        store.put(owner, "withdrawal", &id, &marker)?;
    }
    Ok(())
}

pub(crate) fn is_phrase_withdrawn(
    store: &PersonalStore<'_>,
    owner: &str,
    text: &str,
    source_at: i64,
    source_msg: Option<&str>,
) -> Result<bool, DomainError> {
    let markers = store.list(owner, "withdrawal")?;
    if markers.is_empty() {
        return Ok(false);
    }
    let newest_at = markers[0]["updated"].as_i64().unwrap_or(0);
    if source_at > newest_at {
        return Ok(false);
    }
    let mut lengths: HashSet<usize> = HashSet::new();
    let mut through: HashMap<String, (i64, Option<String>)> = HashMap::new();
    for m in &markers {
        if let (Some(id), Some(len), Some(updated)) = (
            m["id"].as_str(),
            m["length"].as_u64(),
            m["updated"].as_i64(),
        ) {
            lengths.insert(len as usize);
            through.insert(
                id.to_owned(),
                (updated, m["messageId"].as_str().map(str::to_owned)),
            );
        }
    }
    let chars: Vec<char> = text.chars().collect();
    for size in lengths {
        if size == 0 || size > chars.len() {
            continue;
        }
        for i in 0..=chars.len() - size {
            let sub: String = chars[i..i + size].iter().collect();
            let hash = sha256_hex(sub.as_bytes());
            if let Some((m_at, m_msg)) = through.get(&hash)
                && !store.later(source_at, source_msg, *m_at, m_msg.as_deref())?
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

pub(crate) fn withdrawn(
    store: &PersonalStore<'_>,
    owner: &str,
    source: &Source,
    phrase: &str,
) -> Result<bool, DomainError> {
    if is_phrase_withdrawn(
        store,
        owner,
        phrase,
        source.at,
        source.message_id.as_deref(),
    )? {
        return Ok(true);
    }
    if let Some(ref mid) = source.message_id {
        let key = format!("withdraw:{mid}");
        return Ok(store
            .db
            .prepare_cached("SELECT 1 FROM personal_requests WHERE owner=?1 AND request=?2")?
            .exists([owner, &key])?);
    }
    Ok(false)
}

pub(crate) fn clear_suggestions(
    store: &PersonalStore<'_>,
    owner: &str,
    through: &Source,
    phrase: &str,
    memory: Option<&Value>,
) -> Result<(), DomainError> {
    let mem_source: Source = memory
        .and_then(|m| serde_json::from_value(m["source"].clone()).ok())
        .unwrap_or_else(|| through.clone());
    withdraw(store, owner, &mem_source, phrase, through)?;
    let cards = store.list(owner, "card")?;
    for card in cards {
        if card["kind"].as_str() != Some("memory") {
            continue;
        }
        let card_text = card["text"].as_str().unwrap_or("");
        let linked = memory.is_some_and(|m| {
            card["previous"]["id"].as_str() == m["id"].as_str()
                || card_text == m["text"].as_str().unwrap_or("")
        });
        let card_source: Source =
            serde_json::from_value(card["source"].clone()).unwrap_or_else(|_| through.clone());
        if !linked
            && (!card_text.contains(phrase)
                || store.later(
                    card_source.at,
                    card_source.message_id.as_deref(),
                    through.at,
                    through.message_id.as_deref(),
                )?)
        {
            continue;
        }
        if card_source.message_id != through.message_id {
            withdraw(store, owner, &card_source, "", &card_source)?;
        }
        if let Some(cid) = card["id"].as_str() {
            store.remove(owner, "card", cid)?;
        }
    }
    Ok(())
}

pub(crate) fn forget_memory(
    store: &PersonalStore<'_>,
    owner: &str,
    memory: &Value,
    source: &Source,
    phrase: Option<&str>,
) -> Result<Ref, DomainError> {
    let mem_id = memory["id"].as_str().unwrap_or_default().to_owned();
    let mem_ver = memory["version"].as_i64().unwrap_or(1);
    let mem_text = memory["text"].as_str().unwrap_or_default();
    let p = phrase
        .map(str::to_owned)
        .unwrap_or_else(|| preference_phrase(mem_text));
    plans::invalidate_linked(
        store,
        owner,
        "memoryId",
        &mem_id,
        "关联记忆已删除，请补充任务条件",
    )?;
    clear_suggestions(store, owner, source, &p, Some(memory))?;
    store.remove(owner, "memory", &mem_id)?;
    Ok(Ref {
        id: mem_id,
        version: mem_ver,
    })
}

pub(crate) fn remember_memory(
    store: &PersonalStore<'_>,
    owner: &str,
    source: &Source,
    text: &str,
    previous: Option<&Ref>,
    confirmed: bool,
) -> Result<Ref, DomainError> {
    if contains_secret(text) {
        return Err(DomainError::bad_request("请移除密码、验证码和访问凭据"));
    }
    let old = match previous {
        Some(prev) => Some(store.require(owner, "memory", &prev.id, Some(prev.version))?),
        None => None,
    };
    let memories = store.list(owner, "memory")?;
    if previous.is_none()
        && let Some(dup) = memories.iter().find(|m| m["text"].as_str() == Some(text))
    {
        return Ok(Ref {
            id: dup["id"].as_str().unwrap_or_default().to_owned(),
            version: dup["version"].as_i64().unwrap_or(1),
        });
    }
    let old_sensitive = old
        .as_ref()
        .and_then(|o| o["text"].as_str())
        .is_some_and(contains_sensitive);
    if !confirmed && (contains_sensitive(text) || old_sensitive) {
        let mut proposal = json!({ "kind": "memory", "text": text });
        if let Some(prev) = previous {
            proposal["previous"] = json!(prev);
        }
        return plans::propose_card(store, owner, source, proposal);
    }
    if let Some(ref o) = old {
        let old_id = o["id"].as_str().unwrap_or_default();
        let old_text = o["text"].as_str().unwrap_or_default();
        clear_suggestions(store, owner, source, &preference_phrase(old_text), Some(o))?;
        plans::invalidate_linked(
            store,
            owner,
            "memoryId",
            old_id,
            "关联记忆已更正，请确认后恢复",
        )?;
    }
    let (id, version) = match old {
        Some(ref o) => (
            o["id"].as_str().unwrap_or_default().to_owned(),
            o["version"].as_i64().unwrap_or(1) + 1,
        ),
        None => (Uuid::new_v4().to_string(), 1),
    };
    let memory = json!({
        "id": id,
        "version": version,
        "updated": now_ms(),
        "source": source,
        "text": text,
        "topic": classify_topic(text),
    });
    store.put(owner, "memory", &id, &memory)?;
    Ok(Ref { id, version })
}

#[derive(Clone, Debug)]
pub(crate) struct SourceMessage {
    pub id: String,
    pub conversation_id: String,
    pub created_at: i64,
    pub text: String,
}

/// Extract memory creation, correction, or explicit withdrawal from a private chat message.
/// Honors withdrawal markers (`MEM-01`) and works without any model call (`MEM-02`).
pub(crate) fn extract_from_message(
    store: &PersonalStore<'_>,
    user: &User,
    message: &SourceMessage,
    completed: bool,
    memory_enabled: bool,
) -> Result<Option<Ref>, DomainError> {
    let raw = message.text.trim();
    let owner = &user.id;
    let remove = strip_withdrawal(raw).is_some();
    let editing = strip_change(raw).is_some();
    let correcting = editing || strip_correction(raw).is_some();
    let deliberate = strip_explicit(raw).is_some()
        || (editing
            && ["以后", "永久", "长期", "今后", "偏好"]
                .iter()
                .any(|k| raw.contains(k)));
    let automatic = !deliberate && !correcting && !remove;
    if automatic && !completed && memory_enabled {
        return Ok(None);
    }
    let source = Source {
        room_id: message.conversation_id.clone(),
        message_id: Some(message.id.clone()),
        at: message.created_at,
        via: if automatic { "automatic" } else { "chat" }.to_owned(),
    };
    let req_key = format!("memory:{}", message.id);
    let outcome = store.once(owner, &req_key, &Value::Null, || {
        if !remove && (!memory_enabled || store.memory_paused(owner, &message.id)?) {
            if contains_secret(raw)
                || (contains_sensitive(raw)
                    && (deliberate || correcting || strip_stable(raw).is_some()))
            {
                withdraw(store, owner, &source, "", &source)?;
            }
            return Ok(None);
        }
        let invalid_chars = raw.is_empty()
            || raw.encode_utf16().count() > 600
            || contains_secret(raw)
            || raw.contains('\r')
            || raw.contains('\n')
            || raw.contains('？')
            || raw.contains('?')
            || raw.contains("http:")
            || raw.contains("https:")
            || raw.starts_with('>')
            || raw.contains('“')
            || raw.contains('”')
            || raw.contains('「')
            || raw.contains('」');
        if invalid_chars {
            return Ok(None);
        }
        if automatic {
            let settings = store.settings(user)?;
            if !settings["profile"]["autoMemory"].as_bool().unwrap_or(true) {
                return Ok(None);
            }
        }
        let memories = store.list(owner, "memory")?;
        if remove {
            let stripped = strip_withdrawal(raw).unwrap_or(raw);
            let mut phrase = stripped.to_owned();
            for noise in ["这条记忆", "这个偏好", "的偏好", "关于", "。", "！", "!"]
            {
                phrase = phrase.replace(noise, "");
            }
            let phrase = phrase.trim();
            if phrase.chars().count() < 2 {
                return Ok(None);
            }
            let matches: Vec<&Value> = memories
                .iter()
                .filter(|m| {
                    let t = m["text"].as_str().unwrap_or("");
                    t.contains(phrase) || phrase.contains(t)
                })
                .collect();
            if matches.len() > 1 {
                return Ok(None);
            }
            let requested = preference_phrase(phrase);
            if let Some(m) = matches.first() {
                let m_at = m["source"]["at"].as_i64().unwrap_or(0);
                let m_mid = m["source"]["messageId"].as_str();
                if !store.later(m_at, m_mid, source.at, source.message_id.as_deref())? {
                    withdraw(store, owner, &source, "", &source)?;
                    let saved = preference_phrase(m["text"].as_str().unwrap_or(""));
                    let marker_phrase = if saved.contains(&requested) {
                        requested.as_str()
                    } else {
                        saved.as_str()
                    };
                    return Ok(Some(forget_memory(
                        store,
                        owner,
                        m,
                        &source,
                        Some(marker_phrase),
                    )?));
                }
            }
            clear_suggestions(store, owner, &source, &requested, None)?;
            return Ok(None);
        }

        let after_explicit = strip_explicit(raw).unwrap_or(raw);
        let after_change = strip_change(after_explicit).unwrap_or(after_explicit);
        let text = after_change
            .split(['，', ',', '。', '；', ';', '！', '!'])
            .next()
            .unwrap_or("")
            .trim();
        if text.chars().count() < 2 || is_temporary(text) {
            return Ok(None);
        }
        if !deliberate
            && strip_stable(text).is_none()
            && !["偏好", "喜欢", "优先", "习惯"]
                .iter()
                .any(|k| text.contains(k))
        {
            return Ok(None);
        }
        if automatic && strip_stable(text).is_none() {
            return Ok(None);
        }
        if withdrawn(store, owner, &source, &preference_phrase(text))? {
            withdraw(store, owner, &source, "", &source)?;
            return Ok(None);
        }
        if let Some(dup) = memories.iter().find(|m| m["text"].as_str() == Some(text)) {
            let dup_at = dup["source"]["at"].as_i64().unwrap_or(0);
            let dup_mid = dup["source"]["messageId"].as_str();
            if automatic
                || !store.later(source.at, source.message_id.as_deref(), dup_at, dup_mid)?
            {
                return Ok(None);
            }
            let id = dup["id"].as_str().unwrap_or_default().to_owned();
            let version = dup["version"].as_i64().unwrap_or(1) + 1;
            let mut reaffirmed = dup.clone();
            reaffirmed["version"] = json!(version);
            reaffirmed["updated"] = json!(now_ms());
            reaffirmed["source"] = json!(source);
            store.put(owner, "memory", &id, &reaffirmed)?;
            return Ok(Some(Ref { id, version }));
        }
        let subject = classify_topic(text);
        let related: Vec<&Value> = memories
            .iter()
            .filter(|m| subject != "个人偏好" && m["topic"].as_str() == Some(subject))
            .collect();
        let candidates = if related.is_empty() && editing && raw.contains("偏好") {
            memories.iter().collect::<Vec<_>>()
        } else {
            related
        };
        let old = if candidates.len() == 1 {
            Some(candidates[0])
        } else {
            None
        };
        if let Some(o) = old {
            let o_at = o["source"]["at"].as_i64().unwrap_or(0);
            let o_mid = o["source"]["messageId"].as_str();
            if store.later(o_at, o_mid, source.at, source.message_id.as_deref())? {
                return Ok(None);
            }
            let old_ref = Ref {
                id: o["id"].as_str().unwrap_or_default().to_owned(),
                version: o["version"].as_i64().unwrap_or(1),
            };
            if !correcting {
                let proposal = json!({ "kind": "memory", "text": text, "previous": old_ref });
                return Ok(Some(plans::propose_card(store, owner, &source, proposal)?));
            }
            return Ok(Some(remember_memory(
                store,
                owner,
                &source,
                text,
                Some(&old_ref),
                false,
            )?));
        }
        Ok(Some(remember_memory(
            store, owner, &source, text, None, false,
        )?))
    })?;
    if memory_enabled || remove {
        Ok(outcome)
    } else {
        Ok(None)
    }
}

/// Handles explicit forget requests before model admission (`MEM-02`): works even when the model is disabled.
#[allow(dead_code)]
pub(crate) fn handle_explicit_forget(
    store: &PersonalStore<'_>,
    user: &User,
    message: &SourceMessage,
    memory_enabled: bool,
) -> Result<bool, DomainError> {
    if !is_withdrawal_request(&message.text) {
        return Ok(false);
    }
    let source = Source {
        room_id: message.conversation_id.clone(),
        message_id: Some(message.id.clone()),
        at: message.created_at,
        via: "chat".to_owned(),
    };
    if !store.private_room(&user.id, &source)? {
        return Ok(false);
    }
    let removed = extract_from_message(store, user, message, false, memory_enabled)?;
    Ok(removed.is_some() || withdrawn(store, &user.id, &source, "")?)
}

/// Filters private conversation history to exclude withdrawn messages, pending/rejected memory cards, and echoed phrases.
#[allow(dead_code)]
pub(crate) fn available_history(
    store: &PersonalStore<'_>,
    owner: &str,
    history: Vec<Value>,
) -> Result<Vec<Value>, DomainError> {
    if history.is_empty() {
        return Ok(history);
    }
    let mut ids = Vec::new();
    for msg in &history {
        if let Some(id) = msg["id"].as_str() {
            ids.push(id.to_owned());
        }
        if let Some(reply_to) = msg["replyTo"].as_str() {
            ids.push(reply_to.to_owned());
        }
    }
    let ids_json = serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_owned());
    let mut stmt = store.db.prepare_cached(
        "SELECT value FROM json_each(?1)
         JOIN personal_requests ON owner=?2 AND request='withdraw:' || value",
    )?;
    let mut blocked: HashSet<String> = stmt
        .query_map(params![ids_json, owner], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<_>>()?;
    for card in store.list(owner, "card")? {
        if card["kind"].as_str() == Some("memory")
            && card["state"].as_str() != Some("done")
            && let Some(mid) = card["source"]["messageId"].as_str()
        {
            blocked.insert(mid.to_owned());
        }
    }
    let mut kept = Vec::with_capacity(history.len());
    for msg in history {
        let id = msg["id"].as_str().unwrap_or("");
        let reply_to = msg["replyTo"].as_str();
        let text = msg["text"].as_str().unwrap_or("");
        let created_at = msg["createdAt"].as_i64().unwrap_or(0);
        let is_blocked = blocked.contains(id)
            || reply_to.is_some_and(|r| blocked.contains(r))
            || is_phrase_withdrawn(store, owner, text, created_at, Some(id))?;
        if is_blocked {
            blocked.insert(id.to_owned());
        } else {
            kept.push(msg);
        }
    }
    Ok(kept)
}
