import { isUtf8 } from "node:buffer";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import * as zlib from "node:zlib";

/**
 * The playground's own Kafka client (kafka-playground, "Read is group-less and server-bounded",
 * "Write sends exactly one message"): the Kafka protocol over TLS, written here because the control
 * plane takes no runtime dependencies (CLAUDE.md, house rules) and the playground has to reach the
 * broker as the grant's own principal — its certificate, or its OAuth client — rather than as the
 * REST Proxy's super user, so a test proves what the consumer's own client would be allowed to do.
 *
 * Request-scoped by contract: every call connects, does one operation, and closes every connection
 * in `finally`. A read never joins a group: it asks the partition leaders for their offsets and
 * fetches from them directly, so it needs only the topic's READ ACL and moves no consumer group's
 * position. The predecessor did the same with librdkafka's `assign()`; this needs no group id at all.
 *
 * The protocol subset, all non-flexible versions every broker from 2.x to 4.x answers:
 *   Metadata v5 · ListOffsets v2 · Fetch v4 · Produce v3 · SaslHandshake v1 · SaslAuthenticate v0
 * and record batches of magic 2, read compressed with gzip, snappy, lz4 or zstd, written plain.
 */

// ------------------------------------------------------------------------------------- errors

export type WireStage = "tls" | "auth" | "authorization" | "timeout" | "network" | "unknown";

/** A failure, attributed to the stage it happened in — what the console's pill says. */
export class KafkaWireError extends Error {
  constructor(
    readonly stage: WireStage,
    message: string,
    readonly code: number | null = null,
  ) {
    super(message);
  }
}

/** Kafka's error codes a playground meets, in the words it shows. */
const KAFKA_ERRORS: Record<number, string> = {
  1: "OFFSET_OUT_OF_RANGE",
  2: "CORRUPT_MESSAGE",
  3: "UNKNOWN_TOPIC_OR_PARTITION",
  5: "LEADER_NOT_AVAILABLE",
  6: "NOT_LEADER_OR_FOLLOWER",
  7: "REQUEST_TIMED_OUT",
  10: "MESSAGE_TOO_LARGE",
  19: "NOT_ENOUGH_REPLICAS",
  29: "TOPIC_AUTHORIZATION_FAILED",
  30: "GROUP_AUTHORIZATION_FAILED",
  31: "CLUSTER_AUTHORIZATION_FAILED",
  33: "UNSUPPORTED_SASL_MECHANISM",
  34: "ILLEGAL_SASL_STATE",
  35: "UNSUPPORTED_VERSION",
  58: "SASL_AUTHENTICATION_FAILED",
  87: "INVALID_RECORD",
};

function brokerError(code: number, where: string): KafkaWireError {
  const name = KAFKA_ERRORS[code] ?? `error ${code}`;
  if (code === 29 || code === 30 || code === 31)
    return new KafkaWireError("authorization", `Broker denied the operation (ACL): ${name} on ${where}`, code);
  if (code === 58 || code === 33 || code === 34)
    return new KafkaWireError("auth", `Authentication failed: ${name}`, code);
  if (code === 7) return new KafkaWireError("timeout", `Timed out: ${name} on ${where}`, code);
  return new KafkaWireError("unknown", `${name} on ${where}`, code);
}

/**
 * A socket-level failure, by what it says rather than where it came from: `tls` needs an actual
 * handshake, certificate or verify word, so a plain connection refusal on a TLS port is `network`
 * (the predecessor's "endpoint prefixes don't misroute classification").
 */
export function classifySocketError(error: unknown): KafkaWireError {
  if (error instanceof KafkaWireError) return error;
  const e = error as { code?: string; message?: string };
  const message = e?.message ?? String(error);
  const code = e?.code ?? "";
  if (/CERT|SSL|TLS|ERR_TLS|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME/i.test(code) || /handshake|certificate|verify|alert/i.test(message))
    return new KafkaWireError("tls", `TLS failed: ${message}`);
  if (/ETIMEDOUT|timed? ?out/i.test(code + message)) return new KafkaWireError("timeout", `Timed out: ${message}`);
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE|closed/i.test(code + message))
    return new KafkaWireError("network", `Could not reach the broker: ${message}`);
  return new KafkaWireError("unknown", message);
}

// ------------------------------------------------------------------------------- encoding

