//! Keep the accepted extensions and byte signatures in sync with packages/files/formats.ts.
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

use axum::http::StatusCode;
use unicode_normalization::UnicodeNormalization;
use unicode_properties::{GeneralCategory, UnicodeGeneralCategory};

use crate::ApiError;

pub(super) const SNIFF_BYTES: usize = 64 * 1024;

const UNSUPPORTED: ApiError = ApiError(
    StatusCode::UNSUPPORTED_MEDIA_TYPE,
    "请核对内容和扩展名。支持 TXT、MD、CSV、JSON、PDF、PNG、JPEG、GIF、WebP 和 WebM、OGG、M4A、MP4、MP3、WAV 音频。",
);

pub(super) fn filename(raw: &str) -> Result<String, ApiError> {
    let name: String = raw
        .trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
        .nfc()
        .collect();
    if name.is_empty()
        || name.starts_with('.')
        || name.len() > 240
        || name.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|'])
        || name.chars().any(|c| {
            matches!(
                c.general_category(),
                GeneralCategory::Control | GeneralCategory::Format
            )
        })
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "请使用简短的文件名，去掉路径和特殊字符。",
        ));
    }
    Ok(name)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TextValidation {
    Valid,
    HasNullByte,
    InvalidUtf8,
}

/// O(1)-RAM incremental UTF-8 + non-NUL stream validator for `.txt`, `.md`, `.csv`, `.json`.
#[derive(Default)]
pub(super) struct TextValidator {
    pending: [u8; 4],
    pending_len: usize,
    has_null: bool,
    invalid_utf8: bool,
}

impl TextValidator {
    pub(super) fn new() -> Self {
        Self::default()
    }

    pub(super) fn feed(&mut self, mut chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        if chunk.contains(&0) {
            self.has_null = true;
        }
        if self.has_null || self.invalid_utf8 {
            return;
        }
        if self.pending_len > 0 {
            let mut combined = [0u8; 8];
            combined[..self.pending_len].copy_from_slice(&self.pending[..self.pending_len]);
            let take = chunk.len().min(4);
            combined[self.pending_len..self.pending_len + take].copy_from_slice(&chunk[..take]);
            let total = self.pending_len + take;
            match std::str::from_utf8(&combined[..total]) {
                Ok(_) => {
                    self.pending_len = 0;
                    chunk = &chunk[take..];
                }
                Err(err) => {
                    let valid = err.valid_up_to();
                    if valid >= self.pending_len {
                        let consumed_from_chunk = valid - self.pending_len;
                        self.pending_len = 0;
                        chunk = &chunk[consumed_from_chunk..];
                    } else if err.error_len().is_none() {
                        // Still incomplete (e.g. a 4-byte UTF-8 sequence arriving 1 byte at a time).
                        self.pending[..total].copy_from_slice(&combined[..total]);
                        self.pending_len = total;
                        return;
                    } else {
                        self.invalid_utf8 = true;
                        return;
                    }
                }
            }
        }
        if let Err(err) = std::str::from_utf8(chunk) {
            if err.error_len().is_none() {
                let tail = &chunk[err.valid_up_to()..];
                self.pending[..tail.len()].copy_from_slice(tail);
                self.pending_len = tail.len();
            } else {
                self.invalid_utf8 = true;
            }
        }
    }

    pub(super) fn finish(self) -> TextValidation {
        if self.has_null {
            TextValidation::HasNullByte
        } else if self.invalid_utf8 || self.pending_len > 0 {
            TextValidation::InvalidUtf8
        } else {
            TextValidation::Valid
        }
    }
}

#[allow(dead_code)]
pub(super) fn detect(name: &str, data: &[u8]) -> Result<&'static str, ApiError> {
    let mut tv = TextValidator::new();
    tv.feed(data);
    detect_from_parts(name, data, data.len() as u64, tv.finish(), None)
}

/// Strict MIME validation over the bounded <=64 KiB header buffer + incremental text validator
/// (with zero-RAM `File` + `Seek` fallback for MP4/M4A boxes, WAV chunks, or large MP3 ID3 tags).
pub(super) fn detect_staged(
    name: &str,
    header: &[u8],
    total_size: u64,
    text: TextValidation,
    staged_path: &Path,
) -> Result<&'static str, ApiError> {
    detect_from_parts(name, header, total_size, text, Some(staged_path))
}

