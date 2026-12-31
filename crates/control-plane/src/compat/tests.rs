use std::future::pending;

use axum::{body::to_bytes, response::IntoResponse};
use tokio::{
    net::TcpListener,
    sync::{mpsc, oneshot},
};
use tower::ServiceExt;

use super::*;

async fn serve(app: Router) -> SocketAddr {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app).into_future());
    address
}

#[tokio::test]
async fn forwards_the_public_protocol_to_the_fixed_host() {
    let path = "/api/files/a%2Fb//c?name=x%20y&n=1&n=%2B&empty=";
    let (sent, mut received) = mpsc::unbounded_channel();
    let backend = serve(Router::new().fallback(move |request: Request| async move {
        sent.send(request.into_parts().0).unwrap();
        Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header("content-range", "bytes 1-3/8")
            .header("set-cookie", "session=one; HttpOnly")
            .header("set-cookie", "device=two; Secure")
            .header("connection", "Keep-Alive, X-Hop")
            .header("connection", "X-Second")
            .header("keep-alive", "timeout=5")
            .header("x-hop", "local")
            .header("x-second", "local")
            .header("access-control-allow-origin", "*")
            .body(Body::from("abc"))
            .unwrap()
    }))
    .await;
    let app = Router::new().fallback_service(routes(backend.port()));
    let peer: SocketAddr = "[::ffff:192.0.2.8]:1234".parse().unwrap();
    let request = Request::builder()
        .uri(path)
        .extension(ConnectInfo(peer))
        .header("host", "untrusted.invalid")
        .header("authorization", "Bearer original")
        .header("cookie", "session=old")
        .header("x-expected-user", "alice")
        .header("origin", "https://instance.test")
        .header("range", "bytes=1-3")
        .header("if-range", "etag")
        .header("connection", "Keep-Alive, If-Match")
        .header("if-match", "local")
        .header("proxy-authorization", "local")
        .header("forwarded", "for=192.0.2.1")
        .header("x-forwarded-for", "192.0.2.1")
        .header("x-forwarded-host", "untrusted.invalid")
        .header("x-real-ip", "192.0.2.1")
        .header("x-internal-identity", "admin")
        .header("x-user-id", "admin")
        .header("x-role", "admin")
        .body(Body::empty())
        .unwrap();
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    let request = received.try_recv().unwrap();
    assert_eq!(request.uri, path);
    assert_eq!(request.headers["host"], backend.to_string());
    assert_eq!(request.headers["x-forwarded-for"], "192.0.2.8");
    assert_eq!(request.headers["authorization"], "Bearer original");
    assert_eq!(request.headers["cookie"], "session=old");
    assert_eq!(request.headers["x-expected-user"], "alice");
    assert_eq!(request.headers["origin"], "https://instance.test");
    assert_eq!(request.headers["range"], "bytes=1-3");
    assert_eq!(request.headers["if-range"], "etag");
    assert_eq!(request.headers.len(), 8);
    let headers = response.headers();
    assert_eq!(headers["content-range"], "bytes 1-3/8");
    let cookies: Vec<_> = headers.get_all("set-cookie").iter().collect();
    assert_eq!(cookies, ["session=one; HttpOnly", "device=two; Secure"]);
    for name in [
        "connection",
        "keep-alive",
        "x-hop",
        "x-second",
        "access-control-allow-origin",
    ] {
        assert!(!headers.contains_key(name), "{name}");
    }
    assert_eq!(to_bytes(response.into_body(), 3).await.unwrap(), "abc");
}

#[tokio::test]
async fn refuses_external_targets_and_connection_based_identity_changes() {
    let app = routes(0);
    for (uri, connection) in [
        ("https://example.invalid/api", "close"),
        ("/api", "keep-alive, Authorization"),
        ("/api", "X-Expected-User"),
        ("/api", "Origin"),
    ] {
        let request = Request::get(uri)
            .header("connection", connection)
            .header("authorization", "Bearer invalid")
            .header("cookie", "session=other")
            .body(Body::empty())
            .unwrap();
        assert_eq!(app.clone().oneshot(request).await.unwrap().status(), 400);
    }
}

