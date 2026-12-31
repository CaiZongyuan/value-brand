//! HTTP fallback for routes still owned by the private Hono process.
use std::{
    io,
    net::{Ipv4Addr, SocketAddr},
    time::Duration,
};

use axum::{
    Router,
    body::Body,
    extract::{ConnectInfo, Request},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Version, header},
    response::Response,
};
use futures_util::{StreamExt, stream};
use hyper::{body::Body as _, client::conn::http1};
use hyper_util::rt::TokioIo;
use tokio::{net::TcpStream, task::JoinHandle, time::timeout};

use crate::ApiError;

const UNAVAILABLE: ApiError = ApiError(
    StatusCode::SERVICE_UNAVAILABLE,
    "兼容服务暂时不可用，请稍后重试",
);
const INVALID_REQUEST: ApiError = ApiError(StatusCode::BAD_REQUEST, "请求格式有误");
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
// Allow Node's upload window and Hono's 180s model budget. Active streams can run longer.
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(300);

pub(crate) fn routes(port: u16) -> Router<()> {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    Router::new().fallback(move |request| forward(address, request, RESPONSE_TIMEOUT))
}

fn remove_connection_fields(headers: &mut HeaderMap) -> Result<(), ()> {
    if headers.contains_key(header::TRANSFER_ENCODING) {
        headers.remove(header::CONTENT_LENGTH);
    }
    let connections: Vec<_> = headers
        .get_all(header::CONNECTION)
        .iter()
        .cloned()
        .collect();
    for value in connections {
        for field in value.as_bytes().split(|&byte| byte == b',') {
            let field = field.trim_ascii();
            if field.is_empty() {
                continue;
            }
            let name = HeaderName::from_bytes(field).map_err(|_| ())?;
            // Dropping a Bearer could silently switch the caller to a different cookie session.
            if matches!(
                name.as_str(),
                "authorization"
                    | "cookie"
                    | "x-expected-user"
                    | "origin"
                    | "referer"
                    | "sec-fetch-site"
                    | "sec-fetch-mode"
            ) {
                return Err(());
            }
            headers.remove(name);
        }
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        headers.remove(name);
    }
    Ok(())
}

fn prepare_request(request: &mut Request, address: SocketAddr) -> Result<(), ApiError> {
    // Send only origin-form targets. Hyper writes this URI verbatim, including escapes and query.
    let uri = request.uri();
    if uri.scheme().is_some() || uri.authority().is_some() || !uri.path().starts_with('/') {
        return Err(INVALID_REQUEST);
    }
    *request.version_mut() = Version::HTTP_11;
    // Hyper otherwise treats an unknown length on GET or HEAD as an empty body.
    let needs_chunking = matches!(*request.method(), Method::GET | Method::HEAD)
        && request.body().size_hint().exact().is_none();
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .copied();
    request.extensions_mut().clear();
    let headers = request.headers_mut();
    remove_connection_fields(headers).map_err(|_| INVALID_REQUEST)?;
    // Only the public client protocol crosses this boundary. Hono validates the original session.
    headers.retain(|name, _| {
        matches!(
            name.as_str(),
            "accept"
                | "accept-encoding"
                | "accept-language"
                | "authorization"
                | "cache-control"
                | "content-disposition"
                | "content-encoding"
                | "content-language"
                | "content-length"
                | "content-type"
                | "cookie"
                | "if-match"
                | "if-modified-since"
                | "if-none-match"
                | "if-range"
                | "if-unmodified-since"
                | "last-event-id"
                | "origin"
                | "pragma"
                | "range"
                | "referer"
                | "sec-fetch-dest"
                | "sec-fetch-mode"
                | "sec-fetch-site"
                | "sec-fetch-user"
                | "user-agent"
                | "x-expected-user"
        )
    });
    headers.insert(
        header::HOST,
        HeaderValue::from_str(&address.to_string()).map_err(|_| UNAVAILABLE)?,
    );
    if needs_chunking && !headers.contains_key(header::CONTENT_LENGTH) {
        headers.insert(
            header::TRANSFER_ENCODING,
            HeaderValue::from_static("chunked"),
        );
    }
    if let Some(ConnectInfo(peer)) = peer {
        let ip = peer.ip().to_canonical();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_str(&ip.to_string()).map_err(|_| UNAVAILABLE)?,
        );
    }
    Ok(())
}

// One connection per request. Dropping either the pending request or an idle response body
// must immediately close the socket so Hono observes cancellation even between NDJSON frames.
struct ConnectionTask(JoinHandle<Result<(), hyper::Error>>);

impl Drop for ConnectionTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn forward(
    address: SocketAddr,
    mut request: Request,
    wait: Duration,
) -> Result<Response, ApiError> {
    prepare_request(&mut request, address)?;
    let socket = timeout(CONNECT_TIMEOUT, TcpStream::connect(address))
        .await
        .map_err(|_| UNAVAILABLE)?
        .map_err(|_| UNAVAILABLE)?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(socket))
        .await
        .map_err(|_| UNAVAILABLE)?;
    let task = ConnectionTask(tokio::spawn(connection));
    let response = timeout(wait, sender.send_request(request))
        .await
        .map_err(|_| UNAVAILABLE)?
        .map_err(|_| UNAVAILABLE)?;
    let (mut parts, incoming) = response.into_parts();
    if parts.status == StatusCode::SWITCHING_PROTOCOLS {
        return Err(UNAVAILABLE);
    }
    remove_connection_fields(&mut parts.headers).map_err(|_| UNAVAILABLE)?;
    parts
        .headers
        .retain(|name, _| !name.as_str().starts_with("access-control-"));

    // Once headers are visible a failure must break the stream, never turn it into a clean EOF.
    let body = Body::new(incoming).into_data_stream();
    let chunks = stream::try_unfold((body, task), move |(mut body, task)| async move {
        let next = timeout(wait, body.next())
            .await
            .map_err(|_| io::ErrorKind::TimedOut)?
            .transpose()
            .map_err(|_| io::ErrorKind::ConnectionAborted)?;
        Ok::<_, io::Error>(next.map(|bytes| (bytes, (body, task))))
    });
    Ok(Response::from_parts(parts, Body::from_stream(chunks)))
}

#[cfg(test)]
mod tests;