class Writer {
  private chunks: Buffer[] = [];
  int8(v: number) {
    const b = Buffer.alloc(1);
    b.writeInt8(v);
    return this.push(b);
  }
  int16(v: number) {
    const b = Buffer.alloc(2);
    b.writeInt16BE(v);
    return this.push(b);
  }
  int32(v: number) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(v);
    return this.push(b);
  }
  uint32(v: number) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(v >>> 0);
    return this.push(b);
  }
  int64(v: bigint | number) {
    const b = Buffer.alloc(8);
    b.writeBigInt64BE(BigInt(v));
    return this.push(b);
  }
  string(v: string | null) {
    if (v === null) return this.int16(-1);
    const b = Buffer.from(v, "utf8");
    return this.int16(b.length).push(b);
  }
  bytes(v: Buffer | null) {
    if (v === null) return this.int32(-1);
    return this.int32(v.length).push(v);
  }
  array<T>(items: readonly T[] | null, each: (w: Writer, item: T) => void) {
    if (items === null) return this.int32(-1);
    this.int32(items.length);
    for (const item of items) each(this, item);
    return this;
  }
  varint(v: number) {
    return this.varlong(BigInt(v));
  }
  varlong(v: bigint) {
    // Zigzag, then base-128 little-endian groups.
    let z = (v << 1n) ^ (v >> 63n);
    z = BigInt.asUintN(64, z);
    const out: number[] = [];
    while (z >= 0x80n) {
      out.push(Number(z & 0x7fn) | 0x80);
      z >>= 7n;
    }
    out.push(Number(z));
    return this.push(Buffer.from(out));
  }
  raw(b: Buffer) {
    return this.push(b);
  }
  private push(b: Buffer) {
    this.chunks.push(b);
    return this;
  }
  done(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

class Reader {
  offset = 0;
  constructor(readonly buf: Buffer) {}
  get remaining() {
    return this.buf.length - this.offset;
  }
  private need(n: number) {
    if (this.offset + n > this.buf.length) throw new KafkaWireError("unknown", "the broker's answer ended early");
  }
  int8() {
    this.need(1);
    return this.buf.readInt8(this.offset++);
  }
  int16() {
    this.need(2);
    const v = this.buf.readInt16BE(this.offset);
    this.offset += 2;
    return v;
  }
  int32() {
    this.need(4);
    const v = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }
  uint32() {
    this.need(4);
    const v = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }
  int64(): number {
    this.need(8);
    const v = this.buf.readBigInt64BE(this.offset);
    this.offset += 8;
    return Number(v);
  }
  bool() {
    return this.int8() !== 0;
  }
  string(): string | null {
    const n = this.int16();
    if (n < 0) return null;
    this.need(n);
    const v = this.buf.toString("utf8", this.offset, this.offset + n);
    this.offset += n;
    return v;
  }
  bytes(): Buffer | null {
    const n = this.int32();
    if (n < 0) return null;
    this.need(n);
    const v = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return v;
  }
  array<T>(each: (r: Reader) => T): T[] {
    const n = this.int32();
    const out: T[] = [];
    for (let i = 0; i < n; i++) out.push(each(this));
    return out;
  }
  varlong(): bigint {
    let shift = 0n;
    let z = 0n;
    for (;;) {
      this.need(1);
      const b = this.buf[this.offset++]!;
      z |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
      if (shift > 63n) throw new KafkaWireError("unknown", "a varint longer than 64 bits");
    }
    return (z >> 1n) ^ -(z & 1n);
  }
  varint(): number {
    return Number(this.varlong());
  }
  take(n: number): Buffer {
    // A negative length would move the reader backwards, and a loop over it would never end.
    if (n < 0) throw new KafkaWireError("unknown", "a negative length in the broker's answer");
    this.need(n);
    const v = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return v;
  }
}

// ------------------------------------------------------------------------------ CRC-32C

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32c(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = CRC32C_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------------------------- bounds

/**
 * What one playground operation may hold (review 2026-12-11 §W5). The control plane is one process
 * that serves every portal user, so a read that can be made to allocate without limit takes all of
 * them down. Every bound is checked before the allocation it guards, never after.
 *
 * A broker's answer is no longer than the fetch asked for, plus one batch Kafka sends whole even past
 * the partition's limit (KIP-74), so the frame ceiling sits well above a default `message.max.bytes`.
 */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;
/** Decoded record bytes one read may produce, across every fetch and every partition it reads. */
export const DECODE_BYTE_BUDGET = 16 * 1024 * 1024;
/** Records one read may decode, whatever their size: a fetch of tiny records is many objects. */
export const DECODE_RECORD_BUDGET = 20_000;
/** What one fetch asks a broker for, in all (§W5), and per partition. */
export const FETCH_MAX_BYTES = 1024 * 1024;
export const FETCH_PARTITION_MAX_BYTES = 256 * 1024;

/** The budget one read draws down. `spent` is set once a batch would have gone past a bound. */
export class DecodeBudget {
  constructor(
    public bytes = DECODE_BYTE_BUDGET,
    public records = DECODE_RECORD_BUDGET,
    /** What was decoded before the bound is kept; nothing after it is read. */
    public spent = false,
  ) {}
}

/** Raised inside a decoder when its next step would pass a bound; caught where a batch is read. */
class OverBudget extends KafkaWireError {
  constructor() {
    super("unknown", "the read asks for more than the playground decodes");
  }
}

/**
 * Splits a broker's byte stream into its length-prefixed frames. A frame that declares more than
 * `MAX_FRAME_BYTES` is refused from its four length bytes, before a byte of it is buffered. Chunks
 * are joined once per frame, not once per chunk, so a large answer is not copied over and over.
 */
export class FrameSplitter {
  private chunks: Buffer[] = [];
  private queued = 0;
  private size = -1;

  push(chunk: Buffer): Buffer[] {
    const frames: Buffer[] = [];
    this.chunks.push(chunk);
    this.queued += chunk.length;
    for (;;) {
      if (this.size < 0) {
        if (this.queued < 4) return frames;
        this.size = this.collapse().readInt32BE(0);
        if (this.size < 0 || this.size > MAX_FRAME_BYTES) {
          this.chunks = [];
          this.queued = 0;
          throw new KafkaWireError("unknown", `the broker sent a ${this.size}-byte answer; the playground reads at most ${MAX_FRAME_BYTES}`);
        }
      }
      if (this.queued < 4 + this.size) return frames;
      const all = this.collapse();
      frames.push(all.subarray(4, 4 + this.size));
      const rest = all.subarray(4 + this.size);
      this.size = -1;
      this.chunks = rest.length ? [rest] : [];
      this.queued = rest.length;
    }
  }

  private collapse(): Buffer {
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.queued);
    this.chunks = [all];
    return all;
  }
}

// --------------------------------------------------------------------------- compression

/** Raw snappy (the block format), as Kafka's producers write it inside or outside xerial framing. */
export function snappyDecompress(input: Buffer, limit = Infinity): Buffer {
  const r = new Reader(input);
  let length = 0;
  for (let shift = 0; ; shift += 7) {
    const b = input[r.offset++]!;
    length |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
  }
  // The preamble names the output's size: it is refused before anything is allocated (§W5).
  if (length > limit) throw new OverBudget();
  const out = Buffer.alloc(length);
  let o = 0;
  while (r.offset < input.length) {
    const tag = input[r.offset++]!;
    const kind = tag & 3;
    if (kind === 0) {
      let len = tag >> 2;
      if (len >= 60) {
        const bytes = len - 59;
        len = input.readUIntLE(r.offset, bytes);
        r.offset += bytes;
      }
      len += 1;
      if (o + len > out.length) throw new KafkaWireError("unknown", "a snappy block that overruns its length");
      input.copy(out, o, r.offset, r.offset + len);
      r.offset += len;
      o += len;
      continue;
    }
    let len: number;
    let back: number;
    if (kind === 1) {
      len = ((tag >> 2) & 7) + 4;
      back = ((tag >> 5) << 8) | input[r.offset++]!;
    } else if (kind === 2) {
      len = (tag >> 2) + 1;
      back = input.readUInt16LE(r.offset);
      r.offset += 2;
    } else {
      len = (tag >> 2) + 1;
      back = input.readUInt32LE(r.offset);
      r.offset += 4;
    }
    if (back === 0 || back > o) throw new KafkaWireError("unknown", "a snappy block that points before its start");
    if (o + len > out.length) throw new KafkaWireError("unknown", "a snappy block that overruns its length");
    for (let i = 0; i < len; i++, o++) out[o] = out[o - back]!;
  }
  return out.subarray(0, o);
}

const XERIAL = Buffer.from([0x82, 0x53, 0x4e, 0x41, 0x50, 0x50, 0x59, 0x00]);

function snappy(input: Buffer, limit: number): Buffer {
  if (input.length < 16 || !input.subarray(0, 8).equals(XERIAL)) return snappyDecompress(input, limit);
  const parts: Buffer[] = [];
  let total = 0;
  let offset = 16; // magic, version, compatible version
  while (offset + 4 <= input.length) {
    const n = input.readInt32BE(offset);
    if (n <= 0) throw new KafkaWireError("unknown", "a snappy block with no length");
    offset += 4;
    const part = snappyDecompress(input.subarray(offset, offset + n), limit - total);
    total += part.length;
    parts.push(part);
    offset += n;
  }
  return Buffer.concat(parts);
}

/** The LZ4 frame format, its blocks linked or independent. */
export function lz4Decompress(input: Buffer, limit = Infinity): Buffer {
  if (input.readUInt32LE(0) !== 0x184d2204) throw new KafkaWireError("unknown", "not an LZ4 frame");
  const flg = input[4]!;
  let offset = 6 + (flg & 0x08 ? 8 : 0) + (flg & 0x01 ? 4 : 0) + 1;
  const blockChecksum = Boolean(flg & 0x10);
  // Grown as it is written and never past the limit (§W5): a few bytes of matches can name megabytes,
  // so the output is not a JS array of numbers sized by whatever the blocks say.
  let out = Buffer.alloc(Math.min(limit, Math.max(1024, input.length * 4)));
  let o = 0;
  const reserve = (n: number) => {
    if (o + n > limit) throw new OverBudget();
    if (o + n <= out.length) return;
    const grown = Buffer.alloc(Math.min(limit, Math.max(out.length * 2, o + n)));
    out.copy(grown, 0, 0, o);
    out = grown;
  };
  for (;;) {
    const size = input.readUInt32LE(offset);
    offset += 4;
    if (size === 0) break;
    const raw = (size & 0x80000000) !== 0;
    const n = size & 0x7fffffff;
    const block = input.subarray(offset, offset + n);
    offset += n + (blockChecksum ? 4 : 0);
    if (raw) {
      reserve(block.length);
      block.copy(out, o);
      o += block.length;
      continue;
    }
    let i = 0;
    while (i < block.length) {
      const token = block[i++]!;
      let literal = token >> 4;
      if (literal === 15) {
        let b: number;
        do literal += b = block[i++]!;
        while (b === 255);
      }
      reserve(literal);
      for (let k = 0; k < literal; k++) out[o++] = block[i++]!;
      if (i >= block.length) break;
      const back = block[i]! | (block[i + 1]! << 8);
      i += 2;
      let match = token & 15;
      if (match === 15) {
        let b: number;
        do match += b = block[i++]!;
        while (b === 255);
      }
      match += 4;
      if (back === 0 || back > o) throw new KafkaWireError("unknown", "an LZ4 block that points before its start");
      reserve(match);
      const from = o - back;
      for (let k = 0; k < match; k++) out[o++] = out[from + k]!;
    }
  }
  return out.subarray(0, o);
}

/** Runs a zlib call given the most it may produce; past that zlib throws, and that is a bound, not a fault. */
function bounded(run: () => Buffer): Buffer {
  try {
    return run();
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw new OverBudget();
    throw error;
  }
}

/** The content size a zstd frame declares in its header, when it declares one: known before any output is made. */
function zstdContentSize(data: Buffer): number | null {
  if (data.length < 6 || data.readUInt32LE(0) !== 0xfd2fb528) return null;
  const descriptor = data[4]!;
  const single = (descriptor & 0x20) !== 0;
  const sizeFlag = descriptor >> 6;
  const size = sizeFlag === 0 ? (single ? 1 : 0) : sizeFlag === 1 ? 2 : sizeFlag === 2 ? 4 : 8;
  if (size === 0) return null;
  const at = 5 + (single ? 0 : 1) + [0, 1, 2, 4][descriptor & 3]!;
  if (data.length < at + size) return null;
  if (size === 1) return data[at]!;
  if (size === 2) return data.readUInt16LE(at) + 256;
  if (size === 4) return data.readUInt32LE(at);
  return Number(data.readBigUInt64LE(at));
}

/** A record set's codec, decompressed to at most `limit` bytes (§W5). */
function decompress(codec: number, data: Buffer, limit: number): Buffer {
  switch (codec) {
    case 0:
      if (data.length > limit) throw new OverBudget();
      return data;
    case 1:
      return bounded(() => zlib.gunzipSync(data, { maxOutputLength: limit }));
    case 2:
      return snappy(data, limit);
    case 3:
      return lz4Decompress(data, limit);
    case 4: {
      const zstd = (zlib as unknown as { zstdDecompressSync?: (b: Buffer, o: { maxOutputLength: number }) => Buffer }).zstdDecompressSync;
      if (!zstd) throw new KafkaWireError("unknown", "this topic's records are zstd-compressed, which this runtime cannot read");
      const declared = zstdContentSize(data);
      if (declared !== null && declared > limit) throw new OverBudget();
      return bounded(() => zstd(data, { maxOutputLength: limit }));
    }
    default:
      throw new KafkaWireError("unknown", `unknown compression codec ${codec}`);
  }
}

/** A batch's records, decompressed and charged to the read's budget. */
function inflate(codec: number, data: Buffer, budget: DecodeBudget): Buffer {
  if (budget.bytes <= 0) throw new OverBudget();
  const out = decompress(codec, data, budget.bytes);
  budget.bytes -= out.length;
  return out;
}

// ------------------------------------------------------------------------------ records

export interface WireRecord {
  partition: number;
  offset: number;
  timestamp: number;
  key: Buffer | null;
  value: Buffer | null;
  /** In order, and a key may be there twice: Kafka's headers are a list, never a map. */
  headers: Array<{ key: string; value: Buffer | null }>;
}

/**
 * The records in a fetched partition's record set: magic-2 batches, a partial batch at the end
 * (the broker cuts at the size asked for) left out, control batches skipped, every batch's CRC
 * checked — a corrupt record shown as data would be worse than an error.
 */
export function decodeRecordSet(partition: number, data: Buffer, opts: DecodeOptions = {}): WireRecord[] {
  const budget = opts.budget ?? new DecodeBudget();
  const aborted = new AbortedTransactions(opts.aborted ?? []);
  const out: WireRecord[] = [];
  let offset = 0;
  try {
    while (offset + 12 <= data.length) {
      const baseOffset = Number(data.readBigInt64BE(offset));
      const batchLength = data.readInt32BE(offset + 8);
      if (batchLength < 0) throw new KafkaWireError("unknown", "a record batch with a negative length");
      if (offset + 12 + batchLength > data.length) break; // partial
      const batch = new Reader(data.subarray(offset + 12, offset + 12 + batchLength));
      offset += 12 + batchLength;
      batch.int32(); // partition leader epoch
      const magic = batch.int8();
      if (magic !== 2) throw new KafkaWireError("unknown", `a record batch of magic ${magic}; only magic 2 is read`);
      const crc = batch.uint32();
      if (crc32c(batch.buf.subarray(batch.offset)) !== crc) throw new KafkaWireError("unknown", "a record batch failed its CRC check");
      const attributes = batch.int16();
      const end = baseOffset + batch.int32() + 1; // last offset delta
      const baseTimestamp = batch.int64();
      batch.int64(); // max timestamp
      const producerId = batch.int64();
      batch.int16(); // producer epoch
      batch.int32(); // base sequence
      const count = batch.int32();
      const codec = attributes & 7;
      if (attributes & 0x20) {
        // A transaction marker, not a record. An ABORT marker ends its producer's aborted transaction (§W7).
        if (controlType(inflate(codec, batch.take(batch.remaining), budget)) === 0) aborted.end(producerId);
        opts.reached?.(end);
        continue;
      }
      // read_committed (§W7): an aborted transaction's records are not shown, from its first batch to its ABORT.
      if (attributes & 0x10 && aborted.covers(producerId, baseOffset)) {
        opts.reached?.(end);
        continue;
      }
      const records = new Reader(inflate(codec, batch.take(batch.remaining), budget));
      for (let i = 0; i < count && records.remaining > 0; i++) {
        if (--budget.records < 0) throw new OverBudget();
        const length = records.varint();
        const record = new Reader(records.take(length));
        record.int8(); // attributes
        const timestampDelta = Number(record.varlong());
        const offsetDelta = record.varint();
        const keyLength = record.varint();
        const key = keyLength < 0 ? null : record.take(keyLength);
        const valueLength = record.varint();
        const value = valueLength < 0 ? null : record.take(valueLength);
        const headerCount = record.varint();
        const headers: WireRecord["headers"] = [];
        for (let h = 0; h < headerCount; h++) {
          const k = record.take(record.varint()).toString("utf8");
          const vl = record.varint();
          headers.push({ key: k, value: vl < 0 ? null : record.take(vl) });
        }
        out.push({ partition, offset: baseOffset + offsetDelta, timestamp: baseTimestamp + timestampDelta, key, value, headers });
      }
      opts.reached?.(end);
    }
  } catch (error) {
    // The bound is reached: what was decoded is a prefix of the partition, and it is kept (§W5).
    if (!(error instanceof OverBudget)) throw error;
    budget.spent = true;
  }
  return out;
}

/** A fetch's aborted transaction for one partition: its producer and the offset its first record has. */
export interface AbortedTransaction {
  producerId: number;
  firstOffset: number;
}

export interface DecodeOptions {
  /** The fetch's aborted transactions for this partition (§W7). */
  aborted?: readonly AbortedTransaction[];
  /** The read's budget, shared by every partition it decodes (§W5). */
  budget?: DecodeBudget;
  /** Told the offset after each batch gone through, which one with no record to show has too. */
  reached?: (offset: number) => void;
}

/**
 * read_committed's view of a fetch's aborted transactions (§W7), kept as Kafka's own fetch collector
 * keeps it: per producer, the first offsets of its aborted transactions in order. A transactional
 * batch at or past the earliest of them belongs to that transaction, and the ABORT marker ends it.
 */
class AbortedTransactions {
  private readonly starts = new Map<number, number[]>();

  constructor(list: readonly AbortedTransaction[]) {
    for (const a of [...list].sort((x, y) => x.firstOffset - y.firstOffset)) {
      const queue = this.starts.get(a.producerId) ?? [];
      queue.push(a.firstOffset);
      this.starts.set(a.producerId, queue);
    }
  }

  covers(producerId: number, baseOffset: number): boolean {
    const first = this.starts.get(producerId)?.[0];
    return first !== undefined && first <= baseOffset;
  }

  end(producerId: number): void {
    const queue = this.starts.get(producerId);
    if (!queue) return;
    queue.shift();
    if (queue.length === 0) this.starts.delete(producerId);
  }
}

/** A control batch's record key is a version then a type: 0 is ABORT, 1 is COMMIT. */
function controlType(payload: Buffer): number | null {
  const r = new Reader(payload);
  r.varint(); // record length
  r.int8(); // attributes
  r.varlong(); // timestamp delta
  r.varint(); // offset delta
  const keyLength = r.varint();
  if (keyLength < 4) return null;
  return r.take(keyLength).readInt16BE(2);
}

/** One uncompressed magic-2 batch of one record — what a produce sends. */
export function encodeRecordBatch(record: { key: Buffer | null; value: Buffer; headers: WireRecord["headers"] }, now = Date.now()): Buffer {
  const body = new Writer().int8(0).varlong(0n).varint(0);
  if (record.key === null) body.varint(-1);
  else body.varint(record.key.length).raw(record.key);
  body.varint(record.value.length).raw(record.value).varint(record.headers.length);
  for (const h of record.headers) {
    const k = Buffer.from(h.key, "utf8");
    body.varint(k.length).raw(k);
    if (h.value === null) body.varint(-1);
    else body.varint(h.value.length).raw(h.value);
  }
  const encoded = body.done();
  const records = new Writer().varint(encoded.length).raw(encoded).done();
  const afterCrc = new Writer()
    .int16(0) // attributes: no compression, create time, not transactional
    .int32(0) // last offset delta
    .int64(now)
    .int64(now)
    .int64(-1) // producer id
    .int16(-1)
    .int32(-1)
    .int32(1)
    .raw(records)
    .done();
  const tail = new Writer().int32(0).int8(2).uint32(crc32c(afterCrc)).raw(afterCrc).done();
  return new Writer().int64(0).int32(tail.length).raw(tail).done();
}

/** Java's default partitioner for a keyed record: murmur2 of the key, made positive, modulo. */
export function murmur2Partition(key: Buffer, partitions: number): number {
  const m = 0x5bd1e995;
  let h = (0x9747b28c ^ key.length) | 0;
  let i = 0;
  const length4 = key.length & ~3;
  for (; i < length4; i += 4) {
    let k = (key[i]! & 0xff) | ((key[i + 1]! & 0xff) << 8) | ((key[i + 2]! & 0xff) << 16) | ((key[i + 3]! & 0xff) << 24);
    k = Math.imul(k, m);
    k ^= k >>> 24;
    k = Math.imul(k, m);
    h = Math.imul(h, m) ^ k;
  }
  const tail = key.length & 3;
  if (tail >= 3) h ^= (key[i + 2]! & 0xff) << 16;
  if (tail >= 2) h ^= (key[i + 1]! & 0xff) << 8;
  if (tail >= 1) {
    h ^= key[i]! & 0xff;
    h = Math.imul(h, m);
  }
  h ^= h >>> 13;
  h = Math.imul(h, m);
  h ^= h >>> 15;
  return (h & 0x7fffffff) % partitions;
}

// ---------------------------------------------------------------------------- connection

export type WireAuth =
  | { kind: "mtls"; keyPem: string; certPem: string }
  | { kind: "oauth"; token: string };

export interface WireTarget {
  host: string;
  port: number;
  /** The CA bundle the broker's certificate is checked against; the system roots when absent. */
  ca?: string;
  auth: WireAuth;
  deadline: number;
}

const API = { produce: 0, fetch: 1, listOffsets: 2, metadata: 3, saslHandshake: 17, saslAuthenticate: 36 } as const;
const CLIENT_ID = "integration-portal-playground";

/** One broker connection: framed requests, answers matched by correlation id. */
class Connection {
  private socket!: TLSSocket;
  private frames = new FrameSplitter();
  private correlation = 0;
  private waiting = new Map<number, { resolve: (r: Reader) => void; reject: (e: unknown) => void }>();
  private failure: unknown = null;

  constructor(private readonly target: WireTarget) {}

  async open(): Promise<void> {
    const { host, port, ca, auth } = this.target;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new KafkaWireError("timeout", `Timed out connecting to ${host}:${port}`)), this.left());
      this.socket = tlsConnect({
        host,
        port,
        servername: /^[\d.]+$|:/.test(host) ? undefined : host,
        ...(ca ? { ca } : {}),
        ...(auth.kind === "mtls" ? { key: auth.keyPem, cert: auth.certPem } : {}),
      });
      this.socket.once("secureConnect", () => {
        clearTimeout(timer);
        resolve();
      });
      this.socket.once("error", (error) => {
        clearTimeout(timer);
        reject(classifySocketError(error));
      });
    });
    this.socket.on("data", (chunk: Buffer) => this.receive(chunk));
    this.socket.on("error", (error) => this.fail(classifySocketError(error)));
    this.socket.on("close", () => this.fail(new KafkaWireError("network", `the broker at ${host}:${port} closed the connection`)));
    if (auth.kind === "oauth") await this.authenticate(auth.token);
  }

  private left(): number {
    return Math.max(1, this.target.deadline - Date.now());
  }

  private fail(error: unknown) {
    if (!this.failure) this.failure = error;
    for (const w of this.waiting.values()) w.reject(this.failure);
    this.waiting.clear();
  }

  private receive(chunk: Buffer) {
    // Everything a broker sends is read inside this: a throw from a socket's listener has no caller,
    // and ended the whole control plane on a frame shorter than its correlation id (review
    // 2026-12-23 §M3). A frame too large to read arrives here too. Every waiting request fails with
    // the reason, and the socket goes.
    try {
      for (const frame of this.frames.push(chunk)) {
        const r = new Reader(frame);
        const id = r.int32();
        const w = this.waiting.get(id);
        if (w) {
          this.waiting.delete(id);
          w.resolve(r);
        }
      }
    } catch (error) {
      this.fail(error instanceof KafkaWireError ? error : new KafkaWireError("unknown", "the broker sent an answer that is not Kafka's protocol"));
      this.close();
    }
  }

  request(apiKey: number, version: number, body: Buffer): Promise<Reader> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.correlation;
    const header = new Writer().int16(apiKey).int16(version).int32(id).string(CLIENT_ID).done();
    const frame = Buffer.concat([Buffer.alloc(4), header, body]);
    frame.writeInt32BE(frame.length - 4, 0);
    return new Promise<Reader>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new KafkaWireError("timeout", "Timed out waiting for the broker"));
      }, this.left());
      this.waiting.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.socket.write(frame);
    });
  }

  /** SASL OAUTHBEARER: the token the identity provider issued, never the client's secret. */
  private async authenticate(token: string) {
    const hs = await this.request(API.saslHandshake, 1, new Writer().string("OAUTHBEARER").done());
    const code = hs.int16();
    const mechanisms = hs.array((r) => r.string());
    if (code !== 0)
      throw new KafkaWireError("auth", `Authentication failed: the broker offers ${mechanisms.join(", ") || "no mechanism"}, not OAUTHBEARER`, code);
    const initial = Buffer.from(`n,,\x01auth=Bearer ${token}\x01\x01`, "utf8");
    const answer = await this.request(API.saslAuthenticate, 0, new Writer().bytes(initial).done());
    const error = answer.int16();
    const message = answer.string();
    if (error !== 0) throw new KafkaWireError("auth", `Authentication failed: ${message ?? KAFKA_ERRORS[error] ?? error}`, error);
  }

  close() {
    try {
      this.socket?.destroy();
    } catch {
      // already gone
    }
  }
}