fn detect_from_parts(
    name: &str,
    header: &[u8],
    total_size: u64,
    text: TextValidation,
    staged_path: Option<&Path>,
) -> Result<&'static str, ApiError> {
    let extension = name
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let riff = header.starts_with(b"RIFF");
    let mime = match extension.as_str() {
        "txt" | "md" | "csv" | "json" => match text {
            TextValidation::Valid => match extension.as_str() {
                "txt" => "text/plain",
                "md" => "text/markdown",
                "csv" => "text/csv",
                _ => "application/json",
            },
            TextValidation::InvalidUtf8 => {
                return Err(ApiError(
                    StatusCode::BAD_REQUEST,
                    "请将文本保存为 UTF-8 后重试。",
                ));
            }
            TextValidation::HasNullByte => return Err(UNSUPPORTED),
        },
        "pdf" if header.starts_with(b"%PDF-") => "application/pdf",
        "png" if header.starts_with(b"\x89PNG\r\n\x1a\n") => "image/png",
        "jpg" | "jpeg" if header.starts_with(b"\xff\xd8\xff") => "image/jpeg",
        "gif" if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") => "image/gif",
        "webp" if riff && header.get(8..12) == Some(b"WEBP") => "image/webp",
        "wav"
            if riff
                && header.get(8..12) == Some(b"WAVE")
                && wave_check(header, total_size, staged_path) =>
        {
            "audio/wav"
        }
        "mp3" if mp3_check(header, total_size, staged_path) => "audio/mpeg",
        "m4a" | "mp4"
            if header.get(4..8) == Some(b"ftyp") && mp4_check(header, total_size, staged_path) =>
        {
            "audio/mp4"
        }
        "ogg" if ogg(header) => "audio/ogg",
        "webm" if webm(header) => "audio/webm",
        _ => return Err(UNSUPPORTED),
    };
    Ok(mime)
}

fn wave_check(header: &[u8], total_size: u64, staged_path: Option<&Path>) -> bool {
    if let Some(path) = staged_path
        && total_size > header.len() as u64
    {
        return wave_file(path, total_size);
    }
    wave_slice(&header[12..], total_size.saturating_sub(12))
}

fn wave_slice(mut chunks: &[u8], mut remaining_total: u64) -> bool {
    let mut format = false;
    while chunks.len() >= 8 {
        let length = u32::from_le_bytes(chunks[4..8].try_into().unwrap());
        let body = &chunks[8..];
        let remaining_body = remaining_total.saturating_sub(8);
        if &chunks[..4] == b"data" {
            return format
                && length > 0
                && remaining_body > 0
                && (length == u32::MAX || u64::from(length) <= remaining_body);
        }
        let size = length as usize;
        if size > body.len() {
            return false;
        }
        if &chunks[..4] == b"fmt " && size >= 16 {
            format = body[2..4] != [0; 2] && body[4..8] != [0; 4];
        }
        let advance = size.saturating_add(size % 2);
        chunks = body.get(advance..).unwrap_or_default();
        remaining_total = remaining_body.saturating_sub(advance as u64);
    }
    false
}

fn wave_file(path: &Path, total_size: u64) -> bool {
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut pos = 12u64;
    let mut format = false;
    while total_size.saturating_sub(pos) >= 8 {
        if file.seek(SeekFrom::Start(pos)).is_err() {
            return false;
        }
        let mut hdr = [0u8; 8];
        if file.read_exact(&mut hdr).is_err() {
            return false;
        }
        let length = u32::from_le_bytes(hdr[4..8].try_into().unwrap());
        let body_start = pos + 8;
        let remaining_body = total_size.saturating_sub(body_start);
        if &hdr[..4] == b"data" {
            return format
                && length > 0
                && remaining_body > 0
                && (length == u32::MAX || u64::from(length) <= remaining_body);
        }
        let size = u64::from(length);
        if size > remaining_body {
            return false;
        }
        if &hdr[..4] == b"fmt " && size >= 16 {
            let mut fmt_body = [0u8; 16];
            if file.read_exact(&mut fmt_body).is_err() {
                return false;
            }
            format = fmt_body[2..4] != [0; 2] && fmt_body[4..8] != [0; 4];
        }
        pos = body_start + size + (size % 2);
    }
    false
}

fn mp3_check(header: &[u8], total_size: u64, staged_path: Option<&Path>) -> bool {
    let mut offset = 0u64;
    if header.starts_with(b"ID3") {
        if header.len() < 10 || header[6..10].iter().any(|&byte| byte > 127) {
            return false;
        }
        offset = 10
            + header[6..10]
                .iter()
                .fold(0u64, |size, &byte| size * 128 + u64::from(byte));
    }
    let frame_hdr: [u8; 3] = if let Some(slice) = usize::try_from(offset)
        .ok()
        .and_then(|off| header.get(off..off + 3))
    {
        [slice[0], slice[1], slice[2]]
    } else if let Some(path) = staged_path
        && offset + 3 <= total_size
    {
        let Ok(mut file) = File::open(path) else {
            return false;
        };
        let mut buf = [0u8; 3];
        if file.seek(SeekFrom::Start(offset)).is_err() || file.read_exact(&mut buf).is_err() {
            return false;
        }
        buf
    } else {
        return false;
    };
    let [sync, flags, bits] = frame_hdr;
    if sync != 0xff {
        return false;
    }
    let version = usize::from(flags >> 3 & 3);
    let rate = usize::from(bits >> 4);
    let sample = usize::from(bits >> 2 & 3);
    if flags & 0xe6 != 0xe2 || version == 1 || rate == 0 || rate == 15 || sample == 3 {
        return false;
    }
    let bitrate = if version == 3 {
        [
            0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
        ][rate]
    } else {
        [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160][rate]
    };
    let frequency = [44100, 48000, 32000][sample] / [4, 0, 2, 1][version];
    let coefficient = if version == 3 { 144000 } else { 72000 };
    let frame = (coefficient * bitrate / frequency + usize::from(bits >> 1 & 1)) as u64;
    offset.saturating_add(frame) <= total_size
}

