use crate::{
    BoxError, Charge, ChargedBytes, ContentEncoding, Failure,
    body_admission::{Budget, GROWTH_STEP, Patience, Phase, Priority, Reservation},
    input_length,
};
use bytes::Bytes;
use flate2::{Decompress, FlushDecompress, Status, write::MultiGzDecoder};
use http_body_util::BodyExt;
use hyper::body::Body;
use std::{
    io::{self, Write},
    pin::Pin,
    task::{Context, Poll},
};

const INPUT_SLICE: usize = 16 << 10;
// flate2 retains DEFLATE state, an output block and bounded gzip header fields.
const DECODER_SCRATCH: usize = 320 << 10;

pub async fn gzip(
    body: &mut (impl Body<Data = Bytes> + Unpin),
    cap: usize,
    pool: &Budget,
    budget: usize,
    direct_output: bool,
) -> Result<(Bytes, Charge), Failure> {
    let length = input_length(body, 0);
    if length.is_some_and(|length| length > cap) {
        return Err(Failure::Buffer);
    }
    let _scratch = pool
        .admit(DECODER_SCRATCH, budget, Priority::Response)
        .await
        .ok_or_else(|| pool.reject(Reservation::GzipScratch))?;
    let mut charge = pool
        .try_charge(0, budget)
        .ok_or_else(|| pool.reject(Reservation::GzipOutput))?;
    pool.track(&mut charge, Phase::ResponseInspect);
    let output = Output {
        bytes: Vec::new(),
        charge,
        cap,
        budget,
    };
    let mut decoded = if direct_output {
        Decoder::Direct(DirectDecoder {
            output,
            member: None,
            complete_member: false,
        })
    } else {
        Decoder::Staged(MultiGzDecoder::new(output))
    };
    let mut wire = 0usize;
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| Failure::Body)?;
        let data = frame.into_data().map_err(|_| Failure::Body)?;
        wire = wire
            .checked_add(data.len())
            .filter(|&size| size <= cap)
            .ok_or(Failure::Buffer)?;
        // This exchange already holds decoder scratch and output, so its frames wait ahead of
        // new admissions rather than failing while the budget is momentarily full.
        let charge = pool
            .admit(data.len(), budget, Priority::Growth)
            .await
            .ok_or_else(|| pool.reject(Reservation::GzipFrame))?;
        let frame = ChargedBytes {
            bytes: data,
            _charge: charge,
        };
        for slice in frame.bytes.chunks(INPUT_SLICE) {
            tokio::task::consume_budget().await;
            // Keep charged headroom ahead of the decoder, waiting for it here because the
            // decoder's own growth inside `Write` cannot wait.
            let output = decoded.output();
            let written = output.bytes.len();
            let wanted = written.saturating_add(OUTPUT_HEADROOM).min(cap);
            if wanted > output.charge.amount && !output.charge.grow(wanted, budget) {
                // Wait only for what this slice is likely to produce; the decoder's own exact
                // growth still covers a more compressible slice when the budget allows.
                let likely = written.saturating_add(slice.len() * 2).min(cap);
                if likely > output.charge.amount
                    && !pool
                        .grow(&mut output.charge, likely, budget, Patience::Response)
                        .await
                {
                    return Err(pool.reject(Reservation::GzipOutput));
                }
            }
            // A slice that inflates past the headroom used to fail the response with a 503.
            // flate2 keeps the pending output when its writer refuses it and has consumed none
            // of the input in that call, so the staged decoder waits for more and retries.
            let mut rest = slice;
            while !rest.is_empty() {
                match decoded.write(rest) {
                    Ok(0) => return Err(Failure::Encoding),
                    Ok(consumed) => rest = &rest[consumed..],
                    Err(error)
                        if error.kind() == io::ErrorKind::OutOfMemory && decoded.retryable() =>
                    {
                        let output = decoded.output();
                        let needed = output.bytes.len().saturating_add(RETRY_GROWTH).min(cap);
                        if needed <= output.charge.amount
                            || !pool
                                .grow(&mut output.charge, needed, budget, Patience::Response)
                                .await
                        {
                            return Err(pool.reject(Reservation::GzipOutput));
                        }
                    }
                    Err(error) => return Err(decode_failure(pool, error)),
                }
            }
        }
    }
    if length.is_some_and(|length| length != wire) {
        return Err(Failure::Body);
    }
    let Output {
        mut bytes,
        mut charge,
        ..
    } = decoded
        .finish()
        .map_err(|error| decode_failure(pool, error))?;
    // Growth and headroom are amortized; forwarding retains only the decoded bytes.
    if bytes.capacity() - bytes.len() >= OUTPUT_HEADROOM {
        bytes.shrink_to_fit();
    }
    charge.shrink_to(bytes.capacity());
    Ok((bytes.into(), charge))
}