// -------------------------------------------------------------------------------- client

interface PartitionMeta {
  partition: number;
  leader: number;
}

/** A request-scoped client: one bootstrap, a connection per partition leader, all closed at the end. */
export class WireClient {
  private connections = new Map<string, Connection>();
  private brokers = new Map<number, { host: string; port: number }>();

  constructor(private readonly target: WireTarget) {}

  private async connection(host: string, port: number): Promise<Connection> {
    const key = `${host}:${port}`;
    const existing = this.connections.get(key);
    if (existing) return existing;
    const c = new Connection({ ...this.target, host, port });
    this.connections.set(key, c);
    await c.open();
    return c;
  }

  private bootstrap() {
    return this.connection(this.target.host, this.target.port);
  }

  private async leader(id: number): Promise<Connection> {
    const b = this.brokers.get(id);
    if (!b) throw new KafkaWireError("unknown", `no broker ${id} in the cluster's metadata`);
    return this.connection(b.host, b.port);
  }

  /** The topic's partitions and their leaders; a topic is never created by asking (auto-create off). */
  async metadata(topic: string): Promise<PartitionMeta[]> {
    const c = await this.bootstrap();
    const r = await c.request(API.metadata, 5, new Writer().array([topic], (w, t) => w.string(t)).int8(0).done());
    r.int32(); // throttle
    for (const b of r.array((x) => ({ id: x.int32(), host: x.string()!, port: x.int32(), rack: x.string() })))
      this.brokers.set(b.id, { host: b.host, port: b.port });
    r.string(); // cluster id
    r.int32(); // controller
    const topics = r.array((x) => ({
      error: x.int16(),
      name: x.string(),
      internal: x.bool(),
      partitions: x.array((p) => {
        const meta = { error: p.int16(), partition: p.int32(), leader: p.int32() };
        p.array((q) => q.int32());
        p.array((q) => q.int32());
        p.array((q) => q.int32());
        return meta;
      }),
    }));
    const found = topics.find((t) => t.name === topic);
    if (!found) throw new KafkaWireError("unknown", `${topic} is not in the cluster's metadata`, 3);
    if (found.error !== 0) throw brokerError(found.error, topic);
    return found.partitions.map((p) => ({ partition: p.partition, leader: p.leader })).sort((a, b) => a.partition - b.partition);
  }

