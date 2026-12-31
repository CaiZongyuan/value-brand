//! Keep the accepted extensions and byte signatures in sync with packages/files/formats.ts.
use axum::http::StatusCode;
use unicode_normalization::UnicodeNormalization;
use unicode_properties::{GeneralCategory, UnicodeGeneralCategory};

use crate::ApiError;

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

pub(super) fn detect(name: &str, data: &[u8]) -> Result<&'static str, ApiError> {
    let extension = name
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let riff = data.starts_with(b"RIFF");
    let mime = match extension.as_str() {
        "txt" | "md" | "csv" | "json" if !data.contains(&0) => {
            std::str::from_utf8(data)
                .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "请将文本保存为 UTF-8 后重试。"))?;
            match extension.as_str() {
                "txt" => "text/plain",
                "md" => "text/markdown",
                "csv" => "text/csv",
                _ => "application/json",
            }
        }
        "pdf" if data.starts_with(b"%PDF-") => "application/pdf",
        "png" if data.starts_with(b"\x89PNG\r\n\x1a\n") => "image/png",
        "jpg" | "jpeg" if data.starts_with(b"\xff\xd8\xff") => "image/jpeg",
        "gif" if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") => "image/gif",
        "webp" if riff && data.get(8..12) == Some(b"WEBP") => "image/webp",
        "wav" if riff && data.get(8..12) == Some(b"WAVE") && wave(&data[12..]) => "audio/wav",
        "mp3" if mp3(data) => "audio/mpeg",
        "m4a" | "mp4" if data.get(4..8) == Some(b"ftyp") && Mp4::audio(data) => "audio/mp4",
        "ogg" if ogg(data) => "audio/ogg",
        "webm" if webm(data) => "audio/webm",
        _ => {
            return Err(ApiError(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "请核对内容和扩展名。支持 TXT、MD、CSV、JSON、PDF、PNG、JPEG、GIF、WebP 和 WebM、OGG、M4A、MP4、MP3、WAV 音频。",
            ));
        }
    };
    Ok(mime)
}

fn wave(mut chunks: &[u8]) -> bool {
    let mut format = false;
    while chunks.len() >= 8 {
        let length = u32::from_le_bytes(chunks[4..8].try_into().unwrap());
        let body = &chunks[8..];
        if &chunks[..4] == b"data" {
            return format
                && length > 0
                && !body.is_empty()
                && (length == u32::MAX || length as usize <= body.len());
        }
        let size = length as usize;
        if size > body.len() {
            return false;
        }
        if &chunks[..4] == b"fmt " && size >= 16 {
            format = body[2..4] != [0; 2] && body[4..8] != [0; 4];
        }
        chunks = body.get(size + size % 2..).unwrap_or_default();
    }
    false
}

fn mp3(data: &[u8]) -> bool {
    let mut offset = 0;
    if data.starts_with(b"ID3") {
        if data.len() < 10 || data[6..10].iter().any(|&byte| byte > 127) {
            return false;
        }
        offset = 10
            + data[6..10]
                .iter()
                .fold(0usize, |size, &byte| size * 128 + byte as usize);
    }
    let Some(&[0xff, flags, bits]) = data.get(offset..offset + 3) else {
        return false;
    };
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
    let frame = coefficient * bitrate / frequency + usize::from(bits >> 1 & 1);
    offset + frame <= data.len()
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
