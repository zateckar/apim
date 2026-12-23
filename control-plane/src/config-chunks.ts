import { createHash } from "node:crypto";
import { writeCanonicalDocument } from "./config-text.ts";
import type { GatewayConfig } from "../../shared/config-doc.ts";

export const PART_BYTES = 4 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 512 * 1024 * 1024;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Keep one copy per immutable projection. The semantic digest deliberately excludes generatedAt.
// The transfer hash covers the exact encoding, including that timestamp and multibyte names.
function split(config: GatewayConfig) {
  const parts: Buffer[] = [];
  const generation = createHash("sha256");
  let bytes = 0;
  let buffered: Buffer[] = [];
  let size = 0;
  writeCanonicalDocument(config, (text) => {
    const batch = Buffer.from(text);
    generation.update(batch);
    bytes += batch.length;
    if (bytes > MAX_DOCUMENT_BYTES) {
      parts.length = buffered.length = size = 0;
      return;
    }
    for (let offset = 0; offset < batch.length;) {
      const length = Math.min(PART_BYTES - size, batch.length - offset);
      buffered.push(batch.subarray(offset, offset + length));
      size += length;
      offset += length;
      if (size === PART_BYTES) {
        parts.push(Buffer.concat(buffered, size));
        buffered = [];
        size = 0;
      }
    }
  });
  if (size) parts.push(Buffer.concat(buffered, size));
  return { parts, manifest: { generation: generation.digest("hex"), bytes, hashes: parts.map(hash) } };
}
const sizes = new WeakMap<GatewayConfig, number>();
export function documentBytes(config: GatewayConfig) {
  let size = sizes.get(config);
  if (size === undefined) {
    let count = 0;
    writeCanonicalDocument(config, (text) => {
      count += Buffer.byteLength(text);
    });
    sizes.set(config, count);
    size = count;
  }
  return size;
}

const documents = new WeakMap<GatewayConfig, ReturnType<typeof split>>();
export function chunks(config: GatewayConfig) {
  let result = documents.get(config);
  if (!result) {
    result = split(config);
    documents.set(config, result);
  }
  return result;
}

const allowed = new WeakMap<GatewayConfig, Set<string>>();
export function hasArtifact(config: GatewayConfig, digest: string) {
  let digests = allowed.get(config);
  if (!digests) {
    digests = new Set(config.routes.flatMap((route) => route.artifacts.map((a) => a.digest)));
    allowed.set(config, digests);
  }
  return digests.has(digest);
}