  /** Per partition, the offset for a timestamp — or -1 latest / -2 earliest — grouped by leader. */
  async listOffsets(topic: string, partitions: PartitionMeta[], timestamp: number): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    for (const [leaderId, group] of byLeader(partitions)) {
      const c = await this.leader(leaderId);
      const body = new Writer()
        .int32(-1)
        .int8(1) // read committed
        .array([topic], (w, t) => w.string(t).array(group, (x, p) => x.int32(p.partition).int64(timestamp)))
        .done();
      const r = await c.request(API.listOffsets, 2, body);
      r.int32();
      for (const t of r.array((x) => ({
        name: x.string(),
        partitions: x.array((p) => ({ partition: p.int32(), error: p.int16(), timestamp: p.int64(), offset: p.int64() })),
      })))
        for (const p of t.partitions) {
          if (p.error !== 0) throw brokerError(p.error, `${topic}[${p.partition}]`);
          out.set(p.partition, p.offset);
        }
    }
    return out;
  }

  /**
   * One fetch round from each leader, from the offsets given; records per partition, read as a
   * read_committed consumer reads (§W7) and charged to the read's budget (§W5).
   */
  async fetch(
    topic: string,
    partitions: PartitionMeta[],
    from: Map<number, number>,
    maxWaitMs: number,
    budget: DecodeBudget = new DecodeBudget(),
    reached: Map<number, number> = new Map(),
  ): Promise<Map<number, WireRecord[]>> {
    const out = new Map<number, WireRecord[]>();
    for (const [leaderId, group] of byLeader(partitions)) {
      const c = await this.leader(leaderId);
      const body = new Writer()
        .int32(-1)
        .int32(Math.max(0, Math.min(maxWaitMs, this.target.deadline - Date.now() - 50)))
        .int32(1)
        .int32(FETCH_MAX_BYTES)
        .int8(1) // read committed
        .array([topic], (w, t) =>
          w.string(t).array(group, (x, p) => x.int32(p.partition).int64(from.get(p.partition) ?? 0).int32(FETCH_PARTITION_MAX_BYTES)),
        )
        .done();
      const r = await c.request(API.fetch, 4, body);
      r.int32();
      for (const t of r.array((x) => ({
        name: x.string(),
        partitions: x.array((p) => {
          const partition = p.int32();
          const error = p.int16();
          p.int64(); // high watermark
          p.int64(); // last stable offset
          const aborted = p.array((q) => ({ producerId: q.int64(), firstOffset: q.int64() }));
          return { partition, error, aborted, records: p.bytes() };
        }),
      })))
        for (const p of t.partitions) {
          if (p.error !== 0 && p.error !== 1) throw brokerError(p.error, `${topic}[${p.partition}]`);
          out.set(p.partition, p.records ? decodeRecordSet(p.partition, p.records, {
            aborted: p.aborted, budget, reached: (offset) => reached.set(p.partition, offset),
          }) : []);
        }
    }
    return out;
  }

  async produce(topic: string, partition: number, leaderId: number, batch: Buffer, timeoutMs: number): Promise<number> {
    const c = await this.leader(leaderId);
    const body = new Writer()
      .string(null)
      .int16(-1) // acks: all in-sync replicas
      .int32(timeoutMs)
      .array([topic], (w, t) => w.string(t).array([partition], (x, p) => x.int32(p).bytes(batch)))
      .done();
    const r = await c.request(API.produce, 3, body);
    let offset = -1;
    for (const t of r.array((x) => ({
      name: x.string(),
      partitions: x.array((p) => ({ partition: p.int32(), error: p.int16(), offset: p.int64(), logAppendTime: p.int64() })),
    })))
      for (const p of t.partitions) {
        if (p.error !== 0) throw brokerError(p.error, `${topic}[${p.partition}]`);
        offset = p.offset;
      }
    // An answer that names no partition is not a confirmation that anything was written.
    if (offset < 0) throw new KafkaWireError("unknown", "the broker did not confirm where the record was written");
    return offset;
  }

  close() {
    for (const c of this.connections.values()) c.close();
    this.connections.clear();
  }
}

