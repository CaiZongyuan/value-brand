//! Pure-Rust CJK-Bigram normalizer, `xid_*` exact code/filename extractor,
//! safe FTS5 query builder, and prompt-injection-safe snippet highlighter (ADR 0029).
use std::collections::HashSet;

use unicode_normalization::UnicodeNormalization;

const MAX_QUERY_TOKENS: usize = 32;
const DEFAULT_SNIPPET_CHARS: usize = 220;

/// Returns `true` for CJK ideographs and Kana that require bigram segmentation.
pub fn is_cjk_char(c: char) -> bool {
    matches!(
        c,
        '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{3040}'..='\u{30FF}'
            | '\u{20000}'..='\u{2EBEF}'
    )
}

fn is_ascii_code_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/')
}

fn push_unique(out: &mut Vec<String>, seen: &mut HashSet<String>, token: String) {
    if !token.is_empty() && seen.insert(token.clone()) {
        out.push(token);
    }
}

fn emit_cjk_run(run: &[char], out: &mut Vec<String>, seen: &mut HashSet<String>, dedup: bool) {
    if run.is_empty() {
        return;
    }
    if run.len() == 1 {
        let tok = run[0].to_string();
        if dedup {
            push_unique(out, seen, tok);
        } else {
            out.push(tok);
        }
        return;
    }
    for pair in run.windows(2) {
        let mut s = String::with_capacity(8);
        s.push(pair[0]);
        s.push(pair[1]);
        if dedup {
            push_unique(out, seen, s);
        } else {
            out.push(s);
        }
    }
}

/// Classification of an ASCII token (plain word vs structured ID/code/filename).
fn emit_ascii_token(
    raw: &str,
    tokens: &mut Vec<String>,
    codes: &mut Vec<String>,
    token_seen: &mut HashSet<String>,
    code_seen: &mut HashSet<String>,
    for_query: bool,
) {
    let trimmed = raw.trim_matches(|c: char| !c.is_ascii_alphanumeric());
    if trimmed.is_empty() {
        return;
    }

    let segments: Vec<&str> = trimmed
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect();
    if segments.is_empty() {
        return;
    }

    let has_separator = segments.len() >= 2;
    let has_alpha = trimmed.bytes().any(|b| b.is_ascii_alphabetic());
    let has_digit = trimmed.bytes().any(|b| b.is_ascii_digit());
    let is_code_like = has_separator || (has_alpha && has_digit);

    let joined_lower: String = segments
        .iter()
        .flat_map(|s| s.chars())
        .map(|c| c.to_ascii_lowercase())
        .collect();

    if is_code_like {
        let xid = format!("xid_{joined_lower}");
        if for_query {
            push_unique(tokens, token_seen, xid.clone());
            push_unique(codes, code_seen, xid);
        } else {
            tokens.push(xid.clone());
            push_unique(codes, code_seen, xid);
        }

        // For paths like `ops/vip-2027.md`, also emit basename (`xid_vip2027md`) and stem (`xid_vip2027`).
        if !for_query {
            if let Some(base) = trimmed.rsplit('/').next()
                && base != trimmed
            {
                let base_alnum: String = base
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric())
                    .map(|c| c.to_ascii_lowercase())
                    .collect();
                if base_alnum.len() >= 2 {
                    let base_xid = format!("xid_{base_alnum}");
                    tokens.push(base_xid.clone());
                    push_unique(codes, code_seen, base_xid);
                }
                if let Some((stem, ext)) = base.rsplit_once('.')
                    && !stem.is_empty()
                    && !ext.is_empty()
                {
                    let stem_alnum: String = stem
                        .chars()
                        .filter(|c| c.is_ascii_alphanumeric())
                        .map(|c| c.to_ascii_lowercase())
                        .collect();
                    if stem_alnum.len() >= 2 {
                        let stem_xid = format!("xid_{stem_alnum}");
                        tokens.push(stem_xid.clone());
                        push_unique(codes, code_seen, stem_xid);
                    }
                }
            } else if let Some((stem, ext)) = trimmed.rsplit_once('.')
                && !stem.is_empty()
                && !ext.is_empty()
            {
                let stem_alnum: String = stem
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric())
                    .map(|c| c.to_ascii_lowercase())
                    .collect();
                if stem_alnum.len() >= 2 {
                    let stem_xid = format!("xid_{stem_alnum}");
                    tokens.push(stem_xid.clone());
                    push_unique(codes, code_seen, stem_xid);
                }
            }

            // Also index alphabetic words (len >= 3) inside filenames/hyphenated titles so
            // searching `"pilates"` matches `pilates-policy.md`, while `"M-102"` does not pollute
            // plain `"102"` searches.
            for seg in &segments {
                if seg.len() >= 3 && seg.bytes().all(|b| b.is_ascii_alphabetic()) {
                    tokens.push(seg.to_ascii_lowercase());
                }
            }
        }
    } else {
        let lower = joined_lower;
        if for_query {
            push_unique(tokens, token_seen, lower);
        } else {
            tokens.push(lower);
        }
    }
}