// One mebibyte of decoded output per wait keeps waits rare while bounding the surplus.
const OUTPUT_HEADROOM: usize = 1 << 20;
// flate2's writer flushes at most its 32 KiB output buffer per call.
const RETRY_GROWTH: usize = 64 << 10;

/// Decodes a buffered deflate, brotli or zstd body for blocking validation, charging the decoded
/// bytes as they are produced. The output is a lazily faulted mapping, so the charge, grown in
/// `GROWTH_STEP`s just ahead of the write position, covers every resident byte, and a full budget
/// waits like any other growth of a response instead of refusing it (review: decode growth).
pub async fn decode(
    coding: ContentEncoding,
    wire: Bytes,
    cap: usize,
    pool: &Budget,
    budget: usize,
) -> Result<(Bytes, Charge), Failure> {
    use bytes::Buf;
    use std::io::Read;
    let _scratch = match coding.scratch() {
        0 => None,
        scratch => Some(
            pool.admit(scratch, budget, Priority::Response)
                .await
                .ok_or_else(|| pool.reject(Reservation::OtherResponse))?,
        ),
    };
    let mut charge = pool
        .try_charge(0, budget)
        .ok_or_else(|| pool.reject(Reservation::OtherResponse))?;
    pool.track(&mut charge, Phase::ResponseInspect);
    let mut reader = coding
        .reader(wire.reader())
        .map_err(|_| Failure::Encoding)?;
    let mut output = crate::body_buffer::Mapped::new(cap.max(1)).ok_or(Failure::Buffer)?;
    let mut block = vec![0; crate::DECODE_BLOCK];
    let ceiling = cap.next_multiple_of(4096);
    loop {
        let ahead = output.len().saturating_add(block.len());
        if ahead > charge.amount {
            let target = ahead.next_multiple_of(GROWTH_STEP).min(ceiling.max(ahead));
            if !pool
                .grow(&mut charge, target, budget, Patience::Response)
                .await
            {
                return Err(pool.reject(Reservation::OtherResponse));
            }
        }
        tokio::task::consume_budget().await;
        let read = reader.read(&mut block).map_err(|_| Failure::Encoding)?;
        if read == 0 {
            break;
        }
        if !output.append(&block[..read]) {
            return Err(Failure::Buffer);
        }
    }
    // Pages past the last write were never faulted in.
    charge.shrink_to(output.len().next_multiple_of(4096));
    Ok((output.finish(), charge))
}

enum Decoder {
    Staged(MultiGzDecoder<Output>),
    Direct(DirectDecoder),
}

impl Decoder {
    fn output(&mut self) -> &mut Output {
        match self {
            Self::Staged(decoder) => decoder.get_mut(),
            Self::Direct(decoder) => &mut decoder.output,
        }
    }

    /// Feeds input, returning how much was consumed. On error the staged decoder has consumed
    /// nothing in this call; the direct decoder may have consumed part of it.
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        match self {
            Self::Staged(decoder) => decoder.write(data),
            Self::Direct(decoder) => decoder.feed(data, false).map(|()| data.len()),
        }
    }

    fn retryable(&self) -> bool {
        matches!(self, Self::Staged(_))
    }

    fn finish(self) -> io::Result<Output> {
        match self {
            Self::Staged(decoder) => decoder.finish(),
            Self::Direct(mut decoder) => {
                decoder.feed(&[], true)?;
                if !decoder.complete_member {
                    return Err(io::ErrorKind::UnexpectedEof.into());
                }
                Ok(decoder.output)
            }
        }
    }
}

struct DirectDecoder {
    output: Output,
    member: Option<Decompress>,
    complete_member: bool,
}

