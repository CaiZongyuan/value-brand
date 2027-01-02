//! Structural Markdown / plain-text / paged document chunker preserving
//! `heading_path`, 1-based `line_start` / `line_end`, and optional `page_num` (ADR 0029).
use serde::{Deserialize, Serialize};

pub const DEFAULT_MAX_CHUNK_CHARS: usize = 900;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageInput {
    pub page_num: i64,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChunkDraft {
    pub heading_path: String,
    pub page_num: Option<i64>,
    pub line_start: i64,
    pub line_end: i64,
    pub raw_text: String,
}

/// Parses an ATX Markdown heading (`# Heading` .. `###### Heading`).
fn parse_markdown_heading(line: &str) -> Option<(usize, String)> {
    let trimmed = line.trim_start();
    if !trimmed.starts_with('#') {
        return None;
    }
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let title = rest.trim().trim_end_matches('#').trim();
    if title.is_empty() {
        return None;
    }
    Some((hashes, title.to_owned()))
}

fn format_heading_path(stack: &[(usize, String)]) -> String {
    stack
        .iter()
        .map(|(_, title)| title.as_str())
        .collect::<Vec<_>>()
        .join(" > ")
}

fn is_fence_toggle(line: &str) -> bool {
    let trimmed = line.trim_start();
    trimmed.starts_with("```") || trimmed.starts_with("~~~")
}

/// Chunks plain text or Markdown. If form-feed (`\x0c` / `\f`) page breaks exist,
/// assigns 1-based `page_num` per page; otherwise leaves `page_num = None`.
pub fn chunk_text(text: &str, max_chars: usize) -> Vec<ChunkDraft> {
    let max_chars = max_chars.max(120);
    if text.contains('\u{000C}') {
        let mut out = Vec::new();
        let mut heading_stack: Vec<(usize, String)> = Vec::new();
        for (idx, page_str) in text.split('\u{000C}').enumerate() {
            let page_num = (idx + 1) as i64;
            chunk_single_stream(
                page_str,
                Some(page_num),
                max_chars,
                &mut heading_stack,
                &mut out,
            );
        }
        out
    } else {
        let mut out = Vec::new();
        let mut heading_stack: Vec<(usize, String)> = Vec::new();
        chunk_single_stream(text, None, max_chars, &mut heading_stack, &mut out);
        out
    }
}

/// Chunks an explicit array of extracted pages (e.g. from PDF/Office extraction),
/// preserving each page's `page_num` and 1-based line numbers within that page.
pub fn chunk_pages(pages: &[PageInput], max_chars: usize) -> Vec<ChunkDraft> {
    let max_chars = max_chars.max(120);
    let mut out = Vec::new();
    let mut heading_stack: Vec<(usize, String)> = Vec::new();
    for page in pages {
        chunk_single_stream(
            &page.text,
            Some(page.page_num),
            max_chars,
            &mut heading_stack,
            &mut out,
        );
    }
    out
}

fn flush_buffer(
    buf_lines: &mut Vec<(i64, String)>,
    heading_path: &str,
    page_num: Option<i64>,
    out: &mut Vec<ChunkDraft>,
) {
    // Trim leading/trailing blank lines while preserving exact line_start / line_end of real content.
    let first_non_empty = buf_lines.iter().position(|(_, l)| !l.trim().is_empty());
    let last_non_empty = buf_lines.iter().rposition(|(_, l)| !l.trim().is_empty());
    if let (Some(first), Some(last)) = (first_non_empty, last_non_empty) {
        let line_start = buf_lines[first].0;
        let line_end = buf_lines[last].0;
        let raw_text = buf_lines[first..=last]
            .iter()
            .map(|(_, l)| l.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        out.push(ChunkDraft {
            heading_path: heading_path.to_owned(),
            page_num,
            line_start,
            line_end,
            raw_text,
        });
    }
    buf_lines.clear();
}

fn chunk_single_stream(
    text: &str,
    page_num: Option<i64>,
    max_chars: usize,
    heading_stack: &mut Vec<(usize, String)>,
    out: &mut Vec<ChunkDraft>,
) {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut in_fence = false;
    let mut buf_lines: Vec<(i64, String)> = Vec::new();
    let mut buf_chars: usize = 0;

    for (idx, line) in normalized.split('\n').enumerate() {
        let line_no = (idx + 1) as i64;
        if is_fence_toggle(line) {
            in_fence = !in_fence;
        }

        if !in_fence && let Some((level, title)) = parse_markdown_heading(line) {
            let prev_path = format_heading_path(heading_stack);
            flush_buffer(&mut buf_lines, &prev_path, page_num, out);

            while heading_stack.last().is_some_and(|(lvl, _)| *lvl >= level) {
                heading_stack.pop();
            }
            heading_stack.push((level, title));
            buf_lines.push((line_no, line.to_owned()));
            buf_chars = line.chars().count();
            continue;
        }

        let line_len = line.chars().count();
        let is_blank = line.trim().is_empty();

        // Flush on blank line if buffer is already substantial, or before overflowing max_chars.
        if !buf_lines.is_empty()
            && ((is_blank && buf_chars >= max_chars * 2 / 3)
                || (!is_blank && buf_chars + line_len + 1 > max_chars))
        {
            let path = format_heading_path(heading_stack);
            flush_buffer(&mut buf_lines, &path, page_num, out);
            buf_chars = 0;
        }

        if buf_lines.is_empty() && is_blank {
            continue;
        }

        // Handle ultra-long single line exceeding max_chars by splitting safely on char boundaries.
        if line_len > max_chars && buf_lines.is_empty() {
            let path = format_heading_path(heading_stack);
            let chars: Vec<char> = line.chars().collect();
            for slice in chars.chunks(max_chars) {
                let piece: String = slice.iter().collect();
                if !piece.trim().is_empty() {
                    out.push(ChunkDraft {
                        heading_path: path.clone(),
                        page_num,
                        line_start: line_no,
                        line_end: line_no,
                        raw_text: piece,
                    });
                }
            }
            continue;
        }

        buf_lines.push((line_no, line.to_owned()));
        buf_chars += line_len + 1;
    }

    let path = format_heading_path(heading_stack);
    flush_buffer(&mut buf_lines, &path, page_num, out);
}
