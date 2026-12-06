import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { gzipSync } from "node:zlib";

export const soapAction = '"urn:lab:enterprise:Read"';
const mib = 1024 * 1024;
export const soapFixtures = {
  "soap-500k": { request: 508875, response: 508875, gzip: false },
  "soap-upload-40": { request: 40 * mib, response: 508875, gzip: false },
  "soap-gzip-20": { request: 508875, response: 20 * mib, gzip: true },
  "soap-structured-500k": { request: 508875, response: 508875, gzip: false },
} as const;
export type SoapFixture = keyof typeof soapFixtures;
export const structuredFields = Array.from({ length: 1_024 }, (_, index) => `field${index + 1}`);

/** Use deterministic mixed-entropy text. It is valid XML, with a reproducible compression ratio. */
function value(bytes: number, mixed: boolean): Buffer {
  if (!mixed) return Buffer.alloc(bytes, "x");
  const data = Buffer.allocUnsafe(Math.ceil(bytes * 0.75));
  let state = 0x9e3779b9;
  for (let offset = 0; offset < data.length; offset++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    data[offset] = offset % 4096 < 1024 ? 65 : state & 255;
  }
  return Buffer.from(data.toString("base64").slice(0, bytes));
}

export function envelope(direction: "Request" | "Response", bytes: number, mixed = false, fields: readonly string[] = ["value"]): Buffer {
  const head = Buffer.from(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="urn:lab:enterprise"><s:Body><m:Read${direction}>`);
  const tail = Buffer.from(`</m:Read${direction}></s:Body></s:Envelope>`);
  const tags = fields.map(name => ({ start: Buffer.from(`<m:${name}>`), end: Buffer.from(`</m:${name}>`) }));
  const overhead = tags.reduce((total, tag) => total + tag.start.length + tag.end.length, head.length + tail.length);
  assert(bytes >= overhead);
  const text = value(bytes - overhead, mixed);
  const contents = tags.flatMap((tag, index) => [
    tag.start, text.subarray(Math.floor(index * text.length / tags.length), Math.floor((index + 1) * text.length / tags.length)), tag.end,
  ]);
  return Buffer.concat([head, ...contents, tail], bytes);
}

if (import.meta.main) {
  const directory = process.argv[2];
  assert(directory, "usage: estate-soap-fixtures.ts OUTPUT_DIRECTORY");
  mkdirSync(directory, { recursive: true });
  const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const index = {} as Record<SoapFixture, { requestBytes: number; responseBytes: number; wireBytes: number; requestSha256: string; responseSha256: string }>;
  for (const [id, fixture] of Object.entries(soapFixtures) as [SoapFixture, typeof soapFixtures[SoapFixture]][]) {
    const fields = id === "soap-structured-500k" ? structuredFields : undefined;
    const request = envelope("Request", fixture.request, false, fields);
    const response = envelope("Response", fixture.response, fixture.gzip, fields);
    const wire = fixture.gzip ? gzipSync(response, { level: 1 }) : response;
    await Bun.write(`${directory}/${id}.request.xml`, request);
    await Bun.write(`${directory}/${id}.response${fixture.gzip ? ".gz" : ".xml"}`, wire);
    index[id] = { requestBytes: request.length, responseBytes: response.length, wireBytes: wire.length,
      requestSha256: sha256(request), responseSha256: sha256(response) };
  }
  await Bun.write(`${directory}/index.json`, JSON.stringify(index, null, 2));
  console.log(JSON.stringify(index));
}
