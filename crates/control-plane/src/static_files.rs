//! Standalone SPA static asset serving with precompressed .br/.gz negotiation and S2 sandbox CSP.
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

use axum::{
    body::Body,
    http::{
        HeaderMap, HeaderName, HeaderValue, Method, StatusCode,
        header::{
            ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH,
            CONTENT_SECURITY_POLICY, CONTENT_TYPE, VARY, X_FRAME_OPTIONS,
        },
    },
    response::Response,
};
use percent_encoding::percent_decode_str;

const CORP: HeaderName = HeaderName::from_static("cross-origin-resource-policy");
const SANDBOX_PATH: &str = "/fioly-sandbox.html";
const SANDBOX_CSP: &str = "sandbox allow-scripts; frame-ancestors 'self'";

#[derive(Clone)]
pub(crate) struct StaticSite {
    root: PathBuf,
}

impl StaticSite {
    pub(crate) fn open(dir: &Path) -> Option<Self> {
        let index = dir.join("index.html");
        if !index.is_file() {
            return None;
        }
        let root = fs::canonicalize(dir).ok()?;
        Some(Self { root })
    }

    pub(crate) async fn serve(
        &self,
        method: &Method,
        uri_path: &str,
        headers: &HeaderMap,
    ) -> Response {
        let head = *method == Method::HEAD;
        let accept = headers
            .get_all(ACCEPT_ENCODING)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .collect::<Vec<_>>()
            .join(",");
        let root = self.root.clone();
        let req_path = uri_path.to_owned();
        tokio::task::spawn_blocking(move || serve_blocking(&root, &req_path, &accept, head))
            .await
            .unwrap_or_else(|_| empty_response(StatusCode::INTERNAL_SERVER_ERROR))
    }
}

fn empty_response(status: StatusCode) -> Response {
    Response::builder()
        .status(status)
        .body(Body::empty())
        .expect("valid empty response")
}

fn normalize_relative(uri_path: &str) -> Option<PathBuf> {
    let decoded = percent_decode_str(uri_path).decode_utf8().ok()?;
    if decoded.contains('\0') || decoded.contains('\\') {
        return None;
    }
    let trimmed = decoded.trim_start_matches('/');
    let mut relative = PathBuf::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() {
            continue;
        }
        if segment == "." || segment == ".." {
            return None;
        }
        let mut components = Path::new(segment).components();
        match (components.next(), components.next()) {
            (Some(Component::Normal(part)), None) => relative.push(part),
            _ => return None,
        }
    }
    Some(relative)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Encoding {
    Brotli,
    Gzip,
}

impl Encoding {
    fn suffix(self) -> &'static str {
        match self {
            Self::Brotli => ".br",
            Self::Gzip => ".gz",
        }
    }

    fn header_value(self) -> HeaderValue {
        match self {
            Self::Brotli => HeaderValue::from_static("br"),
            Self::Gzip => HeaderValue::from_static("gzip"),
        }
    }
}

fn accepted_encodings(header: &str) -> Vec<Encoding> {
    let mut br_q: f32 = 0.0;
    let mut gzip_q: f32 = 0.0;
    for part in header.split(',') {
        let mut pieces = part.split(';');
        let Some(name) = pieces.next().map(str::trim) else {
            continue;
        };
        let mut q: f32 = 1.0;
        for param in pieces {
            if let Some((k, v)) = param.trim().split_once('=')
                && k.trim().eq_ignore_ascii_case("q")
                && let Ok(parsed) = v.trim().parse::<f32>()
            {
                q = parsed.clamp(0.0, 1.0);
            }
        }
        if name.eq_ignore_ascii_case("br") {
            br_q = br_q.max(q);
        } else if name.eq_ignore_ascii_case("gzip") {
            gzip_q = gzip_q.max(q);
        }
    }
    let mut list = Vec::with_capacity(2);
    if br_q > 0.0 && br_q >= gzip_q {
        list.push(Encoding::Brotli);
        if gzip_q > 0.0 {
            list.push(Encoding::Gzip);
        }
    } else if gzip_q > 0.0 {
        list.push(Encoding::Gzip);
        if br_q > 0.0 {
            list.push(Encoding::Brotli);
        }
    }
    list
}