function byLeader(partitions: PartitionMeta[]): Map<number, PartitionMeta[]> {
  const out = new Map<number, PartitionMeta[]>();
  for (const p of partitions) out.set(p.leader, [...(out.get(p.leader) ?? []), p]);
  return out;
}

// ------------------------------------------------------------------------- the two calls

export type ReadPosition =
  | { kind: "latest"; count: number }
  | { kind: "earliest" }
  | { kind: "offset"; offset: number }
  | { kind: "timestamp"; at: number };

export interface WireMessage {
  partition: number;
  offset: number;
  timestamp: number;
  key: string | null;
  headers: MessageHeader[];
  value: string;
  valueEncoding: "utf8" | "base64";
  valueTruncated: boolean;
}

/** One header as the console carries it: `null` is a header with no value, which is not an empty one. */
export interface MessageHeader {
  key: string;
  value: string | null;
  /** Only where the value's bytes are not text. */
  valueEncoding?: "base64";
}

/**
 * A record's headers as a read answers with them, in order and with every repeat. They went through an object
 * before, which kept the last of a repeated key and made a null value an empty one (review 2027-01-01).
 */
export function headersOf(headers: WireRecord["headers"]): MessageHeader[] {
  return headers.map(({ key, value }) =>
    value === null ? { key, value }
      : value.includes(0) || !isUtf8(value) ? { key, value: value.toString("base64"), valueEncoding: "base64" }
        : { key, value: value.toString("utf8") });
}