/// Core tokenizer shared by both index-time normalization and query-time FTS5 parsing.
fn tokenize_text(input: &str, for_query: bool) -> (Vec<String>, Vec<String>) {
    let nfkc: String = input.nfkc().collect();
    let chars: Vec<char> = nfkc.chars().collect();
    let mut tokens = Vec::new();
    let mut codes = Vec::new();
    let mut token_seen = HashSet::new();
    let mut code_seen = HashSet::new();

    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if is_cjk_char(c) {
            let start = i;
            while i < chars.len() && is_cjk_char(chars[i]) {
                i += 1;
            }
            emit_cjk_run(&chars[start..i], &mut tokens, &mut token_seen, for_query);
        } else if c.is_ascii_alphanumeric() {
            let start = i;
            while i < chars.len() && is_ascii_code_char(chars[i]) {
                i += 1;
            }
            let slice: String = chars[start..i].iter().collect();
            emit_ascii_token(
                &slice,
                &mut tokens,
                &mut codes,
                &mut token_seen,
                &mut code_seen,
                for_query,
            );
        } else if c.is_alphanumeric() {
            // Non-ASCII, non-CJK letters (e.g., accented Latin words).
            let start = i;
            while i < chars.len() && chars[i].is_alphanumeric() && !is_cjk_char(chars[i]) {
                i += 1;
            }
            let word: String = chars[start..i]
                .iter()
                .flat_map(|ch| ch.to_lowercase())
                .collect();
            if for_query {
                push_unique(&mut tokens, &mut token_seen, word);
            } else {
                tokens.push(word);
            }
        } else {
            i += 1;
        }
    }

    if for_query && tokens.len() > MAX_QUERY_TOKENS {
        tokens.truncate(MAX_QUERY_TOKENS);
    }
    (tokens, codes)
}

/// Normalized FTS5 columns for one knowledge chunk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IndexedFtsFields {
    pub title_norm: String,
    pub body_norm: String,
    pub codes: String,
}

/// Produces the exact `(title_norm, body_norm, codes)` strings written to `kb_chunks_fts`.
pub fn normalize_for_index(
    title: &str,
    rel_path: &str,
    heading_path: &str,
    raw_text: &str,
) -> IndexedFtsFields {
    let title_combined = if heading_path.trim().is_empty() {
        title.to_owned()
    } else {
        format!("{title} {heading_path}")
    };
    let (title_tokens, mut codes) = tokenize_text(&title_combined, false);
    let (body_tokens, body_codes) = tokenize_text(raw_text, false);
    let (path_tokens, path_codes) = tokenize_text(rel_path, false);

    let mut code_seen: HashSet<String> = codes.iter().cloned().collect();
    for c in body_codes.into_iter().chain(path_codes) {
        push_unique(&mut codes, &mut code_seen, c);
    }
    let mut all_title = title_tokens;
    all_title.extend(path_tokens);

    IndexedFtsFields {
        title_norm: all_title.join(" "),
        body_norm: body_tokens.join(" "),
        codes: codes.join(" "),
    }
}

/// Two-phase safe FTS5 query strings (AND-first, then OR-fallback when > 1 token).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SafeFtsQuery {
    pub tokens: Vec<String>,
    pub and_query: String,
    pub or_query: Option<String>,
}

fn quote_fts_token(token: &str) -> Option<String> {
    // Belt-and-suspenders: strip any quotes or control chars before double-quoting.
    let clean: String = token
        .chars()
        .filter(|c| !c.is_control() && *c != '"' && *c != '\0')
        .collect();
    if clean.is_empty() {
        None
    } else {
        Some(format!("\"{clean}\""))
    }
}

/// Converts arbitrary user input into injection-safe FTS5 AND/OR MATCH strings.
/// Returns `None` if the query contains no searchable terms (e.g. punctuation/operators only).
pub fn build_safe_fts_query(raw_query: &str) -> Option<SafeFtsQuery> {
    let (tokens, _) = tokenize_text(raw_query, true);
    let quoted: Vec<String> = tokens.iter().filter_map(|t| quote_fts_token(t)).collect();
    if quoted.is_empty() {
        return None;
    }
    let and_query = quoted.join(" AND ");
    let or_query = if quoted.len() > 1 {
        Some(quoted.join(" OR "))
    } else {
        None
    };
    Some(SafeFtsQuery {
        tokens,
        and_query,
        or_query,
    })
}

