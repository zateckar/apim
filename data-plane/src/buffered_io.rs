//! Transport wrappers: a userspace read buffer under rustls, and a write-stall limit on both legs.
//!
//! rustls asks its transport for at most 4 KiB per read (`DeframerVecBuffer::prepare_read`), so a
//! full 16 KiB TLS record costs about four `read` system calls. At the four-vCPU target the origin
//! leg alone carries several hundred megabytes per second of TLS in each direction, and system
//! time was a third of the gateway's CPU. Reading the socket in 64 KiB blocks and serving rustls
//! from memory turns those calls into one copy per block. Writes pass straight through: rustls
//! already coalesces records into vectored writes.

use crate::names::Names;
use hyper::Uri;
use hyper_util::{
    client::legacy::connect::{Connected, Connection, HttpConnector},
    rt::TokioIo,
};
use std::{
    future::Future,
    io,
    pin::Pin,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, BufReader, ReadBuf},
    net::TcpStream,
    time::Sleep,
};

const READ_BLOCK: usize = 64 << 10;

/// A TCP stream whose reads are served from a 64 KiB buffer.
pub struct BufferedTcp(BufReader<TcpStream>);

impl BufferedTcp {
    pub fn new(stream: TcpStream) -> Self {
        Self(BufReader::with_capacity(READ_BLOCK, stream))
    }
}

impl AsyncRead for BufferedTcp {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

impl AsyncWrite for BufferedTcp {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(self.0.get_mut()).poll_write(cx, data)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(self.0.get_mut()).poll_write_vectored(cx, data)
    }

    fn is_write_vectored(&self) -> bool {
        self.0.get_ref().is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(self.0.get_mut()).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(self.0.get_mut()).poll_shutdown(cx)
    }
}

impl Connection for BufferedTcp {
    fn connected(&self) -> Connected {
        self.0.get_ref().connected()
    }
}

/// Fails a connection whose peer accepts no written byte for `limit`.
///
/// A client that stops reading parks the response it is owed, and a validated response holds its
/// blocking-budget bytes until the last byte is written (review: slow readers). The timer runs only
/// while a write or flush is pending, so an idle keep-alive connection or a quiet WebSocket is
/// never closed by it; any progress restarts it.
pub struct WriteStall<T> {
    inner: T,
    limit: Duration,
    timer: Option<Pin<Box<Sleep>>>,
}

impl<T> WriteStall<T> {
    pub fn new(inner: T, limit: Duration) -> Self {
        Self {
            inner,
            limit,
            timer: None,
        }
    }

    fn settle<R>(
        &mut self,
        cx: &mut Context<'_>,
        result: Poll<io::Result<R>>,
    ) -> Poll<io::Result<R>> {
        if result.is_ready() {
            self.timer = None;
            return result;
        }
        let limit = self.limit;
        let timer = self
            .timer
            .get_or_insert_with(|| Box::pin(tokio::time::sleep(limit)));
        if timer.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "peer accepted no bytes",
            )));
        }
        Poll::Pending
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for WriteStall<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for WriteStall<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        let result = Pin::new(&mut self.inner).poll_write(cx, data);
        self.settle(cx, result)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let result = Pin::new(&mut self.inner).poll_write_vectored(cx, data);
        self.settle(cx, result)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let result = Pin::new(&mut self.inner).poll_flush(cx);
        self.settle(cx, result)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

impl<T: Connection> Connection for WriteStall<T> {
    fn connected(&self) -> Connected {
        self.inner
            .connected()
            .extra(crate::origin_client::Served::default())
    }
}

/// How long an origin may accept no request byte: the longest `timeoutMs` a route can have
/// (`MAX_TIMEOUT_MS` in `shared/policy.ts`), so no exchange still waiting for its answer is cut by it. It is
/// what ends an upload whose origin answered early and then stopped reading: hyper does not poll a body while
/// its socket is full, so the upload's own deadline never ran, and the exchange kept its slots until the
/// origin closed (review 2026-12-23, round 2).
const ORIGIN_WRITE_STALL: Duration = Duration::from_secs(if cfg!(test) { 12 } else { 240 });

type Connecting<T> = Pin<
    Box<dyn Future<Output = Result<TokioIo<T>, Box<dyn std::error::Error + Send + Sync>>> + Send>,
>;

/// `HttpConnector` whose connections have the write-stall limit.
#[derive(Clone)]
pub struct OriginConnector(pub HttpConnector<Names>);

impl tower_service::Service<Uri> for OriginConnector {
    type Response = TokioIo<WriteStall<TcpStream>>;
    type Error = Box<dyn std::error::Error + Send + Sync>;
    type Future = Connecting<WriteStall<TcpStream>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.0.poll_ready(cx).map_err(Into::into)
    }

    fn call(&mut self, uri: Uri) -> Self::Future {
        let connecting = self.0.call(uri);
        Box::pin(async move {
            let stream = connecting.await?.into_inner();
            Ok(TokioIo::new(WriteStall::new(stream, ORIGIN_WRITE_STALL)))
        })
    }
}

/// The same with the buffered transport, for the TLS connector to wrap.
#[derive(Clone)]
pub struct BufferedConnector(pub HttpConnector<Names>);

impl tower_service::Service<Uri> for BufferedConnector {
    type Response = TokioIo<WriteStall<BufferedTcp>>;
    type Error = Box<dyn std::error::Error + Send + Sync>;
    type Future = Connecting<WriteStall<BufferedTcp>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.0.poll_ready(cx).map_err(Into::into)
    }

    fn call(&mut self, uri: Uri) -> Self::Future {
        let connecting = self.0.call(uri);
        Box::pin(async move {
            let stream = connecting.await?.into_inner();
            Ok(TokioIo::new(WriteStall::new(
                BufferedTcp::new(stream),
                ORIGIN_WRITE_STALL,
            )))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn a_peer_that_stops_reading_fails_the_write_and_an_idle_one_does_not() {
        let (near, mut far) = tokio::io::duplex(1024);
        let mut guarded = WriteStall::new(near, Duration::from_millis(100));
        // Idle longer than the limit: nothing is pending, so nothing fails.
        tokio::time::sleep(Duration::from_millis(200)).await;
        guarded.write_all(&[1; 512]).await.unwrap();
        let mut read = [0; 512];
        far.read_exact(&mut read).await.unwrap();
        // Now the peer stops reading and the pipe fills.
        let started = std::time::Instant::now();
        let error = guarded.write_all(&[2; 8192]).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() >= Duration::from_millis(100));
    }

    #[tokio::test]
    async fn a_slow_reader_that_keeps_reading_is_not_cut() {
        let (near, mut far) = tokio::io::duplex(1024);
        let mut guarded = WriteStall::new(near, Duration::from_millis(100));
        let reader = tokio::spawn(async move {
            let mut buf = [0; 256];
            let mut total = 0;
            while total < 4096 {
                tokio::time::sleep(Duration::from_millis(30)).await;
                total += far.read(&mut buf).await.unwrap();
            }
        });
        guarded.write_all(&[3; 4096]).await.unwrap();
        reader.await.unwrap();
    }
}