/** The headers of a write, as the batch has them. */
export function wireHeaders(headers: readonly Omit<MessageHeader, "valueEncoding">[]): WireRecord["headers"] {
  return headers.map(({ key, value }) => ({ key, value: value === null ? null : Buffer.from(value, "utf8") }));
}

export const VALUE_PREVIEW_BYTES = 64 * 1024;

/**
 * A value as the console shows it: text when it is text, base64 when it is not — a schema-registry
 * framed record starts with the magic byte 0, and anything with a NUL in it is not text.
 */
export function previewValue(raw: Buffer | null): Pick<WireMessage, "value" | "valueEncoding" | "valueTruncated"> {
  const bytes = raw ?? Buffer.alloc(0);
  const binary = bytes.includes(0) || !isUtf8(bytes);
  let end = Math.min(bytes.length, VALUE_PREVIEW_BYTES);
  // If the first excluded byte is a continuation, omit the whole split character.
  if (!binary && end < bytes.length) {
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  }
  const slice = bytes.subarray(0, end);
  return {
    value: binary ? slice.toString("base64") : slice.toString("utf8"),
    valueEncoding: binary ? "base64" : "utf8",
    valueTruncated: bytes.length > VALUE_PREVIEW_BYTES,
  };
}

/** Where a partition's read starts and how much of it there is, between its two watermarks. */
export function startOffset(low: number, high: number, position: ReadPosition | { kind: "resolved"; offset: number }): { start: number; count: number } {
  if (position.kind === "latest") {
    const start = Math.max(low, high - position.count);
    return { start, count: high - start };
  }
  const wanted = position.kind === "earliest" ? low : position.kind === "offset" || position.kind === "resolved" ? position.offset : high;
  const start = Math.min(Math.max(low, wanted), high);
  return { start, count: high - start };
}

