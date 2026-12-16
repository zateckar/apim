/**
 * A gateway document as the difference from one the instance already holds (incremental-config).
 *
 * A thousand-route document is 3.7 MB, and every write used to send all of it to every replica.
 * A delta names the document it applies to (`base`, a digest the instance has activated), carries
 * the routes and subscriptions that are new or changed in full, and lists the order of every one
 * so the instance can rebuild the array exactly — removal is absence from the order.
 *
 * It is a transport encoding and nothing more. The instance rebuilds the whole document, takes
 * its digest, and activates it only if that is `digest`; anything else — a base it does not hold,
 * an id it cannot place, a digest that does not reproduce — is thrown away and the next poll asks
 * for the whole document. So a delta can make an instance *late*, never wrong: what activates is
 * byte-for-byte the document the control plane built, or nothing.
 *
 * Opt-in on both sides, so it needs no wire-version step: an instance asks with
 * `instance.acceptsDelta`, and a control plane that does not know the field answers in full.
 */
import { canonicalJson, digestOf } from "./canonical.ts";
import type { GatewayConfig } from "./config-doc.ts";

/** The array members that travel element by element, and the field that names an element. */
export const DELTA_KEYS = { routes: "resourceId", subscriptions: "id" } as const;
export type DeltaMember = keyof typeof DELTA_KEYS;

/** The members a digest does not cover: the digest itself, and the instant it was built. */
export const UNDIGESTED_MEMBERS = new Set(["digest", "generatedAt"]);

export interface KeyedDelta {
  /** Every element's key, in the order the document carries them. */
  order: string[];
  /** With an empty order only, replay the base keys in their original order. */
  reuseOrder?: boolean;
  /** The elements that are new, or whose canonical text changed. */
  upsert: unknown[];
}

export interface ConfigDelta {
  /** The digest of the document this applies to. */
  base: string;
  digest: string;
  generatedAt: string;
  /** Top-level members other than the keyed arrays, `digest` and `generatedAt`, that changed. */
  set: Record<string, unknown>;
  /** Top-level members the new document no longer has. */
  unset: string[];
  routes: KeyedDelta;
  subscriptions: KeyedDelta;
}

/**
 * The document `delta` turns `base` into, or `null` when it does not reproduce `delta.digest`
 * exactly. The reason is returned rather than thrown: a refusal here is an ordinary outcome that
 * the next poll repairs, and the caller reports it.
 */
export function applyConfigDelta(
  base: GatewayConfig,
  delta: ConfigDelta,
): { config: GatewayConfig } | { refused: string } {
  // The delta came off the wire: a missing or mistyped member is a refusal like any other, not an
  // exception that would escape the poll as something other than "ask for the whole document".
  const malformed = shapeProblem(delta);
  if (malformed) return { refused: `malformed delta: ${malformed}` };
  if (base.digest !== delta.base) return { refused: `delta is against ${delta.base}, not the active ${base.digest}` };
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    if (UNDIGESTED_MEMBERS.has(key) || key in DELTA_KEYS) continue;
    next[key] = value;
  }
  for (const key of delta.unset) delete next[key];
  for (const [key, value] of Object.entries(delta.set)) {
    if (UNDIGESTED_MEMBERS.has(key) || key in DELTA_KEYS) return { refused: `delta sets the reserved member ${key}` };
    next[key] = value;
  }
  for (const member of Object.keys(DELTA_KEYS) as DeltaMember[]) {
    const field = DELTA_KEYS[member];
    const known = new Map<string, unknown>();
    for (const element of (base as unknown as Record<string, unknown[]>)[member] ?? []) {
      known.set(String((element as Record<string, unknown>)[field]), element);
    }
    const order = delta[member].reuseOrder ? [...known.keys()] : delta[member].order;
    for (const element of delta[member].upsert) {
      if (!isRecord(element) || typeof element[field] !== "string") {
        return { refused: `delta carries a ${member} element without a string ${field}` };
      }
      known.set(element[field], element);
    }
    const seen = new Set<string>();
    const rebuilt: unknown[] = [];
    for (const key of order) {
      if (seen.has(key)) return { refused: `delta lists ${member} ${key} twice` };
      seen.add(key);
      if (!known.has(key)) return { refused: `delta names ${member} ${key}, which neither document holds` };
      rebuilt.push(known.get(key));
    }
    next[member] = rebuilt;
  }
  const digest = digestOf(next);
  if (digest !== delta.digest) {
    return { refused: `delta reproduced ${digest}, not ${delta.digest}` };
  }
  // Built through JSON so the activated document shares nothing with the cached base it came from.
  const config = JSON.parse(canonicalJson({ ...next, digest, generatedAt: delta.generatedAt })) as GatewayConfig;
  return { config };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** What is wrong with the delta's shape, or `null` when every member is where and what it should be. */
function shapeProblem(delta: unknown): string | null {
  if (!isRecord(delta)) return "not an object";
  for (const member of ["base", "digest", "generatedAt"]) {
    if (typeof delta[member] !== "string") return `${member} is not a string`;
  }
  if (!isRecord(delta.set)) return "set is not an object";
  if (!isStringArray(delta.unset)) return "unset is not a list of names";
  for (const member of Object.keys(DELTA_KEYS)) {
    const keyed = delta[member];
    if (!isRecord(keyed)) return `${member} is missing`;
    if (!isStringArray(keyed.order)) return `${member}.order is not a list of keys`;
    if (keyed.reuseOrder !== undefined && (typeof keyed.reuseOrder !== "boolean" || (keyed.reuseOrder && keyed.order.length)))
      return "invalid order reuse";
    if (!Array.isArray(keyed.upsert)) return `${member}.upsert is not a list`;
  }
  return null;
}
