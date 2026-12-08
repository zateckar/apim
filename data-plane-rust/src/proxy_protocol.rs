//! PROXY protocol v1 and v2 on the trusted clear loopback listener.
//!
//! A front that only terminates TLS (HAProxy `mode tcp`, NGINX `stream`) forwards the decrypted
//! connection unchanged, so the gateway's HTTP/2 flow control, multiplexing and body admission
//! are its own, as with direct TLS: the four-vCPU runs behind HTTP-mode NGINX and HAProxy lost
//! 120-160 requests a second to the proxy's per-connection event loop, and the TLS-only front did
//! not (four-vCPU lab, 2026-12-06; reports/gateway-capacity.md). Such a front parses no HTTP,
//! so it can neither overwrite `X-Forwarded-For` nor strip a client's certificate headers; the
//! client's address, its scheme and the certificate the front verified arrive in this header
//! instead.
//!
//! The header is optional on each connection so that a local health probe needs none. A
//! connection without one is served with every forwarded and certificate header removed, never
//! with what the client wrote (see `Proxied::rewrite` in main.rs).

use bytes::{Buf, Bytes, BytesMut};
use std::{
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    pin::Pin,
    task::{Context, Poll},
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};

const V2_SIGNATURE: &[u8; 12] = b"\r\n\r\n\0\r\nQUIT\n";
const V1_PREFIX: &[u8; 6] = b"PROXY ";
/// The v1 specification's longest line, CRLF included.
const V1_MAX: usize = 107;
/// A distinguished name, an issuer, a fingerprint and the SANs fit comfortably; a longer TLV
/// block is refused rather than buffered.
const V2_MAX: usize = 16 + 8192;
const PP2_TYPE_SSL: u8 = 0x20;
const PP2_CLIENT_SSL: u8 = 0x01;
const PP2_CLIENT_CERT_CONN: u8 = 0x02;
/// Custom TLVs in the range the specification reserves for applications (0xE0-0xEF): the
/// verified client certificate's subject DN, issuer DN, fingerprint and SANs, in that order.
pub const CERTIFICATE_TLVS: [u8; 4] = [0xE0, 0xE1, 0xE2, 0xE3];

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Header {
    pub source: Option<IpAddr>,
    /// The client reached the front over TLS. True unless a v2 SSL TLV says otherwise: a front
    /// exists here to terminate TLS, and v1 has no field for it.
    pub tls: bool,
    /// The SSL TLV reports a certificate presented on this connection and a verify result of 0.
    pub verified: bool,
    /// Subject DN, issuer DN, fingerprint, SANs, from `CERTIFICATE_TLVS`.
    pub certificate: [Option<String>; 4],
}

enum Step {
    Need(usize),
    Absent,
    Found(Option<Header>, usize),
}