/**
 * The most a read answers with (review 2026-12-11 §W11): the server's cap, and for a latest N the N
 * the caller asked for. Without the second, one record from each of three partitions came back as three.
 */
export function readCap(maxMessages: number, position: ReadPosition): number {
  return position.kind === "latest" ? Math.min(maxMessages, position.count) : maxMessages;
}

/**
 * The records a read answers with, of those it collected: at most `cap`, and for a latest N the
 * newest by timestamp then offset, across every partition read (§W11).
 */
export function windowRecords<T extends { timestamp: number; offset: number }>(records: readonly T[], cap: number, latest: boolean): T[] {
  const sorted = [...records].sort((a, b) => a.timestamp - b.timestamp || a.offset - b.offset);
  return latest ? sorted.slice(Math.max(0, sorted.length - cap)) : sorted.slice(0, cap);
}

/**
 * Read up to `maxMessages`, never joining a group. Every lookup and every fetch shares one deadline
 * computed once — a topic with forty partitions does not take forty timeouts — and whatever was
 * assembled when it passes is what comes back. Latest-N across several partitions takes each
 * partition's newest records up to a share of the cap (rounded up), so it is approximate, as the
 * predecessor's was; the answer is then cut to exactly the cap (§W11). Every partition's records
 * come out of one shared decode budget, and the read stops when it is spent (§W5).
 */
