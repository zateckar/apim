//! The HTTP client of every outbound leg: pooled connections, and one resend of a safe request when a pooled
//! connection turns out to be dead.
//!
//! A backend may close an idle connection at the moment a request is written to it, and one that lost its host
//! never closes the connections it had. Either cost a request each, a 502 although the backend was well
//! (reports/gateway-capacity.md, 2026-12-23). hyper-util sends again only what never reached the socket.
use crate::{Body, names::Names};
use hyper::{Method, Request, Response, body::Body as _, body::Incoming, header};
use hyper_util::{
    client::legacy::{
        Client, Error,
        connect::{Connect, HttpConnector},
    },
    rt::{TokioExecutor, TokioTimer},
};
use std::{
    error::Error as _,
    io,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering::Relaxed},
    },
    time::Duration,
};

/// Whether a connection has answered a request. Attached to each one by its transport (`buffered_io`).
#[derive(Clone, Default)]
pub struct Served(Arc<AtomicBool>);

#[derive(Clone)]
pub struct PooledClient<C> {
    pooled: Client<C, Body>,
    /// Keeps no connection: after one dead connection the next in the pool is likely dead too.
    fresh: Client<C, Body>,
}

/// What one HTTP/1.1 connection may read ahead, and so also the largest head it accepts, the same as the ingress
/// passes on. A connection that has carried a large body keeps this much: at hyper's 408 KiB, two thousand of
/// them on each side held 1.8 GB that no budget counts (reports/gateway-capacity.md, "Large bodies and slow
/// backends").
pub const READ_BUFFER: usize = 64 << 10;

pub fn connector() -> HttpConnector<Names> {
    let mut connector = HttpConnector::new_with_resolver(Names::shared());
    connector.set_nodelay(true);
    connector.set_connect_timeout(Some(Duration::from_secs(10)));
    connector
}

impl<C: Connect + Clone + Send + Sync + 'static> PooledClient<C> {
    pub fn new(connector: C) -> Self {
        let client = |idle| {
            Client::builder(TokioExecutor::new())
                .pool_timer(TokioTimer::new())
                .http1_max_buf_size(READ_BUFFER)
                .pool_max_idle_per_host(idle)
                .pool_idle_timeout(Duration::from_secs(90))
                .build(connector.clone())
        };
        Self {
            pooled: client(128),
            fresh: client(0),
        }
    }

    pub async fn request(&self, request: Request<Body>) -> Result<Response<Incoming>, Error> {
        let again = copy_of_safe(&request);
        match self.pooled.request(request).await {
            Ok(mut response) => {
                if let Some(served) = response.extensions_mut().remove::<Served>() {
                    served.0.store(true, Relaxed);
                }
                Ok(response)
            }
            Err(error) => match again {
                Some(request) if died_in_the_pool(&error) => self.fresh.request(request).await,
                _ => Err(error),
            },
        }
    }
}

/// RFC 9110 section 9.2.1's safe methods without a body. A WebSocket's upgrade is opened once.
fn copy_of_safe(request: &Request<Body>) -> Option<Request<Body>> {
    let safe = matches!(
        *request.method(),
        Method::GET | Method::HEAD | Method::OPTIONS
    );
    if !safe || !request.body().is_end_stream() || request.headers().contains_key(header::UPGRADE) {
        return None;
    }
    let mut copy = Request::new(crate::full(bytes::Bytes::new()));
    *copy.method_mut() = request.method().clone();
    *copy.uri_mut() = request.uri().clone();
    *copy.version_mut() = request.version();
    *copy.headers_mut() = request.headers().clone();
    Some(copy)
}

/// The connection had answered before and closed without a word of this answer. A new connection that does so is the
/// backend's failure, and so is an answer that cannot be parsed.
fn died_in_the_pool(error: &Error) -> bool {
    let mut attached = hyper::http::Extensions::new();
    if let Some(connected) = error.connect_info() {
        connected.get_extras(&mut attached);
    }
    let served = attached
        .get::<Served>()
        .is_some_and(|served| served.0.load(Relaxed));
    let Some(cause) = error
        .source()
        .and_then(|cause| cause.downcast_ref::<hyper::Error>())
    else {
        return false;
    };
    let closed = cause
        .source()
        .and_then(|cause| cause.downcast_ref::<io::Error>())
        .is_some_and(|cause| {
            use io::ErrorKind::{BrokenPipe, ConnectionAborted, ConnectionReset, NotConnected};
            matches!(
                cause.kind(),
                ConnectionReset | ConnectionAborted | BrokenPipe | NotConnected
            )
        });
    served && (cause.is_incomplete_message() || cause.is_closed() || cause.is_canceled() || closed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{client, full};
    use bytes::Bytes;
    use std::sync::atomic::AtomicUsize;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    /// A backend whose first `dying` connections answer `answers` requests and close on the next one unanswered.
    async fn backend(dying: usize, answers: usize) -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}/", listener.local_addr().unwrap());
        let received = Arc::new(AtomicUsize::new(0));
        let count = received.clone();
        tokio::spawn(async move {
            let mut connection = 0;
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let dies = connection < dying;
                connection += 1;
                let count = count.clone();
                tokio::spawn(async move {
                    let mut request = [0; 4096];
                    let mut served = 0;
                    while socket.read(&mut request).await.is_ok_and(|read| read > 0) {
                        count.fetch_add(1, Relaxed);
                        if dies && served == answers {
                            return;
                        }
                        served += 1;
                        let answer = b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n";
                        socket.write_all(answer).await.unwrap();
                    }
                });
            }
        });
        (origin, received)
    }

    fn request(method: Method, origin: &str, body: &'static str) -> Request<Body> {
        Request::builder()
            .method(method)
            .uri(origin)
            .body(full(Bytes::from(body)))
            .unwrap()
    }

    #[tokio::test]
    async fn a_safe_request_on_a_pooled_connection_that_died_is_sent_once_more() {
        let (origin, received) = backend(1, 1).await;
        let client = client();
        let get = || client.request(request(Method::GET, &origin, ""));
        assert_eq!(get().await.unwrap().status(), 200);
        assert_eq!(get().await.unwrap().status(), 200);
        assert_eq!(received.load(Relaxed), 3);
    }

    #[tokio::test]
    async fn an_unsafe_request_is_never_sent_twice() {
        let (origin, received) = backend(1, 1).await;
        let client = client();
        let first = client.request(request(Method::GET, &origin, "")).await;
        assert_eq!(first.unwrap().status(), 200);
        let post = client.request(request(Method::POST, &origin, "{}")).await;
        assert!(post.is_err());
        assert_eq!(received.load(Relaxed), 2);
    }

    #[tokio::test]
    async fn a_backend_that_closes_a_new_connection_unanswered_is_asked_once() {
        let (origin, received) = backend(usize::MAX, 0).await;
        let get = client().request(request(Method::GET, &origin, "")).await;
        assert!(get.is_err());
        assert_eq!(received.load(Relaxed), 1);
    }
}
