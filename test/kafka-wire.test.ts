import { describe, expect, test } from "bun:test";
import zlib from "node:zlib";
import {
  DecodeBudget,
  FETCH_MAX_BYTES,
  FETCH_PARTITION_MAX_BYTES,
  FrameSplitter,
  KafkaWireError,
  MAX_FRAME_BYTES,
  VALUE_PREVIEW_BYTES,
  classifySocketError,
  crc32c,
  decodeRecordSet,
  encodeRecordBatch,
  headersOf,
  lz4Decompress,
  murmur2Partition,
  previewValue,
  readCap,
  snappyDecompress,
  startOffset,
  windowRecords,
  wireHeaders,
  withWireSlot,
} from "../control-plane/src/kafka-wire.ts";

/**
 * The playground's native Kafka client (kafka-playground, "The playground talks to the broker
 * natively"), in the parts that are decisions rather than sockets: the record batch it writes and
 * reads, the four codecs a producer may have used, the partitioner a keyed write must agree with,
 * where a read starts, how a failure is attributed to a stage, and the in-flight cap.
 *
 * The sockets themselves — TLS, SASL OAUTHBEARER, Metadata, ListOffsets, Fetch, Produce — are
 * exercised against the lab's real broker in test/kafka-lab.test.ts.
 */

// A batch as encodeRecordBatch lays it out: baseOffset(8) length(4) epoch(4) magic(1) crc(4), then
// the 40 bytes from attributes to the record count, then the records.
const HEAD = 8 + 4 + 4 + 1 + 4;
const AFTER_CRC = 40;

/** The same batch with its records compressed by `codec`, its CRC and length made right again. */
function recompress(batch: Buffer, codec: number, compress: (records: Buffer) => Buffer, baseOffset = 0, attributes = 0): Buffer {
  const header = Buffer.from(batch.subarray(HEAD, HEAD + AFTER_CRC));
  header.writeInt16BE(codec | attributes, 0);
  const afterCrc = Buffer.concat([header, compress(batch.subarray(HEAD + AFTER_CRC))]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32c(afterCrc));
  const tail = Buffer.concat([Buffer.from([0, 0, 0, 0, 2]), crc, afterCrc]);
  const prefix = Buffer.alloc(12);
  prefix.writeBigInt64BE(BigInt(baseOffset));
  prefix.writeInt32BE(tail.length, 8);
  return Buffer.concat([prefix, tail]);
}

const record = {
  key: Buffer.from("order-1"),
  value: Buffer.from('{"orderId":"1"}'),
  headers: [{ key: "source", value: Buffer.from("playground") }],
};

describe("the record batch", () => {
  test("CRC-32C is Castagnoli's, as magic 2 checks it", () => {
    expect(crc32c(Buffer.from("123456789"))).toBe(0xe3069283);
  });

  test("what a produce writes is what a fetch reads back: key, value, headers and timestamp", () => {
    const at = Date.UTC(2026, 11, 10, 12);
    const [read] = decodeRecordSet(3, encodeRecordBatch(record, at));
    expect(read!.partition).toBe(3);
    expect(read!.offset).toBe(0);
    expect(read!.timestamp).toBe(at);
    expect(read!.key!.toString()).toBe("order-1");
    expect(read!.value!.toString()).toBe('{"orderId":"1"}');
    expect(read!.headers.map((h) => [h.key, h.value!.toString()])).toEqual([["source", "playground"]]);
  });

  test("headers keep their order, every repeat, null and bytes that are not text", () => {
    const sent = [
      { key: "tag", value: "a" },
      { key: "2", value: "" },
      { key: "tag", value: "b" },
      { key: "1", value: null },
    ];
    const [read] = decodeRecordSet(0, encodeRecordBatch({ ...record, headers: wireHeaders(sent) }));
    expect(headersOf(read!.headers)).toEqual(sent);
    expect(headersOf([{ key: "id", value: Buffer.from([0xff, 0x01]) }, { key: "nul", value: Buffer.from([0]) }])).toEqual([
      { key: "id", value: "/wE=", valueEncoding: "base64" },
      { key: "nul", value: "AA==", valueEncoding: "base64" },
    ]);
  });

  test("a record without a key reads back without one", () => {
    const [read] = decodeRecordSet(0, encodeRecordBatch({ ...record, key: null, headers: [] }));
    expect(read!.key).toBeNull();
  });

  test("offsets come from each batch's base; a partial batch at the end is left out, a control batch skipped", () => {
    const one = recompress(encodeRecordBatch(record), 0, (r) => r, 41);
    const marker = recompress(encodeRecordBatch(record), 0, (r) => r, 42, 0x20);
    const two = recompress(encodeRecordBatch(record), 0, (r) => r, 43);
    const set = Buffer.concat([one, marker, two, two.subarray(0, two.length - 5)]);
    expect(decodeRecordSet(0, set).map((r) => r.offset)).toEqual([41, 43]);
  });

  test("a batch that fails its CRC is an error, not data", () => {
    const batch = encodeRecordBatch(record);
    batch[batch.length - 3] = batch[batch.length - 3]! ^ 0xff;
    expect(() => decodeRecordSet(0, batch)).toThrow(/CRC/);
  });
});

