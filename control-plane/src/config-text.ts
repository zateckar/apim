import { createHash } from "node:crypto";
import { canonicalJson, sha256Hex } from "../../shared/canonical.ts";

/**
 * The canonical text of a gateway document, made from its parts (incremental-config).
 *
 * A document is a few small members and two long arrays. Since the route cache hands consecutive
 * documents the *same* route objects for every route nothing touched, the text of each element is
 * worth keeping on the object: the digest, the poll body and the delta are all made of it, and a
 * thousand-route document then costs the routes that changed rather than 3.7 MB of serialisation
 * three times over.
 *
 * Exact, not approximate: `canonicalDocumentText(doc) === canonicalJson(doc)` for every document,
 * because it is the same `canonicalJson` applied to the same values, joined the way
 * `JSON.stringify` joins them. `test/incremental-config.test.ts` holds that, and the cache's
 * verification compares digests made both ways.
 *
 * The memo is keyed on the object, so it is only sound for objects nobody mutates after their text
 * is taken. Every document member is built fresh and never edited; under test the route cache
 * freezes what it hands out, so a mutation fails loudly instead of serving a stale text.
 */
const texts = new WeakMap<object, string>();
const hashes = new WeakMap<object, string>();

export function textOf(value: unknown): string {
  if (value === null || typeof value !== "object") return canonicalJson(value);
  let text = texts.get(value);
  if (text === undefined) {
    text = canonicalJson(value);
    texts.set(value, text);
  }
  return text;
}

/** sha256 of `textOf(value)`, kept beside it. What a delta compares two documents' parts by. */
export function hashOf(value: unknown): string {
  if (value === null || typeof value !== "object") return sha256Hex(canonicalJson(value));
  let hash = hashes.get(value);
  if (hash === undefined) {
    hash = sha256Hex(textOf(value));
    hashes.set(value, hash);
  }
  return hash;
}

/** The members whose elements are memoised one by one; every other member is one text. */
export const KEYED_MEMBERS = new Set(["routes", "subscriptions"]);

/**
 * `canonicalJson(doc)` for a document-shaped object, byte for byte. Keys are sorted the way
 * `canonicalize` sorts them (UTF-16 code units, `Array.prototype.sort`'s default) and `undefined`
 * members are dropped as it drops them.
 */
export function canonicalDocumentText(doc: object): string {
  const parts: string[] = [];
  writeCanonicalDocument(doc, part => parts.push(part));
  return parts.join("");
}

// A digest and a segmented transfer consume the same canonical stream. Flush
// between complete JSON values so UTF-16 surrogate pairs are never split.
export function writeCanonicalDocument(doc: object, write: (part: string) => void, memoize = true): void {
  const members = doc as Record<string, unknown>;
  const encode = memoize ? textOf : canonicalJson;
  let batch = "{";
  let separator = "";
  for (const key of Object.keys(members).sort()) {
    const value = members[key];
    if (value === undefined) continue;
    batch += separator + JSON.stringify(key) + ":";
    separator = ",";
    if (KEYED_MEMBERS.has(key) && Array.isArray(value)) {
      batch += "[";
      for (let i = 0; i < value.length; i++) {
        if (i) batch += ",";
        batch += value[i] === undefined ? "null" : encode(value[i]);
        if (batch.length >= 128 * 1024) {
          write(batch);
          batch = "";
        }
      }
      batch += "]";
    } else {
      batch += encode(value);
    }
  }
  write(batch + "}");
}

/** `canonicalJson` of an object whose members are each memoised — a delta's `set`, for one. */
function memberwiseText(value: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${textOf(value[key])}`);
  }
  return `{${parts.join(",")}}`;
}

/**
 * `canonicalJson(delta)` for a `ConfigDelta`, byte for byte, with every carried route's text the one
 * the document's digest was made of — which is also what lets an instance rebuild the document's
 * canonical text from the delta's raw bytes without re-serialising anything.
 */
export function canonicalDeltaText(delta: object): string {
  const members = delta as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(members).sort()) {
    const value = members[key];
    if (value === undefined) continue;
    let text: string;
    if (KEYED_MEMBERS.has(key) && value !== null && typeof value === "object") {
      const { order, upsert, reuseOrder } = value as { order: unknown; reuseOrder?: boolean; upsert: unknown[] };
      text = `{"order":${canonicalJson(order)},${reuseOrder===undefined?'':'"reuseOrder":'+reuseOrder+','}"upsert":[${upsert.map((element) => textOf(element)).join(",")}]}`;
    } else if (key === "set" && value !== null && typeof value === "object") {
      text = memberwiseText(value as Record<string, unknown>);
    } else {
      text = textOf(value);
    }
    parts.push(`${JSON.stringify(key)}:${text}`);
  }
  return `{${parts.join(",")}}`;
}

/** `digestOf(doc)`, from the parts. */
export function documentDigest(doc: object, memoize = true): string {
  const hash = createHash("sha256");
  writeCanonicalDocument(doc, part => hash.update(part), memoize);
  return "sha256:" + hash.digest("hex");
}