export async function readMessages(
  target: WireTarget,
  topic: string,
  opts: { partition: number | null; position: ReadPosition; maxMessages: number },
): Promise<{ messages: WireMessage[]; partitionsRead: number[] }> {
  const client = new WireClient(target);
  const budget = new DecodeBudget();
  try {
    const all = await client.metadata(topic);
    const partitions = opts.partition === null ? all : all.filter((p) => p.partition === opts.partition);
    if (partitions.length === 0) throw new KafkaWireError("unknown", `${topic} has no partition ${opts.partition}`, 3);
    const low = await client.listOffsets(topic, partitions, -2);
    const high = await client.listOffsets(topic, partitions, -1);
    const at = opts.position.kind === "timestamp" ? await client.listOffsets(topic, partitions, opts.position.at) : null;
    const cap = readCap(opts.maxMessages, opts.position);
    const perPartition = Math.max(1, Math.ceil(cap / partitions.length));
    const next = new Map<number, number>();
    const want = new Map<number, number>();
    for (const p of partitions) {
      const lo = low.get(p.partition) ?? 0;
      const hi = high.get(p.partition) ?? 0;
      let position: Parameters<typeof startOffset>[2] = opts.position;
      if (at) {
        const o = at.get(p.partition) ?? -1;
        position = { kind: "resolved", offset: o < 0 ? Number.MAX_SAFE_INTEGER : o };
      } else if (opts.position.kind === "latest") position = { kind: "latest", count: Math.min(opts.position.count, perPartition) };
      const { start, count } = startOffset(lo, hi, position);
      const take = Math.min(count, perPartition);
      if (take > 0) {
        next.set(p.partition, start);
        want.set(p.partition, take);
      }
    }
    const collected: WireRecord[] = [];
    const ends = new Map<number, number>(partitions.map((p) => [p.partition, high.get(p.partition) ?? 0]));
    while (next.size > 0 && Date.now() < target.deadline && collected.length < cap && !budget.spent) {
      const active = partitions.filter((p) => next.has(p.partition));
      const reached = new Map<number, number>();
      const batch = await client.fetch(topic, active, next, 500, budget, reached);
      let progressed = false;
      for (const p of active) {
        const from = next.get(p.partition)!;
        const end = ends.get(p.partition)!;
        const records = (batch.get(p.partition) ?? []).filter((r) => r.offset >= from && r.offset < end);
        const left = want.get(p.partition)!;
        const taken = records.slice(0, left);
        collected.push(...taken);
        // Past what was gone through and not only past what is shown: a fetch of nothing but an aborted
        // transaction ended the read in front of the records behind it (review 2026-12-23, round 5).
        const last = Math.max(from, reached.get(p.partition) ?? 0, records.length ? records[records.length - 1]!.offset + 1 : 0);
        if (last > from) progressed = true;
        const remaining = left - taken.length;
        if (remaining <= 0 || last >= end) {
          next.delete(p.partition);
          want.delete(p.partition);
        } else {
          next.set(p.partition, last);
          want.set(p.partition, remaining);
        }
      }
      // The broker had no whole batch to give from here on, so there is nothing further to wait for.
      if (!progressed) break;
    }
    const windowed = windowRecords(collected, cap, opts.position.kind === "latest");
    return {
      messages: windowed.map((r) => ({
        partition: r.partition,
        offset: r.offset,
        timestamp: r.timestamp,
        key: r.key ? r.key.toString("utf8") : null,
        headers: headersOf(r.headers),
        ...previewValue(r.value),
      })),
      partitionsRead: [...want.keys(), ...partitions.map((p) => p.partition)].filter((v, i, a) => a.indexOf(v) === i).sort((a, b) => a - b),
    };
  } finally {
    client.close();
  }
}

/** Produce exactly one record and wait for every in-sync replica, inside the same deadline. */
export async function produceMessage(
  target: WireTarget,
  topic: string,
  opts: { key: string | null; headers: readonly Omit<MessageHeader, "valueEncoding">[]; value: string; partition: number | null },
): Promise<{ partition: number; offset: number; durationMs: number }> {
  const started = Date.now();
  const client = new WireClient(target);
  try {
    const partitions = await client.metadata(topic);
    const key = opts.key === null ? null : Buffer.from(opts.key, "utf8");
    const index =
      opts.partition ?? (key ? murmur2Partition(key, partitions.length) : Math.floor(Math.random() * partitions.length));
    const meta = partitions.find((p) => p.partition === index);
    if (!meta) throw new KafkaWireError("unknown", `${topic} has no partition ${index}`, 3);
    if (meta.leader < 0) throw brokerError(5, `${topic}[${index}]`);
    const batch = encodeRecordBatch({
      key,
      value: Buffer.from(opts.value, "utf8"),
      headers: wireHeaders(opts.headers),
    });
    const offset = await client.produce(topic, index, meta.leader, batch, Math.max(1, target.deadline - Date.now()));
    return { partition: index, offset, durationMs: Date.now() - started };
  } finally {
    client.close();
  }
}

// ------------------------------------------------------------------------- OAuth exchange

/**
 * The client-credentials exchange at the stage's identity provider. The secret goes there and
 * nowhere else — the broker is given the token. An identity provider that refuses is an `auth`
 * failure naming its answer, distinct from an ACL denial.
 */
export async function oauthToken(
  tokenUrl: string,
  clientId: string,
  clientSecret: string,
  opts: { ca?: string; deadline: number },
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(tokenUrl, {
      method: "POST",
      // A redirect would carry the secret on with it, as in `auth-oidc.ts` (review 2026-12-23 §M10).
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`,
      },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(Math.max(1, opts.deadline - Date.now())),
      ...(opts.ca ? { tls: { ca: opts.ca } } : {}),
    } as RequestInit);
  } catch (error) {
    throw new KafkaWireError("auth", `Authentication failed: the identity provider did not answer (${(error as Error).message})`);
  }
  const body = (await response.json().catch(() => null)) as { access_token?: string; error?: string; error_description?: string } | null;
  if (!response.ok || !body?.access_token)
    throw new KafkaWireError(
      "auth",
      `Authentication failed: the identity provider answered ${response.status}${body?.error ? ` ${body.error}` : ""}${body?.error_description ? ` — ${body.error_description}` : ""}`,
    );
  return body.access_token;
}

// --------------------------------------------------------------------------- concurrency

const MAX_IN_FLIGHT = 4;
let inFlight = 0;

/**
 * At most four playground wire operations at once, process-wide: each holds TLS connections to the
 * broker, and a console must not be able to queue up a burst of them. Past the cap the caller is
 * answered at once, before anything connects. Taken only after every authorization check passed,
 * so a refused request never holds a slot.
 */
export async function withWireSlot<T>(run: () => Promise<T>): Promise<T | "busy"> {
  if (inFlight >= MAX_IN_FLIGHT) return "busy";
  inFlight++;
  try {
    return await run();
  } finally {
    inFlight--;
  }
}