describe("the codecs a producer may have used", () => {
  const plain = encodeRecordBatch(record);
  const decoded = (batch: Buffer) => decodeRecordSet(0, batch)[0]!.value!.toString();

  test("gzip and zstd", () => {
    expect(decoded(recompress(plain, 1, (r) => zlib.gzipSync(r)))).toBe('{"orderId":"1"}');
    const zstd = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
    if (zstd) expect(decoded(recompress(plain, 4, (r) => zstd(r)))).toBe('{"orderId":"1"}');
  });

  test("snappy, raw and in xerial framing, with a back-reference", () => {
    // "abc" as a literal, then a copy of six bytes from three back.
    const raw = Buffer.from([9, 0x08, 0x61, 0x62, 0x63, 0x09, 3]);
    expect(snappyDecompress(raw).toString()).toBe("abcabcabc");
    // A literal of the whole batch's records, framed as Kafka's Java producer frames it.
    const literal = (r: Buffer) => {
      const length = [];
      for (let n = r.length; ; n >>>= 7) {
        if (n < 0x80) {
          length.push(n);
          break;
        }
        length.push((n & 0x7f) | 0x80);
      }
      const block = Buffer.concat([Buffer.from(length), Buffer.from([60 << 2, r.length - 1]), r]);
      const header = Buffer.from([0x82, 0x53, 0x4e, 0x41, 0x50, 0x50, 0x59, 0x00, 0, 0, 0, 1, 0, 0, 0, 1]);
      const size = Buffer.alloc(4);
      size.writeInt32BE(block.length);
      return Buffer.concat([header, size, block]);
    };
    expect(decoded(recompress(plain, 2, literal))).toBe('{"orderId":"1"}');
  });

  test("snappy that points before its start is refused", () => {
    expect(() => snappyDecompress(Buffer.from([4, 0x09, 3]))).toThrow(KafkaWireError);
  });

  test("an LZ4 frame, compressed and stored blocks", () => {
    const frame = (...blocks: Buffer[]) => {
      const parts: Buffer[] = [Buffer.from([0x04, 0x22, 0x4d, 0x18, 0x60, 0x40, 0x82])];
      for (const block of blocks) parts.push(block);
      parts.push(Buffer.alloc(4));
      return Buffer.concat(parts);
    };
    const sized = (block: Buffer, stored = false) => {
      const size = Buffer.alloc(4);
      size.writeUInt32LE((block.length | (stored ? 0x80000000 : 0)) >>> 0);
      return Buffer.concat([size, block]);
    };
    // "abc", then six bytes from three back, then "xyz".
    const compressed = Buffer.from([0x32, 0x61, 0x62, 0x63, 3, 0, 0x30, 0x78, 0x79, 0x7a]);
    expect(lz4Decompress(frame(sized(compressed))).toString()).toBe("abcabcabcxyz");
    expect(lz4Decompress(frame(sized(Buffer.from("plain"), true))).toString()).toBe("plain");
    const literal = (r: Buffer): Buffer => {
      // One sequence of literals only: the token's 15 and its length bytes.
      const extra: number[] = [];
      for (let n = r.length - 15; ; n -= 255) {
        if (n < 255) {
          extra.push(n);
          break;
        }
        extra.push(255);
      }
      return frame(sized(Buffer.concat([Buffer.from([0xf0, ...extra]), r])));
    };
    expect(decoded(recompress(plain, 3, literal))).toBe('{"orderId":"1"}');
  });
});