impl DirectDecoder {
    fn feed(&mut self, mut input: &[u8], finishing: bool) -> io::Result<()> {
        while !input.is_empty() || (finishing && self.member.is_some()) {
            // A gzip member has its own header, checksum and uncompressed size.
            let member = self.member.get_or_insert_with(|| Decompress::new_gzip(15));
            let consumed = member.total_in();
            let written = member.total_out();
            let bytes = &mut self.output.bytes;
            let status = if bytes.len() < bytes.capacity() {
                member.decompress_vec(input, bytes, FlushDecompress::None)?
            } else {
                // A full buffer can still accept a member trailer with no output.
                // Grow only after the decoder produces another byte.
                let mut probe = [0];
                let status = member.decompress(input, &mut probe, FlushDecompress::None)?;
                if member.total_out() != written {
                    let required = bytes.len() + 1;
                    self.output.reserve(required)?;
                    self.output.bytes.push(probe[0]);
                }
                status
            };
            let consumed = (member.total_in() - consumed) as usize;
            input = &input[consumed..];
            if status == Status::StreamEnd {
                self.member = None;
                self.complete_member = true;
            } else if consumed == 0 && member.total_out() == written {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
        }
        Ok(())
    }
}

fn decode_failure(pool: &Budget, error: io::Error) -> Failure {
    match error.kind() {
        io::ErrorKind::FileTooLarge => Failure::Buffer,
        io::ErrorKind::OutOfMemory => pool.reject(Reservation::GzipOutput),
        _ => Failure::Encoding,
    }
}

/// A compressed answer to a caller that negotiated no encoding, decoded as it streams. The Bun
/// runtime decodes such an answer without being asked (`decompress` is left at its default when
/// `mayCarryEncoding` is false, data-plane/src/pipeline/proxy.ts), so the caller gets the bytes the
/// origin meant. Decoded output is held to the route's body cap, as every forwarded body is
/// (rust-gateway-qualification, "forward data incrementally while enforcing the configured request
/// byte cap"): a body that inflates past it ends with an error, not with a quietly shortened answer.
pub struct DecodedDownload {
    body: hyper::body::Incoming,
    decoder: Option<StreamDecoder>,
    cap: usize,
    produced: usize,
}

enum StreamDecoder {
    Gzip(flate2::write::MultiGzDecoder<Vec<u8>>),
    Deflate(flate2::write::ZlibDecoder<Vec<u8>>),
    // Boxed: the brotli state is far larger than the other decoders (clippy large_enum_variant).
    Brotli(Box<brotli_decompressor::DecompressorWriter<Vec<u8>>>),
    Zstd(zstd::stream::write::Decoder<'static, Vec<u8>>),
}

impl StreamDecoder {
    fn new(coding: ContentEncoding) -> Result<Self, Failure> {
        Ok(match coding {
            ContentEncoding::Gzip => Self::Gzip(flate2::write::MultiGzDecoder::new(Vec::new())),
            ContentEncoding::Deflate => Self::Deflate(flate2::write::ZlibDecoder::new(Vec::new())),
            ContentEncoding::Brotli => Self::Brotli(Box::new(
                brotli_decompressor::DecompressorWriter::new(Vec::new(), 4096),
            )),
            ContentEncoding::Zstd => {
                let mut decoder =
                    zstd::stream::write::Decoder::new(Vec::new()).map_err(|_| Failure::Encoding)?;
                decoder.window_log_max(23).map_err(|_| Failure::Encoding)?; // RFC 9659 restricts HTTP streams to an 8 MiB window.
                Self::Zstd(decoder)
            }
            ContentEncoding::Identity => return Err(Failure::Encoding),
        })
    }

    fn write(&mut self, data: &[u8]) -> io::Result<()> {
        match self {
            Self::Gzip(decoder) => decoder.write_all(data),
            Self::Deflate(decoder) => decoder.write_all(data),
            Self::Brotli(decoder) => decoder.write_all(data),
            Self::Zstd(decoder) => decoder.write_all(data),
        }
    }

    /// The decoded bytes written so far, taken out of the writer.
    fn take(&mut self) -> Vec<u8> {
        match self {
            Self::Gzip(decoder) => std::mem::take(decoder.get_mut()),
            Self::Deflate(decoder) => std::mem::take(decoder.get_mut()),
            Self::Brotli(decoder) => std::mem::take(decoder.get_mut()),
            Self::Zstd(decoder) => std::mem::take(decoder.get_mut()),
        }
    }

