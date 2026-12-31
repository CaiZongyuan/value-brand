use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json,
    body::to_bytes,
    extract::{ConnectInfo, Request, State},
    http::{HeaderMap, StatusCode, header::RETRY_AFTER},
    response::IntoResponse,
    routing::{MethodRouter, post},
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    task::spawn_blocking,
};

use super::{ApiError, BODY_LIMIT, INTERNAL_ERROR, ResultBody, Snapshot, TOO_LARGE};

const WINDOW: Duration = Duration::from_secs(60);

fn client_address(peer: IpAddr, headers: &HeaderMap) -> IpAddr {
    // Only the bundled loopback proxy appends the trusted address to X-Forwarded-For.
    let address = peer.to_canonical();
    if (address == Ipv4Addr::LOCALHOST || address == Ipv6Addr::LOCALHOST)
        && let Some(forwarded) = headers
            .get_all("x-forwarded-for")
            .iter()
            .next_back()
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.rsplit(',').next())
            .and_then(|value| value.trim().parse::<IpAddr>().ok())
    {
        return forwarded.to_canonical();
    }
    address
}

struct Window {
    start: Instant,
    attempts: HashMap<Option<IpAddr>, u8>,
    total: u8,
}

pub(super) struct Limits {
    window: Mutex<Window>,
    slots: Arc<Semaphore>,
}

impl Limits {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            window: Mutex::new(Window {
                start: Instant::now(),
                attempts: HashMap::new(),
                total: 0,
            }),
            slots: Arc::new(Semaphore::new(4)),
        })
    }

    fn reserve(&self, address: Option<IpAddr>, now: Instant) -> Result<OwnedSemaphorePermit, u64> {
        let mut window = self.window.lock().map_err(|_| 2u64)?;
        let elapsed = now.duration_since(window.start);
        if window.total == 0 || elapsed >= WINDOW {
            window.start = now;
            window.total = 0;
            window.attempts.clear();
        }
        if window.total >= 120 || window.attempts.get(&address).copied().unwrap_or(0) >= 12 {
            return Err((WINDOW - elapsed).as_secs_f64().ceil() as u64);
        }
        let permit = self.slots.clone().try_acquire_owned().map_err(|_| 2u64)?;
        *window.attempts.entry(address).or_default() += 1;
        window.total += 1;
        Ok(permit)
    }

    pub fn post(
        self: &Arc<Self>,
        handle: fn(&Snapshot, &[u8]) -> ResultBody,
    ) -> MethodRouter<Snapshot> {
        let limits = self.clone();
        post(
            move |State(state): State<Snapshot>, request: Request| async move {
                let peer = request.extensions().get::<ConnectInfo<SocketAddr>>();
                let address =
                    peer.map(|ConnectInfo(socket)| client_address(socket.ip(), request.headers()));
                // Buffer before reserving a slot. A dropped HTTP request must not free a running KDF's slot.
                let body = to_bytes(request.into_body(), BODY_LIMIT)
                    .await
                    .map_err(|_| TOO_LARGE)?;
                let permit = match limits.reserve(address, Instant::now()) {
                    Ok(permit) => permit,
                    Err(seconds) => {
                        return Ok((
                            [(RETRY_AFTER, seconds.to_string())],
                            ApiError(StatusCode::TOO_MANY_REQUESTS, INTERNAL_ERROR.1),
                        )
                            .into_response());
                    }
                };
                spawn_blocking(move || {
                    let _permit = permit;
                    handle(&state, &body).map(|value| Json(value).into_response())
                })
                .await
                .map_err(|_| INTERNAL_ERROR)?
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_loopback_proxy_can_supply_the_last_forwarded_address() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "192.0.2.1, 192.0.2.2".parse().unwrap());
        for peer in ["192.0.2.3", "127.0.0.2"] {
            let address = peer.parse().unwrap();
            assert_eq!(client_address(address, &headers), address);
        }
        for peer in ["127.0.0.1", "::1", "::ffff:127.0.0.1"] {
            let address = client_address(peer.parse().unwrap(), &headers);
            assert_eq!(address, Ipv4Addr::new(192, 0, 2, 2));
        }
    }

    #[test]
    fn concurrent_slots_survive_window_reset_and_rejections_do_not_spend_attempts() {
        let limits = Limits::new();
        let now = Instant::now();
        let permits: Vec<_> = (0..4).map(|_| limits.reserve(None, now).unwrap()).collect();
        let start = now + WINDOW;
        assert_eq!(limits.reserve(None, start).unwrap_err(), 2);
        drop(permits);
        for _ in 0..12 {
            drop(limits.reserve(None, start).unwrap());
        }
        assert_eq!(limits.reserve(None, start).unwrap_err(), 60);
        for i in 0..108 {
            let address = Ipv4Addr::new(192, 0, 2, i);
            drop(limits.reserve(Some(address.into()), start).unwrap());
        }
        let fresh = Some(Ipv6Addr::LOCALHOST.into());
        let last_tick = start + WINDOW - Duration::from_millis(1);
        assert_eq!(limits.reserve(fresh, last_tick).unwrap_err(), 1);
        assert!(limits.reserve(fresh, start + WINDOW).is_ok());
    }
}