fn mp4_check(header: &[u8], total_size: u64, staged_path: Option<&Path>) -> bool {
    if let Some(path) = staged_path {
        return Mp4::audio_file(path, total_size);
    }
    Mp4::audio(header)
}

#[derive(Default)]
struct Mp4 {
    sound: bool,
    payload: bool,
}

impl Mp4 {
    fn audio(data: &[u8]) -> bool {
        let mut tracks = Self::default();
        tracks.scan(data, 0) && tracks.sound && tracks.payload
    }

    fn audio_file(path: &Path, total_size: u64) -> bool {
        let Ok(mut file) = File::open(path) else {
            return false;
        };
        let mut tracks = Self::default();
        tracks.scan_file(&mut file, 0, total_size, 0) && tracks.sound && tracks.payload
    }

    // A file may carry video alongside audio. Inspect every moov/trak/mdia/hdlr.
    fn scan(&mut self, mut data: &[u8], depth: usize) -> bool {
        while !data.is_empty() {
            if data.len() < 8 {
                return false;
            }
            let kind = &data[4..8];
            let (start, length) = match u32::from_be_bytes(data[..4].try_into().unwrap()) {
                0 => (8, data.len()),
                1 if data.len() >= 16 => {
                    let extended = u64::from_be_bytes(data[8..16].try_into().unwrap());
                    (16, usize::try_from(extended).unwrap_or(usize::MAX))
                }
                size => (8, size as usize),
            };
            let Some(body) = data.get(start..length) else {
                return false;
            };
            if depth < 3
                && kind == [b"moov", b"trak", b"mdia"][depth]
                && !self.scan(body, depth + 1)
            {
                return false;
            }
            if depth == 0 && kind == b"mdat" && !body.is_empty() {
                self.payload = true;
            }
            if depth == 3 && kind == b"hdlr" {
                match body.get(8..12) {
                    Some(b"vide") => return false,
                    Some(b"soun") => self.sound = true,
                    _ => (),
                }
            }
            data = &data[length..];
        }
        true
    }

    fn scan_file(&mut self, file: &mut File, mut pos: u64, end: u64, depth: usize) -> bool {
        while pos < end {
            if end - pos < 8 {
                return false;
            }
            if file.seek(SeekFrom::Start(pos)).is_err() {
                return false;
            }
            let mut hdr = [0u8; 8];
            if file.read_exact(&mut hdr).is_err() {
                return false;
            }
            let kind = &hdr[4..8];
            let (header_len, box_len) = match u32::from_be_bytes(hdr[..4].try_into().unwrap()) {
                0 => (8u64, end - pos),
                1 => {
                    if end - pos < 16 {
                        return false;
                    }
                    let mut ext = [0u8; 8];
                    if file.read_exact(&mut ext).is_err() {
                        return false;
                    }
                    (16u64, u64::from_be_bytes(ext))
                }
                size => (8u64, u64::from(size)),
            };
            if box_len < header_len || box_len > end - pos {
                return false;
            }
            let body_start = pos + header_len;
            let body_end = pos + box_len;
            let body_len = body_end - body_start;
            if depth < 3
                && kind == [b"moov", b"trak", b"mdia"][depth]
                && !self.scan_file(file, body_start, body_end, depth + 1)
            {
                return false;
            }
            if depth == 0 && kind == b"mdat" && body_len > 0 {
                self.payload = true;
            }
            if depth == 3 && kind == b"hdlr" && body_len >= 12 {
                let mut hdlr = [0u8; 12];
                if file.seek(SeekFrom::Start(body_start)).is_err()
                    || file.read_exact(&mut hdlr).is_err()
                {
                    return false;
                }
                match &hdlr[8..12] {
                    b"vide" => return false,
                    b"soun" => self.sound = true,
                    _ => (),
                }
            }
            pos = body_end;
        }
        true
    }
}

fn ogg(data: &[u8]) -> bool {
    if data.len() < 27 || !data.starts_with(b"OggS\0") || data[5] & 2 == 0 || data[26] == 0 {
        return false;
    }
    let offset = 27 + data[26] as usize;
    data.get(offset..offset + 19)
        .is_some_and(|packet| packet.starts_with(b"OpusHead") || packet.starts_with(b"\x01vorbis"))
}

fn webm(data: &[u8]) -> bool {
    if !data.starts_with(b"\x1a\x45\xdf\xa3") {
        return false;
    }
    let header = &data[..data.len().min(65536)];
    let end = header
        .windows(4)
        .position(|bytes| bytes == b"\x1f\x43\xb6\x75")
        .unwrap_or(header.len());
    let contains = |tag: &[u8]| header[..end].windows(tag.len()).any(|bytes| bytes == tag);
    contains(b"webm")
        && contains(b"\x83\x81\x02")
        && !contains(b"\x83\x81\x01")
        && (contains(b"A_OPUS") || contains(b"A_VORBIS"))
}