    /// Ends the stream and returns what it still held. A body cut short fails here, whatever the coding,
    /// as gzip and deflate always did: a brotli stream that never reached its last block and a zstd frame
    /// the body ended inside are both refused, so a truncated answer is not delivered as a complete one.
    fn finish(self) -> io::Result<Vec<u8>> {
        Ok(match self {
            Self::Gzip(decoder) => decoder.finish()?,
            Self::Deflate(decoder) => decoder.finish()?,
            Self::Brotli(mut decoder) => {
                io::Write::flush(&mut decoder)?;
                // `close` is the writer's own end-of-stream check: it reports input that stopped before the
                // stream's final block, and is quiet after a complete one.
                decoder.close()?;
                std::mem::take(decoder.get_mut())
            }
            Self::Zstd(mut decoder) => {
                // `do_finish` is the decoder's own check: it fails with "incomplete frame" when the input ends
                // inside a frame. A flush alone does not look at that.
                decoder.do_finish()?;
                std::mem::take(decoder.get_mut())
            }
        })
    }
}

impl DecodedDownload {
    pub fn new(
        body: hyper::body::Incoming,
        coding: ContentEncoding,
        cap: usize,
    ) -> Result<Self, Failure> {
        Ok(Self {
            body,
            decoder: Some(StreamDecoder::new(coding)?),
            cap,
            produced: 0,
        })
    }

    /// Counts decoded output against the cap before it is handed on.
    fn admit(&mut self, output: Vec<u8>) -> Result<Bytes, BoxError> {
        self.produced = self.produced.saturating_add(output.len());
        if self.produced > self.cap {
            return Err("the decoded response is larger than the route's body cap".into());
        }
        Ok(Bytes::from(output))
    }
}

impl hyper::body::Body for DecodedDownload {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        ctx: &mut Context<'_>,
    ) -> Poll<Option<Result<hyper::body::Frame<Bytes>, BoxError>>> {
        loop {
            let Some(_) = self.decoder.as_ref() else {
                return Poll::Ready(None);
            };
            let frame = std::task::ready!(Pin::new(&mut self.body).poll_frame(ctx));
            match frame {
                None => {
                    let decoder = self
                        .decoder
                        .take()
                        .expect("a decoder is held until the end");
                    let output = match decoder.finish() {
                        Ok(output) => output,
                        Err(error) => return Poll::Ready(Some(Err(error.into()))),
                    };
                    let bytes = match self.admit(output) {
                        Ok(bytes) => bytes,
                        Err(error) => return Poll::Ready(Some(Err(error))),
                    };
                    if bytes.is_empty() {
                        return Poll::Ready(None);
                    }
                    return Poll::Ready(Some(Ok(hyper::body::Frame::data(bytes))));
                }
                Some(Err(error)) => {
                    self.decoder = None;
                    return Poll::Ready(Some(Err(error.into())));
                }
                Some(Ok(frame)) => {
                    // Trailers are not forwarded (`strip_hops`), and the decoder needs only data.
                    let Ok(data) = frame.into_data() else {
                        continue;
                    };
                    let mut output = Vec::new();
                    let fed = (|| -> io::Result<()> {
                        for slice in data.chunks(INPUT_SLICE) {
                            let decoder = self.decoder.as_mut().expect("held above");
                            decoder.write(slice)?;
                            output.extend(decoder.take());
                        }
                        Ok(())
                    })();
                    if let Err(error) = fed {
                        self.decoder = None;
                        return Poll::Ready(Some(Err(error.into())));
                    }
                    let bytes = match self.admit(output) {
                        Ok(bytes) => bytes,
                        Err(error) => {
                            self.decoder = None;
                            return Poll::Ready(Some(Err(error)));
                        }
                    };
                    if !bytes.is_empty() {
                        return Poll::Ready(Some(Ok(hyper::body::Frame::data(bytes))));
                    }
                }
            }
        }
    }
}

struct Output {
    bytes: Vec<u8>,
    charge: Charge,
    cap: usize,
    budget: usize,
}

impl Output {
    fn reserve(&mut self, required: usize) -> io::Result<()> {
        if required > self.cap {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        let capacity = self.bytes.capacity();
        if required > capacity {
            let preferred = capacity
                .saturating_add((capacity / 2).max(64 << 10))
                .max(required)
                .min(self.cap);
            // Growth is amortized while there is headroom. Fall back to the exact
            // length so the route cap or spare capacity cannot by itself cause a 503.
            if !self.charge.grow(preferred, self.budget) && !self.charge.grow(required, self.budget)
            {
                return Err(io::ErrorKind::OutOfMemory.into());
            }
            self.bytes
                .try_reserve_exact(self.charge.amount - self.bytes.len())
                .map_err(|_| io::ErrorKind::OutOfMemory)?;
        }
        Ok(())
    }
}

impl Write for Output {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let required = self
            .bytes
            .len()
            .checked_add(data.len())
            .ok_or(io::ErrorKind::FileTooLarge)?;
        self.reserve(required)?;
        self.bytes.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
