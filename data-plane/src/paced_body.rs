//! A validated response on an HTTP/2 stream, handed to hyper in chunks under a stall watchdog.
//!
//! On HTTP/1.1 a client that stops reading stops the socket, and `buffered_io::WriteStall` closes
//! it. On HTTP/2 one stream can stop while the connection keeps moving: hyper polls a body only
//! when the stream has send capacity, so nothing in the request path notices, and a response
//! handed over as one frame sat in the h2 send buffer with its blocking-budget bytes until the
//! connection closed (review: slow readers). Here the buffer stays with this body and leaves in
//! 64 KiB copies as the client takes them; a watchdog drops the buffer, and with it the charge,
//! when no chunk has been taken for the stall limit, and the next poll resets the stream. A copy
//! costs one memcpy per byte; a slice would keep the whole allocation alive inside h2.

use crate::BoxError;
use bytes::{Buf, Bytes};
use hyper::body::{Body, Frame, SizeHint};
use std::{
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::Duration,
};
use tokio::{sync::oneshot, time::Instant};

const CHUNK: usize = 64 << 10;

struct State {
    rest: Option<Bytes>,
    progress: Instant,
    stalled: bool,
}

pub struct Paced {
    state: Arc<Mutex<State>>,
    /// Dropped with the body, which ends the watchdog. It used to sleep out its limit first, so at a
    /// thousand responses a second some thirty thousand of them were waiting for nothing (review
    /// 2026-12-23, slice 8).
    _watched: oneshot::Sender<()>,
}

impl Paced {
    pub fn new(body: Bytes, limit: Duration) -> Self {
        let state = Arc::new(Mutex::new(State {
            rest: (!body.is_empty()).then_some(body),
            progress: Instant::now(),
            stalled: false,
        }));
        let watched = Arc::downgrade(&state);
        let (body, mut gone) = oneshot::channel::<()>();
        tokio::spawn(async move {
            let mut due = Instant::now() + limit;
            loop {
                tokio::select! {
                    () = tokio::time::sleep_until(due) => {}
                    _ = &mut gone => return,
                }
                let Some(state) = watched.upgrade() else {
                    return;
                };
                let mut state = state.lock().expect("paced body");
                if state.rest.is_none() {
                    return;
                }
                due = state.progress + limit;
                if due <= Instant::now() {
                    state.rest = None;
                    state.stalled = true;
                    return;
                }
            }
        });
        Self {
            state,
            _watched: body,
        }
    }
}

impl Body for Paced {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
        let mut state = self.state.lock().expect("paced body");
        if state.stalled {
            return Poll::Ready(Some(Err("client accepted no response bytes".into())));
        }
        let Some(rest) = state.rest.as_mut() else {
            return Poll::Ready(None);
        };
        let chunk = Bytes::copy_from_slice(&rest[..rest.len().min(CHUNK)]);
        rest.advance(chunk.len());
        if rest.is_empty() {
            state.rest = None;
        }
        state.progress = Instant::now();
        Poll::Ready(Some(Ok(Frame::data(chunk))))
    }

    fn is_end_stream(&self) -> bool {
        let state = self.state.lock().expect("paced body");
        state.rest.is_none() && !state.stalled
    }

    fn size_hint(&self) -> SizeHint {
        let state = self.state.lock().expect("paced body");
        SizeHint::with_exact(state.rest.as_ref().map_or(0, |rest| rest.len() as u64))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    struct Owner(Arc<AtomicUsize>, Vec<u8>);
    impl AsRef<[u8]> for Owner {
        fn as_ref(&self) -> &[u8] {
            &self.1
        }
    }
    impl Drop for Owner {
        fn drop(&mut self) {
            self.0.fetch_add(1, SeqCst);
        }
    }

    #[tokio::test]
    async fn a_reading_client_gets_every_byte_in_chunks() {
        let data = (0..200_000u32).map(|n| n as u8).collect::<Vec<_>>();
        let mut body = Paced::new(Bytes::from(data.clone()), Duration::from_secs(1));
        let mut received = Vec::new();
        let mut frames = 0;
        while let Some(frame) = body.frame().await {
            let chunk = frame.unwrap().into_data().unwrap();
            assert!(chunk.len() <= CHUNK);
            received.extend_from_slice(&chunk);
            frames += 1;
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(received, data);
        assert_eq!(frames, 4);
    }

    #[tokio::test]
    async fn the_watchdog_ends_with_the_body() {
        let running = || {
            tokio::runtime::Handle::current()
                .metrics()
                .num_alive_tasks()
        };
        let before = running();
        let body = Paced::new(Bytes::from_static(b"answer"), Duration::from_secs(600));
        assert_eq!(running(), before + 1);
        drop(body);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(running(), before);
    }

    #[tokio::test]
    async fn a_stalled_stream_releases_the_buffer_and_then_fails() {
        let dropped = Arc::new(AtomicUsize::new(0));
        let owner = Owner(dropped.clone(), vec![7; 300_000]);
        let mut body = Paced::new(Bytes::from_owner(owner), Duration::from_millis(100));
        let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
        assert_eq!(first.len(), CHUNK);
        assert_eq!(dropped.load(SeqCst), 0);
        tokio::time::sleep(Duration::from_millis(400)).await;
        // The watchdog dropped the allocation although the body itself is still alive.
        assert_eq!(dropped.load(SeqCst), 1);
        assert!(body.frame().await.unwrap().is_err());
    }
}