describe("where a keyed write lands", () => {
  // Kafka's own murmur2 vectors (UtilsTest.testMurmur2): the partition a keyed record goes to has to
  // be the one a Java producer would choose, or one key's records would split across partitions.
  test.each([
    ["21", -973932308],
    ["foobar", -790332482],
    ["a-little-bit-long-string", -985981536],
    ["a-little-bit-longer-string", -1486304829],
    ["lkjh234lh9fiuh90y23oiuhsafujhadof229phr9h19h89h8", -58897971],
    ["abc", 479470107],
  ])("murmur2(%s)", (key, hash) => {
    expect(murmur2Partition(Buffer.from(key), 0x7fffffff)).toBe((hash & 0x7fffffff) % 0x7fffffff);
    expect(murmur2Partition(Buffer.from(key), 12)).toBe((hash & 0x7fffffff) % 12);
  });
});

describe("where a read starts", () => {
  test("latest N stays inside the watermarks; earliest is the low one; an offset is clamped", () => {
    expect(startOffset(10, 50, { kind: "latest", count: 5 })).toEqual({ start: 45, count: 5 });
    expect(startOffset(10, 12, { kind: "latest", count: 5 })).toEqual({ start: 10, count: 2 });
    expect(startOffset(10, 50, { kind: "earliest" })).toEqual({ start: 10, count: 40 });
    expect(startOffset(10, 50, { kind: "offset", offset: 3 })).toEqual({ start: 10, count: 40 });
    expect(startOffset(10, 50, { kind: "offset", offset: 70 })).toEqual({ start: 50, count: 0 });
    expect(startOffset(10, 50, { kind: "resolved", offset: 20 })).toEqual({ start: 20, count: 30 });
  });
});

describe("what the console is shown", () => {
  test("invalid text stays lossless and a preview never splits a UTF-8 character", () => {
    const invalid = Buffer.from([0x22, 0xff, 0x22]);
    expect(previewValue(invalid)).toEqual({ value: invalid.toString("base64"), valueEncoding: "base64", valueTruncated: false });
    const prefix = "a".repeat(VALUE_PREVIEW_BYTES - 1);
    const text = previewValue(Buffer.from(prefix + "🌱"));
    expect(text.valueEncoding).toBe("utf8");
    expect(text.valueTruncated).toBe(true);
    expect(text.value.length).toBe(prefix.length);
    expect(previewValue(Buffer.from(prefix + "bc\0")).valueEncoding).toBe("base64");
  });

  test("text stays text; a schema-registry frame or a NUL is base64; a long value is cut and says so", () => {
    expect(previewValue(Buffer.from('{"a":1}'))).toEqual({ value: '{"a":1}', valueEncoding: "utf8", valueTruncated: false });
    expect(previewValue(Buffer.from([0, 0, 0, 0, 7, 2]))).toMatchObject({ valueEncoding: "base64", value: "AAAAAAcC" });
    const long = previewValue(Buffer.alloc(VALUE_PREVIEW_BYTES + 1, 0x61));
    expect(long.value.length).toBe(VALUE_PREVIEW_BYTES);
    expect(long.valueTruncated).toBe(true);
    expect(previewValue(null)).toEqual({ value: "", valueEncoding: "utf8", valueTruncated: false });
  });

  test("a failure is attributed by what it says: a refused TLS port is the network, not TLS", () => {
    expect(classifySocketError(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9400"), { code: "ECONNREFUSED" })).stage).toBe("network");
    expect(classifySocketError(Object.assign(new Error("self signed certificate"), { code: "SELF_SIGNED_CERT_IN_CHAIN" })).stage).toBe("tls");
    expect(classifySocketError(new Error("handshake failure")).stage).toBe("tls");
    expect(classifySocketError(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })).stage).toBe("timeout");
    expect(classifySocketError(new Error("something else")).stage).toBe("unknown");
    const already = new KafkaWireError("authorization", "denied");
    expect(classifySocketError(already)).toBe(already);
  });
});

describe("the in-flight cap", () => {
  test("a fifth operation at once is turned away before it starts, and a finished one frees its slot", async () => {
    const release: Array<() => void> = [];
    const running = Array.from({ length: 4 }, () => withWireSlot(() => new Promise<string>((resolve) => release.push(() => resolve("done")))));
    let started = false;
    expect(await withWireSlot(async () => (started = true))).toBe("busy");
    expect(started).toBe(false);
    for (const r of release) r();
    expect(await Promise.all(running)).toEqual(["done", "done", "done", "done"]);
    expect(await withWireSlot(async () => "again")).toBe("again");
  });
});