fn content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "webmanifest" | "map") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        Some("xml") => "application/xml; charset=utf-8",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        _ => "application/octet-stream",
    }
}

fn safe_file(root: &Path, candidate: &Path) -> Option<PathBuf> {
    let canonical = fs::canonicalize(candidate).ok()?;
    if canonical.starts_with(root) && canonical.is_file() {
        Some(canonical)
    } else {
        None
    }
}

fn resolve_compressed(
    root: &Path,
    base_file: &Path,
    encodings: &[Encoding],
) -> Option<(PathBuf, Option<Encoding>)> {
    for &encoding in encodings {
        let mut os = base_file.as_os_str().to_os_string();
        os.push(encoding.suffix());
        let encoded_path = PathBuf::from(os);
        if let Some(found) = safe_file(root, &encoded_path) {
            return Some((found, Some(encoding)));
        }
    }
    safe_file(root, base_file).map(|found| (found, None))
}

fn apply_sandbox_headers(builder: axum::http::response::Builder) -> axum::http::response::Builder {
    builder
        .header(CONTENT_SECURITY_POLICY, SANDBOX_CSP)
        .header(X_FRAME_OPTIONS, "SAMEORIGIN")
        .header(CORP, "same-origin")
        .header(CACHE_CONTROL, "no-store")
}

fn serve_blocking(root: &Path, uri_path: &str, accept_encoding: &str, head: bool) -> Response {
    let Some(relative) = normalize_relative(uri_path) else {
        return empty_response(StatusCode::BAD_REQUEST);
    };
    let is_sandbox = relative == Path::new("fioly-sandbox.html");
    let is_asset = relative
        .components()
        .next()
        .is_some_and(|c| c.as_os_str() == "assets");
    let encodings = accepted_encodings(accept_encoding);

    // Choose the target file: exact path (or index.html for root) or SPA fallback.
    let (logical_path, target) = if relative.as_os_str().is_empty() {
        let index = root.join("index.html");
        (index.clone(), resolve_compressed(root, &index, &encodings))
    } else {
        let candidate = root.join(&relative);
        match resolve_compressed(root, &candidate, &encodings) {
            Some(found) => (candidate, Some(found)),
            None if is_asset || is_sandbox => (candidate, None),
            None => {
                // SPA fallback for client-side routes (never for /assets/* or /fioly-sandbox.html).
                let index = root.join("index.html");
                (index.clone(), resolve_compressed(root, &index, &encodings))
            }
        }
    };

    let Some((file_path, encoding)) = target else {
        let mut builder = Response::builder().status(StatusCode::NOT_FOUND);
        if is_sandbox {
            builder = apply_sandbox_headers(builder);
        }
        return builder
            .body(Body::empty())
            .expect("valid 404 static response");
    };

    let (bytes, len) = if head {
        let Ok(meta) = fs::metadata(&file_path) else {
            return empty_response(StatusCode::NOT_FOUND);
        };
        (Vec::new(), meta.len())
    } else {
        let Ok(data) = fs::read(&file_path) else {
            return empty_response(StatusCode::NOT_FOUND);
        };
        let len = data.len() as u64;
        (data, len)
    };

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, content_type(&logical_path))
        .header(CONTENT_LENGTH, len)
        .header(VARY, "Accept-Encoding");

    if let Some(encoding) = encoding {
        builder = builder.header(CONTENT_ENCODING, encoding.header_value());
    }

    if is_sandbox || uri_path == SANDBOX_PATH {
        builder = apply_sandbox_headers(builder);
    } else if is_asset {
        builder = builder.header(CACHE_CONTROL, "public, max-age=31536000, immutable");
    } else {
        builder = builder.header(CACHE_CONTROL, "no-cache");
    }

    builder
        .body(if head {
            Body::empty()
        } else {
            Body::from(bytes)
        })
        .expect("valid static response")
}
