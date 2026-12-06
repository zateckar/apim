import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { connect, constants, type ClientHttp2Stream, type IncomingHttpHeaders } from "node:http2";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { createGunzip } from "node:zlib";

type H2Reply = { status: number; headers: Headers; body: Readable | null };

export function h2WebResponse({ status, headers, body }: H2Reply): Response {
  const data = body ? Readable.toWeb(body) as unknown as ReadableStream<Uint8Array> : null;
  return new Response(data, { headers, status });
}

export async function h2Digest(stream: Readable, signal?: AbortSignal) {
  const completion = finished(stream, { writable: false, cleanup: true, signal });
  const hash = createHash("sha256");
  let bytes = 0;
  const consume = (chunk: Buffer) => { hash.update(chunk); bytes += chunk.byteLength; };
  stream.on("data", consume);
  try { await completion; } finally { stream.off("data", consume); }
  signal?.throwIfAborted();
  return { bytes, sha256: hash.digest("hex") };
}

/** Use reusable, verified TLS sessions and require negotiated HTTP/2. */
export async function connectH2(origin: string, ca: string, count = 2) {
  const sessions = Array.from({ length: count }, () => connect(origin, {
    ca, rejectUnauthorized: true, maxSessionMemory: 48, settings: { initialWindowSize: 1 << 20 },
  }));
  let next = 0;
  await Promise.all(sessions.map(async session => {
    session.on("error", error => console.error(`HTTP/2 session: ${error.message}`));
    await once(session, "connect");
    assert.equal(session.alpnProtocol, "h2", "the ingress did not negotiate HTTP/2");
    session.setLocalWindowSize(8 << 20);
  }));

  const requestRaw = async (url: string, init: RequestInit = {}): Promise<H2Reply> => {
    const path = new URL(url);
    const headers: Record<string, string> = {
      ":method": init.method ?? "GET", ":scheme": path.protocol.slice(0, -1),
      ":authority": path.host, ":path": path.pathname + path.search,
      ...Object.fromEntries(new Headers(init.headers)),
    };
    const body = init.body;
    if (typeof body === "string" || body instanceof Uint8Array) {
      headers["content-length"] = String(typeof body === "string" ? Buffer.byteLength(body) : body.byteLength);
    }
    const session = sessions[next++ % sessions.length]!;
    const stream = session.request(headers, { endStream: body == null });
    stream.on("error", () => {});
    let responseBody: Readable | undefined;
    const abort = () => {
      stream.close(constants.NGHTTP2_CANCEL);
      responseBody?.destroy(new Error("HTTP/2 request deadline expired"));
    };
    init.signal?.addEventListener("abort", abort, { once: true });
    if (init.signal?.aborted) abort();
    stream.once("close", () => init.signal?.removeEventListener("abort", abort));
    const response = new Promise<IncomingHttpHeaders>((resolve, reject) => {
      const closed = () => reject(new Error(`HTTP/2 stream closed before response headers (reset ${stream.rstCode})`));
      const failed = (error: Error) => reject(error);
      stream.once("close", closed).once("error", failed);
      stream.once("response", reply => { stream.off("close", closed).off("error", failed); resolve(reply); });
    });
    if (typeof body === "string" || body instanceof Uint8Array) {
      const bytes = typeof body === "string" ? Buffer.from(body) : body;
      void upload(stream, chunks(bytes)).catch(error => stream.destroy(error));
    } else if (body instanceof ReadableStream) {
      void upload(stream, body).catch(error => stream.destroy(error));
    }
    else assert(body == null, "unsupported request body in HTTP/2 harness");
    const reply = await response;
    init.signal?.throwIfAborted();
    const status = Number(reply[":status"]);
    const result = new Headers();
    for (const [key, value] of Object.entries(reply)) {
      if (!key.startsWith(":") && value !== undefined) result.set(key, String(value));
    }
    const empty = status === 204 || status === 304 || init.method === "HEAD";
    if (empty) stream.resume();
    const encoding = result.get("content-encoding");
    const decoded = encoding === "gzip" ? stream.pipe(createGunzip()) : stream;
    if (decoded !== stream) {
      responseBody = decoded;
      stream.on("error", error => decoded.destroy(error));
      stream.on("close", () => { if (!stream.readableEnded) decoded.destroy(new Error("HTTP/2 compressed response ended early")); });
      decoded.on("close", () => { if (!stream.closed) stream.close(constants.NGHTTP2_CANCEL); });
    } else responseBody = stream;
    return { status, headers: result, body: empty ? null : decoded };
  };
  const request = async (url: string, init?: RequestInit) => h2WebResponse(await requestRaw(url, init));
  return { request, requestRaw, close: () => { for (const session of sessions) session.destroy(); } };
}

function* chunks(bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.length; offset += 64 << 10) {
    yield bytes.subarray(offset, offset + (64 << 10));
  }
}

async function upload(stream: ClientHttp2Stream, body: Iterable<Uint8Array> | ReadableStream<Uint8Array>) {
  for await (const chunk of body) {
    if (stream.destroyed || stream.closed) break;
    if (!stream.write(chunk)) {
      await new Promise<void>(resolve => {
        const ready = () => {
          stream.off("drain", ready);
          stream.off("close", ready);
          resolve();
        };
        stream.once("drain", ready).once("close", ready);
      });
    }
  }
  if (!stream.destroyed && !stream.closed) stream.end();
}
