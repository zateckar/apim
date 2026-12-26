/**
 * Policy units that a REST caller can observe, the pairs that cannot be attached together, and the smallest sets
 * found that hold every other pair. realworld/combos.ts checks each set once and exactly; the soak's `combo` APIs
 * (edge-profiles.ts) carry them under traffic, and the churn exchanges them.
 */
import { ORIGIN_HEADER, PUBLISHER_APP } from "./profiles.ts";

/** The value each combination API carries. */
export const UNITS: Record<string, unknown> = {
  "auth.basic": { credentialRef: `app:${PUBLISHER_APP}:rw-basic`, realm: "rw" },
  // On its own header, so it composes with auth.basic; named x-rw-set-* so the origin would echo it
  // back if the gateway forwarded it.
  "auth.jwt": { issuerRef: "rw", headerName: "x-rw-set-jwt", scheme: "Bearer", requiredScopes: ["rw.read"] },
  "auth.introspection": { issuerRef: "rw", cacheTtlSec: 30 },
  // IPv4 only: ipAllow takes no IPv6 rule (data-plane-gateway, "A dual-stack listener…").
  ipAllow: ["127.0.0.0/8"],
  cors: { origins: [ORIGIN_HEADER], methods: ["GET", "POST"], maxAgeSec: 60 },
  preconditions: [{ requireHeader: { name: "x-rw-tenant", present: true }, deny: { status: 403, reason: "tenant required" } }],
  validate: { request: "blocking", response: "blocking" },
  "headers.request": { set: { "x-rw-set-combo": "yes" } },
  "headers.response": { set: { "x-rw-combo": "yes" } },
  cache: { ttlSec: 30, varyBySubscription: true, downstream: "private" },
  rateLimit: { calls: 100_000, periodSec: 60, per: "instance", by: "subscription", scope: "route", emitHeaders: true },
  quota: { calls: 10_000_000, periodSec: 86_400, per: "fleet", by: "subscription", scope: "product", emitHeaders: true },
  timeoutMs: 1500,
  retries: { attempts: 1, on: ["503"], idempotentOnly: true },
  circuitBreaker: { failures: 50, windowSec: 30, openSec: 5, halfOpenProbes: 1 },
  concurrency: { maxInFlight: 16, per: "instance", retryAfterSec: 1 },
  backendAuth: { type: "api-key", credentialRef: `app:${PUBLISHER_APP}:rw-backend`, in: "header", name: "x-rw-backend-key" },
  passthrough: { sse: true, streamIdleTimeoutSec: 30, maxConnectionSec: 120 },
  errorFormat: { shape: "problem+json" },
};
export const NAMES = Object.keys(UNITS);

/**
 * Pairs no request can satisfy or no gateway can serve: the control plane must refuse the second
 * unit of each. `why` is what the refusal is about, matched loosely against its text.
 */
export const FORBIDDEN: Array<{ pair: [string, string]; values?: Record<string, unknown>; why: RegExp; spec: string }> = [
  { pair: ["passthrough", "cache"], why: /cache/i, spec: "api-policy-controls: a stream beside a cache" },
  { pair: ["passthrough", "validate"], why: /validat/i, spec: "sse with response validation" },
  { pair: ["auth.basic", "auth.introspection"], why: /authorization/i, spec: "both read the one Authorization header" },
  {
    pair: ["auth.basic", "auth.jwt"],
    values: { "auth.jwt": { issuerRef: "rw", requiredScopes: ["rw.read"] } },
    why: /authorization/i,
    spec: "auth.jwt on its default header beside auth.basic",
  },
];
export const forbidden = (a: string, b: string) =>
  FORBIDDEN.some(({ pair: [x, y], values }) => !values && ((x === a && y === b) || (x === b && y === a)));

/** Greedy pairwise cover: each set adds the unit that covers the most uncovered pairs. */
export function cover(names: string[], maxPerSet = 12): string[][] {
  const key = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const uncovered = new Set<string>();
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) if (!forbidden(names[i]!, names[j]!)) uncovered.add(key(names[i]!, names[j]!));
  const sets: string[][] = [];
  while (uncovered.size) {
    const [first] = [...uncovered][0]!.split("|") as [string];
    const set = [first, [...uncovered][0]!.split("|")[1]!];
    while (set.length < maxPerSet) {
      let best: string | undefined;
      let gain = 0;
      for (const n of names) {
        if (set.includes(n) || set.some((m) => forbidden(m, n))) continue;
        const g = set.filter((m) => uncovered.has(key(m, n))).length;
        if (g > gain) [best, gain] = [n, g];
      }
      if (!best) break;
      set.push(best);
    }
    for (let i = 0; i < set.length; i++) for (let j = i + 1; j < set.length; j++) uncovered.delete(key(set[i]!, set[j]!));
    sets.push(set);
  }
  return sets;
}

/** A random set of units that can stand together, for the churn to exchange a live API's units with. */
export function anyUnits(size: number): string[] {
  const set: string[] = [];
  for (const name of [...NAMES].sort(() => Math.random() - 0.5)) {
    if (set.length < size && !set.some((m) => forbidden(m, name))) set.push(name);
  }
  return set;
}