#[tokio::test]
async fn preserves_methods_and_returns_redirects_without_following_them() {
    let backend = serve(Router::new().fallback(|method: Method| async move {
        (
            StatusCode::TEMPORARY_REDIRECT,
            [("location", "/next"), ("x-method", method.as_str())],
        )
            .into_response()
    }))
    .await;
    let app = routes(backend.port());
    for method in [
        "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "PROPFIND",
    ] {
        let request = Request::builder()
            .uri("/")
            .method(method)
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 307);
        assert_eq!(response.headers()["location"], "/next");
        assert_eq!(response.headers()["x-method"], method);
    }
}

#[tokio::test]
async fn reframes_streaming_get_bodies_on_the_private_connection() {
    let backend = serve(Router::new().fallback(|request: Request| async move {
        to_bytes(request.into_body(), 16).await.unwrap()
    }))
    .await;
    let body = Body::from_stream(stream::iter([Ok::<_, io::Error>("query")]));
    let request = Request::get("/api/search").body(body).unwrap();
    let response = routes(backend.port()).oneshot(request).await.unwrap();
    assert_eq!(to_bytes(response.into_body(), 64).await.unwrap(), "query");
}

#[tokio::test]
async fn streams_ndjson_in_both_directions_before_the_upload_finishes() {
    let backend = serve(Router::new().fallback(|request: Request| async move {
        (
            [("content-type", "application/x-ndjson")],
            request.into_body(),
        )
    }))
    .await;
    let (resume, paused) = oneshot::channel();
    let first = stream::once(async { Ok::<_, io::Error>("1\n") });
    let second = stream::once(async move {
        paused.await.unwrap();
        Ok("2\n")
    });
    let request = Request::post("/api/light-apps/model")
        .body(Body::from_stream(first.chain(second)))
        .unwrap();
    timeout(Duration::from_secs(3), async {
        let response = routes(backend.port()).oneshot(request).await.unwrap();
        assert_eq!(response.headers()["content-type"], "application/x-ndjson");
        let mut body = response.into_body().into_data_stream();
        assert_eq!(body.next().await.unwrap().unwrap(), "1\n");
        resume.send(()).unwrap();
        assert_eq!(body.next().await.unwrap().unwrap(), "2\n");
        assert!(body.next().await.is_none());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn cancellation_and_timeouts_close_the_private_connection() {
    let (sent, mut received) = mpsc::unbounded_channel();
    let backend = serve(Router::new().fallback(move |request: Request| async move {
        let (guard, closed) = oneshot::channel::<()>();
        sent.send(closed).unwrap();
        if request.uri().path() == "/wait" {
            pending::<()>().await;
        }
        Body::from_stream(stream::once(async move {
            let _guard = guard;
            pending::<io::Result<&str>>().await
        }))
    }))
    .await;
    let wait = Duration::from_millis(300);
    for path in ["/wait", "/idle", "/drop"] {
        let request = Request::get(path).body(Body::empty()).unwrap();
        let result = forward(backend, request, wait).await;
        match path {
            "/wait" => assert_eq!(result.unwrap_err().0, StatusCode::SERVICE_UNAVAILABLE),
            "/idle" => assert!(to_bytes(result.unwrap().into_body(), 16).await.is_err()),
            _ => drop(result.unwrap()),
        }
        let closed = received.try_recv().unwrap();
        assert!(
            timeout(Duration::from_secs(2), closed)
                .await
                .unwrap()
                .is_err()
        );
    }
}

#[tokio::test]
async fn lost_upstream_returns_a_generic_503_without_credentials() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let app = routes(listener.local_addr().unwrap().port());
    let request = Request::post("/api?private=secret")
        .header("authorization", "Bearer secret")
        .body(Body::from("secret"))
        .unwrap();
    let (response, ()) = tokio::join!(app.oneshot(request), async {
        drop(listener.accept().await.unwrap())
    });
    let response = response.unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = to_bytes(response.into_body(), 256).await.unwrap();
    assert!(!std::str::from_utf8(&body).unwrap().contains("secret"));
}
