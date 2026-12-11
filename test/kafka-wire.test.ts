import { describe, expect, test } from "bun:test";
import zlib from "node:zlib";
import {
  KafkaWireError,
  VALUE_PREVIEW_BYTES,
  classifySocketError,
  crc32c,
  decodeRecordSet,
  encodeRecordBatch,
  lz4Decompress,
  murmur2Partition,
  previewValue,
  snappyDecompress,
  startOffset,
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