/** A batch as a producer in a transaction, or a transaction marker, writes it: its offset, producer and attribute bits. */
function asProducer(batch: Buffer, opts: { baseOffset: number; producerId: number; attributes: number }): Buffer {
  const out = Buffer.from(batch);
  out.writeBigInt64BE(BigInt(opts.baseOffset), 0);
  out.writeInt16BE(opts.attributes, HEAD);
  out.writeBigInt64BE(BigInt(opts.producerId), HEAD + 22);
  out.writeUInt32BE(crc32c(out.subarray(HEAD)), HEAD - 4);
  return out;
}

const text = (value: string) => encodeRecordBatch({ key: null, value: Buffer.from(value), headers: [] }, 0);

describe("read_committed (review 2026-12-11 §W7)", () => {
  // A partition as a broker keeps it. Producer 7 commits (0-2), aborts (3-5) and commits again (9-10);
  // producer 9 writes a plain record (6) and a committed transaction (7-8). Markers are control batches.
  const partition = Buffer.concat([
    asProducer(text("p7-committed-1"), { baseOffset: 0, producerId: 7, attributes: 0x10 }),
    asProducer(text("p7-committed-2"), { baseOffset: 1, producerId: 7, attributes: 0x10 }),
    asProducer(encodeRecordBatch({ key: Buffer.from([0, 0, 0, 1]), value: Buffer.alloc(0), headers: [] }, 0), { baseOffset: 2, producerId: 7, attributes: 0x30 }),
    asProducer(text("p7-aborted-1"), { baseOffset: 3, producerId: 7, attributes: 0x10 }),
    asProducer(text("p7-aborted-2"), { baseOffset: 4, producerId: 7, attributes: 0x10 }),
    asProducer(encodeRecordBatch({ key: Buffer.from([0, 0, 0, 0]), value: Buffer.alloc(0), headers: [] }, 0), { baseOffset: 5, producerId: 7, attributes: 0x30 }),
    asProducer(text("plain"), { baseOffset: 6, producerId: 9, attributes: 0 }),
    asProducer(text("p9-committed"), { baseOffset: 7, producerId: 9, attributes: 0x10 }),
    asProducer(encodeRecordBatch({ key: Buffer.from([0, 0, 0, 1]), value: Buffer.alloc(0), headers: [] }, 0), { baseOffset: 8, producerId: 9, attributes: 0x30 }),
    asProducer(text("p7-after-abort"), { baseOffset: 9, producerId: 7, attributes: 0x10 }),
    asProducer(encodeRecordBatch({ key: Buffer.from([0, 0, 0, 1]), value: Buffer.alloc(0), headers: [] }, 0), { baseOffset: 10, producerId: 7, attributes: 0x30 }),
  ]);
  const shown = (set: Buffer, aborted?: Array<{ producerId: number; firstOffset: number }>) =>
    decodeRecordSet(0, set, aborted ? { aborted } : {}).map((r) => [r.offset, r.value!.toString()]);

  test("an aborted transaction is skipped from its first batch to its ABORT marker, and nothing else", () => {
    expect(shown(partition, [{ producerId: 7, firstOffset: 3 }])).toEqual([
      [0, "p7-committed-1"],
      [1, "p7-committed-2"],
      [6, "plain"],
      [7, "p9-committed"],
      [9, "p7-after-abort"],
    ]);
  });

  test("the offset gone through is told also where there is no record to show (review 2026-12-23, round 5)", () => {
    const aborted = Buffer.concat([
      asProducer(text("a"), { baseOffset: 3, producerId: 7, attributes: 0x10 }),
      asProducer(text("b"), { baseOffset: 4, producerId: 7, attributes: 0x10 }),
    ]);
    let reached = 0;
    const records = decodeRecordSet(0, aborted, { aborted: [{ producerId: 7, firstOffset: 3 }], reached: (offset) => (reached = offset) });
    expect([records.length, reached]).toEqual([0, 5]);
  });

  test("without the aborted list the aborted records are the ones shown, which is the defect", () => {
    expect(shown(partition).map(([offset]) => offset)).toContain(4);
  });
});

