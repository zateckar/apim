/**
 * Bytes and headers as they cross the gateway: the stream readers every stage shares, and the two
 * lists that say what is this hop's to interpret rather than the caller's or the backend's.
 */

/**
 * A buffer this process allocated, rather than one that might be backed by a `SharedArrayBuffer`.
 * `Response` will not take the latter, and every buffer here is ours.
 */
export type Bytes = Uint8Array<ArrayBuffer>;

export const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** What the `always` block's JSON half applies to. Anything else is bytes we do not interpret. */
export const JSON_MEDIA = ["application/json", "application/*+json"];

export function matchesMedia(media: string, allowed: string[]): boolean {
  if (!media) return false;
  return allowed.some((pattern) => {
    const p = pattern.toLowerCase();
    if (p === media) return true;
    if (p === "*/*") return true;
    if (p.endsWith("/*")) return media.startsWith(p.slice(0, -1));
    // `application/*+json` covers `application/vnd.thing+json`.
    if (p.includes("*+")) {
      const suffix = p.slice(p.indexOf("*") + 1);
      return media.startsWith(p.slice(0, p.indexOf("*"))) && media.endsWith(suffix.slice(1));
    }
    return false;
  });
}

export function isEventStream(headers: Headers): boolean {
  return headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
}

/** Counts bytes and reports once when delivery ends, fails, or is cancelled. */
export function countingStream(
  source: ReadableStream<Uint8Array>,
  onDone: (bytes: number) => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let bytes = 0;
  let reported = false;
  const report = () => {
    if (reported) return;
    reported = true;
    reader.releaseLock();
    onDone(bytes);
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (reported) return;
        if (result.done) {
          report();
          controller.close();
          return;
        }
        bytes += result.value.byteLength;
        controller.enqueue(result.value);
      } catch (err) {
        report();
        controller.error(err);
      }
    },
    cancel(reason) {
      const cancellation = reader.cancel(reason);
      report();
      return cancellation;
    },
  });
}

/** Replay the bytes already pulled, then read one chunk at a time under downstream demand. */
function replay(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunks: Array<Uint8Array | null>,
  onChunk?: (bytes: number) => void,
): ReadableStream<Uint8Array> {
  let index = 0;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < chunks.length) {
        const chunk = chunks[index]!;
        controller.enqueue(chunk);
        // Drop the reference as each buffered chunk is handed back.
        chunks[index++] = null;
        onChunk?.(chunk.byteLength);
        return;
      }
      try {
        const next = await reader.read();
        if (cancelled) return;
        if (!next.done) {
          controller.enqueue(next.value);
          return;
        }
        reader.releaseLock();
        controller.close();
      } catch (error) {
        if (cancelled) return;
        reader.releaseLock();
        controller.error(error);
      }
    },
    cancel(reason) {
      cancelled = true;
      chunks.length = 0;
      const cancellation = reader.cancel(reason);
      reader.releaseLock();
      return cancellation;
    },
  }, { highWaterMark: 0 });
}

/**
 * Reads up to `maxBytes` while charging each retained chunk. When a limit is reached, hands back
 * a stream that replays what was read followed by the remainder.
 *
 * The caller may cancel the remainder for blocking validation or replay it for optional
 * inspection. The chunk that triggered the limit was read from the transport but never charged.
 */
export async function readResumable(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  reserve: (bytes: number) => boolean,
): Promise<{ bytes: Bytes } | {
  limit: "size" | "budget";
  resume: (onChunk?: (bytes: number) => void) => ReadableStream<Uint8Array>;
}> {
  if (!body) return { bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      chunks.push(result.value);
      size += result.value.byteLength;
      const limit = size > maxBytes ? "size" : !reserve(result.value.byteLength) ? "budget" : null;
      if (limit) return { limit, resume: onChunk => replay(reader, chunks, onChunk) };
    }
  } catch (error) {
    reader.releaseLock();
    throw error;
  }
  reader.releaseLock();
  return { bytes: concatBytes(chunks, size) };
}

function concatBytes(chunks: Uint8Array[], size: number): Bytes {
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    const remaining = size - offset;
    if (remaining === 0) break;
    const part = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export async function readWholeBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ bytes: Bytes; overCap: boolean }> {
  if (!body) return { bytes: new Uint8Array(0), overCap: false };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return { bytes: new Uint8Array(0), overCap: true };
      }
      chunks.push(result.value);
    }
  } catch {
    return { bytes: new Uint8Array(0), overCap: true };
  } finally {
    reader.releaseLock();
  }
  return { bytes: concatBytes(chunks, size), overCap: false };
}

/**
 * Reads at most `maxBytes` from the (already capped) body and returns a stream that replays the
 * prefix before the remainder — so a large envelope still streams instead of being buffered.
 */
export async function takePrefix(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<
  | { prefix: Bytes; stream: ReadableStream<Uint8Array>; ok: true }
  | { prefix: Bytes; error: unknown; ok: false }
> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const result = await reader.read();
      if (result.done) break;
      chunks.push(result.value);
      size += result.value.byteLength;
    }
  } catch (error) {
    reader.releaseLock();
    return { prefix: concatBytes(chunks, size), error, ok: false };
  }

  return {
    prefix: concatBytes(chunks, Math.min(size, maxBytes)),
    stream: replay(reader, chunks),
    ok: true,
  };
}