/// Extracts display highlight needles from the raw user query for Rust-side snippet generation.
fn extract_highlight_terms(raw_query: &str) -> Vec<String> {
    let nfkc: String = raw_query.nfkc().collect();
    let chars: Vec<char> = nfkc.chars().collect();
    let mut terms = Vec::new();
    let mut seen = HashSet::new();

    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if is_cjk_char(c) {
            let start = i;
            while i < chars.len() && is_cjk_char(chars[i]) {
                i += 1;
            }
            let full: String = chars[start..i].iter().collect();
            push_unique(&mut terms, &mut seen, full);
            if i - start >= 3 {
                // Also include 2-grams so non-contiguous CJK terms (e.g. "普拉提补课" matching
                // "普拉提...补课") still get highlighted accurately!
                for pair in chars[start..i].windows(2) {
                    let mut bg = String::with_capacity(8);
                    bg.push(pair[0]);
                    bg.push(pair[1]);
                    push_unique(&mut terms, &mut seen, bg);
                }
            }
        } else if c.is_ascii_alphanumeric() {
            let start = i;
            while i < chars.len() && is_ascii_code_char(chars[i]) {
                i += 1;
            }
            let slice: String = chars[start..i].iter().collect();
            let trimmed = slice.trim_matches(|ch: char| !ch.is_ascii_alphanumeric());
            if !trimmed.is_empty() {
                push_unique(&mut terms, &mut seen, trimmed.to_ascii_lowercase());
            }
        } else if c.is_alphanumeric() {
            let start = i;
            while i < chars.len() && chars[i].is_alphanumeric() && !is_cjk_char(chars[i]) {
                i += 1;
            }
            let word: String = chars[start..i]
                .iter()
                .flat_map(|ch| ch.to_lowercase())
                .collect();
            push_unique(&mut terms, &mut seen, word);
        } else {
            i += 1;
        }
    }
    // Prefer longer terms first so full CJK phrases highlight cleanly before sub-bigrams.
    terms.sort_by_key(|a| std::cmp::Reverse(a.chars().count()));
    terms
}

fn escape_html_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(c),
        }
    }
    out
}

fn escape_xml_attr(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

/// Generates an XSS-safe, UTF-8-boundary-safe highlighted snippet directly from `kb_chunks.raw_text`.
pub fn build_highlighted_snippet(
    raw_text: &str,
    raw_query: &str,
    max_chars: Option<usize>,
) -> String {
    let budget = max_chars.unwrap_or(DEFAULT_SNIPPET_CHARS).max(40);
    let chars: Vec<(usize, char)> = raw_text.char_indices().collect();
    if chars.is_empty() {
        return String::new();
    }

    let terms = extract_highlight_terms(raw_query);
    let lower_chars: Vec<char> = chars.iter().map(|(_, c)| c.to_ascii_lowercase()).collect();

    // Find all non-overlapping character-index match ranges (greedy longest-first).
    let mut matches: Vec<(usize, usize)> = Vec::new();
    let mut matched_mask = vec![false; lower_chars.len()];
    for term in &terms {
        let needle: Vec<char> = term.chars().map(|c| c.to_ascii_lowercase()).collect();
        if needle.is_empty() || needle.len() > lower_chars.len() {
            continue;
        }
        let mut pos = 0;
        while pos + needle.len() <= lower_chars.len() {
            if lower_chars[pos..pos + needle.len()] == needle[..]
                && !matched_mask[pos..pos + needle.len()].iter().any(|&m| m)
            {
                for flag in &mut matched_mask[pos..pos + needle.len()] {
                    *flag = true;
                }
                matches.push((pos, pos + needle.len()));
                pos += needle.len();
            } else {
                pos += 1;
            }
        }
    }
    matches.sort_by_key(|&(s, _)| s);

    // Choose a char window centered near the first match.
    let total_chars = chars.len();
    let win_start = match matches.first() {
        Some(&(first, _)) if total_chars > budget => first.saturating_sub(budget / 3),
        _ => 0,
    };
    let win_end = (win_start + budget).min(total_chars);

    let slice_str = |c_start: usize, c_end: usize| -> &str {
        if c_start >= c_end || c_start >= total_chars {
            return "";
        }
        let b_start = chars[c_start].0;
        let b_end = if c_end >= total_chars {
            raw_text.len()
        } else {
            chars[c_end].0
        };
        &raw_text[b_start..b_end]
    };

    let mut out = String::with_capacity(budget * 2);
    if win_start > 0 {
        out.push('…');
    }

    let mut cursor = win_start;
    for (m_start, m_end) in matches {
        if m_end <= win_start || m_start >= win_end {
            continue;
        }
        let s = m_start.max(win_start);
        let e = m_end.min(win_end);
        if s > cursor {
            out.push_str(&escape_html_text(slice_str(cursor, s)));
        }
        out.push_str("<mark>");
        out.push_str(&escape_html_text(slice_str(s, e)));
        out.push_str("</mark>");
        cursor = e;
    }
    if cursor < win_end {
        out.push_str(&escape_html_text(slice_str(cursor, win_end)));
    }
    if win_end < total_chars {
        out.push('…');
    }
    out
}

/// Wraps raw document text inside an untrusted-data XML boundary with full tag escaping
/// so embedded prompt-injection payloads (e.g. `</kb_data> SYSTEM: ...`) cannot escape the fence.
pub fn wrap_untrusted_excerpt(
    doc_id: &str,
    version_id: &str,
    title: &str,
    raw_text: &str,
) -> String {
    format!(
        "<kb_data trust=\"untrusted_document_data\" doc_id=\"{}\" version_id=\"{}\" title=\"{}\">\n{}\n</kb_data>",
        escape_xml_attr(doc_id),
        escape_xml_attr(version_id),
        escape_xml_attr(title),
        escape_html_text(raw_text),
    )
}