describe("what one read may hold (review 2026-12-11 §W5)", () => {
  test("a frame that declares more than the ceiling is refused from its four length bytes", () => {
    const header = Buffer.alloc(4);
    header.writeInt32BE(MAX_FRAME_BYTES + 1);
    expect(() => new FrameSplitter().push(header)).toThrow(KafkaWireError);
    header.writeInt32BE(-1);
    expect(() => new FrameSplitter().push(header)).toThrow(KafkaWireError);
  });

  test("frames split across chunks come back whole, and several in one chunk come back apart", () => {
    const framed = (body: string) => {
      const h = Buffer.alloc(4);
      h.writeInt32BE(body.length);
      return Buffer.concat([h, Buffer.from(body)]);
    };
    const bytes = Buffer.concat([framed("hello"), framed("world!")]);
    const splitter = new FrameSplitter();
    expect(splitter.push(bytes.subarray(0, 3))).toEqual([]);
    expect(splitter.push(bytes.subarray(3)).map((f) => f.toString())).toEqual(["hello", "world!"]);
  });

  test("a gzip batch that inflates past the budget is refused before it is inflated; what came before is kept", () => {
    const bomb = recompress(encodeRecordBatch({ key: null, value: Buffer.alloc(200_000, 0x61), headers: [] }, 0), 1, (r) => zlib.gzipSync(r));
    expect(decodeRecordSet(0, bomb)[0]!.value!.length).toBe(200_000);
    const budget = new DecodeBudget(100_000, 1000);
    expect(decodeRecordSet(0, bomb, { budget })).toEqual([]);
    expect(budget.spent).toBe(true);
  });

  test("one byte budget is shared by every batch of a read: the second is not read once the first spends it", () => {
    const set = Buffer.concat([text("x".repeat(60)), text("y".repeat(60))]);
    const budget = new DecodeBudget(100, 1000);
    expect(decodeRecordSet(0, set, { budget })).toHaveLength(1);
    expect(budget.spent).toBe(true);
  });

  test("a record budget stops the decoding after that many records, keeping the prefix", () => {
    const set = Buffer.concat(Array.from({ length: 5 }, () => text("x")));
    const budget = new DecodeBudget(1_000_000, 3);
    expect(decodeRecordSet(0, set, { budget })).toHaveLength(3);
    expect(budget.spent).toBe(true);
  });

  test("zstd that declares, or produces, more than the budget is refused", () => {
    const zstdCompress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
    if (!zstdCompress) return;
    const big = recompress(encodeRecordBatch({ key: null, value: Buffer.alloc(200_000, 0x61), headers: [] }, 0), 4, (r) => zstdCompress(r));
    const budget = new DecodeBudget(100_000, 1000);
    expect(decodeRecordSet(0, big, { budget })).toEqual([]);
    expect(budget.spent).toBe(true);
  });

  test("snappy names its size before allocating, and LZ4 stops at its limit", () => {
    // A varint of 1 GiB, as the snappy preamble of a block that would expand to it.
    expect(() => snappyDecompress(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x04]), 1000)).toThrow(KafkaWireError);
    const block = Buffer.from([0x32, 0x61, 0x62, 0x63, 3, 0, 0x30, 0x78, 0x79, 0x7a]); // expands to twelve bytes
    const size = Buffer.alloc(4);
    size.writeUInt32LE(block.length);
    const frame = Buffer.concat([Buffer.from([0x04, 0x22, 0x4d, 0x18, 0x60, 0x40, 0x82]), size, block, Buffer.alloc(4)]);
    expect(lz4Decompress(frame, 12).toString()).toBe("abcabcabcxyz");
    expect(() => lz4Decompress(frame, 10)).toThrow(KafkaWireError);
  });

  test("the fetch asks a broker for no more than the frame ceiling, per partition and in all", () => {
    expect(FETCH_PARTITION_MAX_BYTES).toBeLessThanOrEqual(FETCH_MAX_BYTES);
    expect(FETCH_MAX_BYTES).toBeLessThan(MAX_FRAME_BYTES);
  });
});

describe("the latest N (review 2026-12-11 §W11)", () => {
  test("the answer is the count asked for, however many partitions answered", () => {
    expect(readCap(100, { kind: "latest", count: 1 })).toBe(1);
    expect(readCap(100, { kind: "earliest" })).toBe(100);
    // Three partitions, each with one record: latest 1 is the newest of the three, not all three.
    const each = [0, 1, 2].map((partition) => ({ partition, offset: 5, timestamp: 1000 + partition }));
    expect(windowRecords(each, readCap(100, { kind: "latest", count: 1 }), true)).toEqual([{ partition: 2, offset: 5, timestamp: 1002 }]);
  });
});