/// Reads a PROXY header if the connection starts with one. `Ok((None, _))` is either no header
/// or a v2 LOCAL command (the proxy's own health check); the bytes read past the header are
/// replayed by the returned stream.
pub async fn accept<T: AsyncRead + Unpin>(
    mut socket: T,
) -> io::Result<(Option<Header>, Prefixed<T>)> {
    let mut buffer = BytesMut::with_capacity(512);
    loop {
        match classify(&buffer)? {
            Step::Need(length) => {
                buffer.reserve(length.saturating_sub(buffer.len()));
                while buffer.len() < length {
                    if socket.read_buf(&mut buffer).await? == 0 {
                        return Err(io::ErrorKind::UnexpectedEof.into());
                    }
                }
            }
            Step::Absent => return Ok((None, Prefixed::new(buffer.freeze(), socket))),
            Step::Found(header, consumed) => {
                buffer.advance(consumed);
                return Ok((header, Prefixed::new(buffer.freeze(), socket)));
            }
        }
    }
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn classify(buffer: &[u8]) -> io::Result<Step> {
    let length = buffer.len();
    if length == 0 {
        return Ok(Step::Need(1));
    }
    if buffer[..length.min(12)] == V2_SIGNATURE[..length.min(12)] {
        if length < 16 {
            return Ok(Step::Need(16));
        }
        if buffer[12] >> 4 != 2 {
            return Err(invalid("unsupported PROXY protocol version"));
        }
        let total = 16 + usize::from(u16::from_be_bytes([buffer[14], buffer[15]]));
        if total > V2_MAX {
            return Err(invalid("PROXY header too long"));
        }
        if length < total {
            return Ok(Step::Need(total));
        }
        return Ok(Step::Found(parse_v2(&buffer[..total])?, total));
    }
    if buffer[..length.min(6)] == V1_PREFIX[..length.min(6)] {
        if let Some(end) = buffer.windows(2).position(|pair| pair == b"\r\n") {
            return Ok(Step::Found(Some(parse_v1(&buffer[..end])?), end + 2));
        }
        if length >= V1_MAX {
            return Err(invalid("PROXY header too long"));
        }
        return Ok(Step::Need(length + 1));
    }
    Ok(Step::Absent)
}

fn parse_v1(line: &[u8]) -> io::Result<Header> {
    let line = std::str::from_utf8(line).map_err(|_| invalid("PROXY header is not ASCII"))?;
    let fields: Vec<&str> = line.split(' ').collect();
    let source = match fields.get(1).copied() {
        Some("UNKNOWN") => None,
        Some(family @ ("TCP4" | "TCP6")) if fields.len() == 6 => {
            let source: IpAddr = fields[2]
                .parse()
                .map_err(|_| invalid("PROXY source address"))?;
            fields[4]
                .parse::<u16>()
                .map_err(|_| invalid("PROXY source port"))?;
            if source.is_ipv4() != (family == "TCP4") {
                return Err(invalid("PROXY address family"));
            }
            Some(source)
        }
        _ => return Err(invalid("PROXY header")),
    };
    Ok(Header {
        source,
        tls: true,
        ..Header::default()
    })
}

fn parse_v2(block: &[u8]) -> io::Result<Option<Header>> {
    match block[12] & 0x0F {
        // LOCAL: the receiver uses the real endpoints and ignores the rest.
        0 => return Ok(None),
        1 => {}
        _ => return Err(invalid("unsupported PROXY command")),
    }
    let body = &block[16..];
    let (source, addresses) = match block[13] >> 4 {
        0 => (None, 0),
        1 => {
            let address = body
                .get(..4)
                .ok_or_else(|| invalid("PROXY address block"))?;
            (
                Some(IpAddr::V4(Ipv4Addr::from(
                    <[u8; 4]>::try_from(address).unwrap(),
                ))),
                12,
            )
        }
        2 => {
            let address = body
                .get(..16)
                .ok_or_else(|| invalid("PROXY address block"))?;
            (
                Some(IpAddr::V6(Ipv6Addr::from(
                    <[u8; 16]>::try_from(address).unwrap(),
                ))),
                36,
            )
        }
        3 => (None, 216),
        _ => return Err(invalid("unsupported PROXY address family")),
    };
    let mut tlvs = body
        .get(addresses..)
        .ok_or_else(|| invalid("PROXY address block"))?;
    let mut header = Header {
        source,
        tls: true,
        ..Header::default()
    };
    while !tlvs.is_empty() {
        if tlvs.len() < 3 {
            return Err(invalid("PROXY TLV"));
        }
        let kind = tlvs[0];
        let length = usize::from(u16::from_be_bytes([tlvs[1], tlvs[2]]));
        let value = tlvs
            .get(3..3 + length)
            .ok_or_else(|| invalid("PROXY TLV"))?;
        tlvs = &tlvs[3 + length..];
        if kind == PP2_TYPE_SSL {
            if value.len() < 5 {
                return Err(invalid("PROXY SSL TLV"));
            }
            let client = value[0];
            let verify = u32::from_be_bytes([value[1], value[2], value[3], value[4]]);
            header.tls = client & PP2_CLIENT_SSL != 0;
            header.verified = header.tls && client & PP2_CLIENT_CERT_CONN != 0 && verify == 0;
        } else if let Some(slot) = CERTIFICATE_TLVS.iter().position(|&tlv| tlv == kind) {
            // An empty value is the front saying there is no certificate, not an empty name.
            header.certificate[slot] = std::str::from_utf8(value)
                .ok()
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
        }
    }
    Ok(Some(header))
}

/// A stream that yields the bytes read past the PROXY header before reading the socket again.
pub struct Prefixed<T> {
    prefix: Bytes,
    inner: T,
}

impl<T> Prefixed<T> {
    fn new(prefix: Bytes, inner: T) -> Self {
        Self { prefix, inner }
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for Prefixed<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if !self.prefix.is_empty() {
            let length = self.prefix.len().min(buffer.remaining());
            buffer.put_slice(&self.prefix.split_to(length));
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_read(context, buffer)
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Prefixed<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(context, buffer)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffers: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write_vectored(context, buffers)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(context)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(context)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    async fn read_all(input: &[u8]) -> (io::Result<Option<Header>>, Vec<u8>) {
        let (mut client, server) = tokio::io::duplex(64 << 10);
        client.write_all(input).await.unwrap();
        drop(client);
        match accept(server).await {
            Ok((header, mut rest)) => {
                let mut tail = Vec::new();
                rest.read_to_end(&mut tail).await.unwrap();
                (Ok(header), tail)
            }
            Err(error) => (Err(error), Vec::new()),
        }
    }

    fn v2(command: u8, family: u8, addresses: &[u8], tlvs: &[(u8, Vec<u8>)]) -> Vec<u8> {
        let mut body = addresses.to_vec();
        for (kind, value) in tlvs {
            body.push(*kind);
            body.extend_from_slice(&(value.len() as u16).to_be_bytes());
            body.extend_from_slice(value);
        }
        let mut block = V2_SIGNATURE.to_vec();
        block.extend_from_slice(&[0x20 | command, family]);
        block.extend_from_slice(&(body.len() as u16).to_be_bytes());
        block.extend_from_slice(&body);
        block
    }

    fn tcp4(source: [u8; 4]) -> Vec<u8> {
        let mut addresses = source.to_vec();
        addresses.extend_from_slice(&[127, 0, 0, 1, 0xC3, 0x50, 0x01, 0xBB]);
        addresses
    }

    #[tokio::test]
    async fn a_v2_header_carries_the_client_and_its_verified_certificate() {
        let mut ssl = vec![PP2_CLIENT_SSL | PP2_CLIENT_CERT_CONN, 0, 0, 0, 0];
        // A sub-TLV (the TLS version) inside the SSL TLV is ignored.
        ssl.extend_from_slice(&[0x21, 0, 7]);
        ssl.extend_from_slice(b"TLSv1.3");
        let mut input = v2(
            1,
            0x11,
            &tcp4([203, 0, 113, 7]),
            &[
                (PP2_TYPE_SSL, ssl),
                (0xE0, b"CN=Alice\\, QA,O=Lab".to_vec()),
                (0xE1, b"CN=CA".to_vec()),
                (0xE2, b"AB12".to_vec()),
                (0xE3, Vec::new()),
                (0x04, b"ignored".to_vec()),
            ],
        );
        input.extend_from_slice(b"PRI * HTTP/2.0\r\n");
        let (header, rest) = read_all(&input).await;
        let header = header.unwrap().unwrap();
        assert_eq!(header.source, Some("203.0.113.7".parse().unwrap()));
        assert!(header.tls && header.verified);
        assert_eq!(
            header.certificate[0].as_deref(),
            Some("CN=Alice\\, QA,O=Lab")
        );
        assert_eq!(header.certificate[1].as_deref(), Some("CN=CA"));
        assert_eq!(header.certificate[2].as_deref(), Some("AB12"));
        assert_eq!(header.certificate[3], None);
        assert_eq!(rest, b"PRI * HTTP/2.0\r\n");
    }

    #[tokio::test]
    async fn a_certificate_that_failed_verification_or_was_not_presented_is_not_verified() {
        for (client, verify) in [
            (PP2_CLIENT_SSL | PP2_CLIENT_CERT_CONN, 20u32),
            (PP2_CLIENT_SSL, 0),
        ] {
            let mut ssl = vec![client];
            ssl.extend_from_slice(&verify.to_be_bytes());
            let input = v2(1, 0x11, &tcp4([10, 0, 0, 1]), &[(PP2_TYPE_SSL, ssl)]);
            let header = read_all(&input).await.0.unwrap().unwrap();
            assert!(header.tls && !header.verified);
        }
        let input = v2(
            1,
            0x11,
            &tcp4([10, 0, 0, 1]),
            &[(PP2_TYPE_SSL, vec![0, 0, 0, 0, 0])],
        );
        let header = read_all(&input).await.0.unwrap().unwrap();
        assert!(!header.tls && !header.verified);
    }

    #[tokio::test]
    async fn v1_ipv6_local_and_absent_headers() {
        let (header, rest) =
            read_all(b"PROXY TCP6 2001:db8::5 ::1 50000 443\r\nGET / HTTP/1.1\r\n").await;
        let header = header.unwrap().unwrap();
        assert_eq!(header.source, Some("2001:db8::5".parse().unwrap()));
        assert!(header.tls && !header.verified);
        assert_eq!(rest, b"GET / HTTP/1.1\r\n");

        let mut addresses = [0u8; 36];
        addresses[15] = 9;
        let header = read_all(&v2(1, 0x21, &addresses, &[])).await.0.unwrap();
        assert_eq!(header.unwrap().source, Some("::9".parse().unwrap()));

        let (header, rest) = read_all(&[v2(0, 0, &[], &[]), b"x".to_vec()].concat()).await;
        assert_eq!(header.unwrap(), None);
        assert_eq!(rest, b"x");

        // A health probe without a header reaches HTTP intact; the HTTP/2 preface shares a "PR"
        // with v1 and must still be replayed whole.
        for probe in [
            &b"GET /healthz HTTP/1.1\r\n\r\n"[..],
            b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n",
        ] {
            let (header, rest) = read_all(probe).await;
            assert_eq!(header.unwrap(), None);
            assert_eq!(rest, probe);
        }
    }

    #[tokio::test]
    async fn malformed_and_truncated_headers_close_the_connection() {
        let mut long = V2_SIGNATURE.to_vec();
        long.extend_from_slice(&[0x21, 0x11, 0xFF, 0xFF]);
        let mut bad_tlv = v2(1, 0x11, &tcp4([10, 0, 0, 1]), &[]);
        bad_tlv[15] += 3;
        bad_tlv.extend_from_slice(&[0xE0, 0, 9]);
        for input in [
            long,
            bad_tlv,
            b"PROXY TCP4 2001:db8::5 10.0.0.1 1 2\r\n".to_vec(),
            b"PROXY TCP4 10.0.0.1\r\n".to_vec(),
            [b"PROXY TCP4 ".as_slice(), &[b'1'; 120]].concat(),
            b"PROXY TCP4 10.0.0.1 10.0.0.2 1".to_vec(),
            V2_SIGNATURE[..10].to_vec(),
        ] {
            assert!(read_all(&input).await.0.is_err());
        }
    }
}
