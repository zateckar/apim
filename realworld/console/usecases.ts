/**
 * What the soak tests, in words: every use case, in groups, and the names of what tests it.
 *
 *   "rest-jwt"        the calls of that profile (profiles.ts, edge-profiles.ts) that are owed an answer nobody else names
 *   "rest-jwt:401"    those of its calls that are owed exactly this answer
 *   "edge/tls/1.0"    an edge case (edge.ts)
 *   "churn/rotate"    a change to the estate (churn.ts, manage.ts) through the management API
 *   "churn/screen:rotate" the same change made by a browser at the portal's screens
 *
 *   "policy/cors:any" the calls to the API that has this one policy option (options.ts)
 *
 *   "server/tls13-aes128" the calls to the API in front of that server (servers.ts), whatever answer they are owed
 *
 * test/soak-usecases.test.ts holds it against the three: whatever runs is in one use case, once.
 */
import { UNIT_CATALOGUE } from "../../shared/policy.ts";
import { ORDER } from "../features.ts";
import { FAMILIES, optionOf, OPTIONS, pairOf, placeIn, POSSIBLE } from "../options.ts";
import { SERVERS } from "../servers.ts";

export interface UseCase { title: string; how: string; of: string[] }
/** `policy`: one policy with its options, listed apart from the use cases. */
export interface UseCaseGroup { title: string; policy?: boolean; cases: UseCase[] }

const edge = (area: string, ...names: string[]) => names.map((name) => `edge/${area}/${name}`);
const use = (title: string, how: string, ...of: string[]): UseCase => ({ title, how, of });

const refusals = (profile: string, ...of: number[]) => (of.length ? of : [400, 401, 403, 504]).map((status) => `${profile}:${status}`);
/** A policy by the name the portal gives it. */
const nameOf = (family: string) => UNIT_CATALOGUE.find(({ key }) => key === family)?.title ?? "Switched off";

const MANAGED = "Everything else people manage";
const ALL: UseCaseGroup[] = [
  {
    title: "Who may call",
    cases: [
      use("Subscription key", "None, a wrong one, another product's or one in the address: all refused", "edge/key/none-wrong-other"),
      use("User name and password", "The right password passes", "rest-basic"),
      use("Wrong password", "Refused with 401", "rest-basic:401"),
      use("Access token (JWT)", "A valid token passes", "rest-jwt", "edge/token/valid"),
      use("Expired token, or not valid yet", "Refused with 401", "rest-jwt:401", "edge/token/not-yet"),
      use("Forged token", "Altered, unsigned, signed with the public key, or no token at all", ...edge("token", "altered", "unsigned", "public-key-as-secret", "garbage")),
      use("Token meant for somebody else", "Another audience or another issuer", ...edge("token", "other-audience", "other-issuer")),
      use("Token without the needed right", "Refused with 403", "edge/token/no-scope"),
      use("Token its issuer is asked about", "Introspection: an active token passes", "rest-introspection"),
      use("Withdrawn token", "Introspection says it is inactive: refused with 401", "rest-introspection:401"),
      use("Client certificate (mTLS)", "The right one, a stranger's, an expired, a revoked, a foreign one and none", "edge/tls/certificates"),
      use("Certificate by its other names", "Let in by one of them, where the gateway itself reads the certificate", "edge/policy/alternative-name"),
      use("Token that ended a moment ago", "Passes only where clocks may differ that much", "edge/policy/clock-skew"),
      use("Certificate claimed in a header", "Headers cannot stand in for a certificate", "edge/forged/certificate"),
      use("Allowed addresses only", "A caller cannot invent the address it comes from", "edge/forged/address"),
      use("Required header", "With it the call passes; without it, 403", "rest-guards", "rest-guards:403"),
    ],
  },
  {
    title: "Invalid content",
    cases: [
      use("Valid body and answer", "Both are held against the API's schema", "rest-validate"),
      use("Invalid body", "Outside the schema: refused with 400, never seen by the backend", "rest-validate:400"),
      use("Broken JSON", "Malformed, cut short, empty, or not text", ...edge("body", "malformed", "cut-short", "empty", "not-utf8")),
      use("JSON made to exhaust or confuse", "5,000 levels deep, the same key twice, an endless number", ...edge("body", "deep", "duplicate-keys", "huge-number")),
      use("Wrong type of content", "Text where JSON is due, compressed SOAP", ...edge("body", "wrong-type", "compressed-soap")),
      use("Body over the limit", "Refused with 413, also where its length is not announced", ...edge("body", "too-large", "chunked-too-large")),
      use("Wrong path or query value", "Not a number, out of range, not in the list: 400", "typed:400"),
      use("Right path and query values", "With every method", "typed"),
      use("Files, forms and text", "Pass unchanged, byte for byte", "edge/body/other-types"),
      use("Validation that only warns", "An invalid body is let through and recorded", "warn"),
    ],
  },
  {
    title: "SOAP and XML",
    cases: [
      use("SOAP call", "Request and answer held against the WSDL", "soap-plain", "soap-validate"),
      use("SOAP 1.2", "", "soap12"),
      use("Invalid SOAP body", "Refused with 400", "soap-validate:400", "soap12:400"),
      use("SOAP answered as JSON", "The gateway translates the answer", "soap-transform"),
      use("XML attacks", "Entity bomb, a file read through an entity, 3,000 levels deep", ...edge("xml", "entity-bomb", "external-entity", "deep")),
      use("Broken XML", "Refused with a SOAP fault", ...edge("xml", "unclosed", "not-xml")),
    ],
  },
  {
    title: "Large bodies",
    cases: [
      use("170 KB each way", "All of it validated, as is everything below", "rest-bulk"),
      use("500 KB each way", "JSON and SOAP", "json-500k", "soap-500k"),
      use("5 MB", "JSON and SOAP", "json-5m", "soap-5m"),
      use("20 MB", "JSON and SOAP", "json-20m", "soap-20m"),
      use("Small question, 5 MB answer", "", "json-2k"),
      use("Mistake in the last line of a body", "Found and refused with 400", "json-500k:400", "soap-500k:400", "json-5m:400", "soap-5m:400", "json-20m:400", "soap-20m:400", "json-2k:400"),
      use("Mistake in the last line of an answer", "Found and kept from the caller, with 502", "json-500k:502", "soap-500k:502", "json-5m:502", "soap-5m:502", "json-20m:502", "soap-20m:502", "json-2k:502"),
      use("Six uploads of 5 MB at once", "Each is served or asked to come back", "edge/burst/large-bodies"),
    ],
  },
  {
    title: "Limits",
    cases: [
      use("Rate limit per subscription", "600 calls a minute, counted under the steady load", "rest-ratelimit"),
      use("Rate limit reached", "20 of 30 pass; ten get 429 and when to come back", "edge/burst/rate-limit"),
      use("Quota per subscription", "Counted across all gateways together", "rest-quota"),
      use("Quota used up", "Refused with 403 until the next period begins", "edge/burst/quota"),
      use("Calls at the same time", "Two at once; one more is asked to come back", "rest-concurrency", "rest-concurrency:503"),
      use("Too many at the same time", "3 of 12 pass, nine are asked to come back", "edge/burst/bulkhead"),
      use("200 calls at one moment", "None is lost", "edge/burst/spike"),
    ],
  },
  {
    title: "When a backend fails",
    cases: [
      use("Slow backend", "Waited for while there is time", "rest-latency", "rest-timeout"),
      use("Backend that takes too long", "Cut off at the timeout with 504", "rest-timeout:504", "rest-latency:504"),
      use("One failure, then a good answer", "Tried again; the caller sees nothing", "rest-transient-retry"),
      use("Backend's own error", "Passed on as it came", "rest-flaky", "rest-bad", "rest-denied", "statuses"),
      use("Backend hangs up", "Answered with 502", "rest-reset"),
      use("Nothing runs at the backend", "Answered with 502 or 503", "rest-dead"),
      use("Second backend after an error", "The call moves to the other one", "rest-failover-503"),
      use("Second backend when the first is gone", "The call moves to the other one", "rest-failover-dead"),
      use("Circuit breaker", "Opens after failures, tries again later, closes", "rest-circuit", "edge/burst/breaker"),
      use("One of two backends goes down", "The breaker keeps it out; no caller notices", "rest-breaker-pool"),
      use("Backend that does not speak HTTP", "Garbage, half an answer, silence: 502 or 504", "raw"),
      use("Answer that is a zip bomb", "64 KB that would become 64 MB, or ends early", "coded:502"),
    ],
  },
  {
    title: "Signing in to backends",
    cases: [
      use("Backend's key", "The caller never sees it", "rest-backend-key"),
      use("Backend's password", "", "backend-basic"),
      use("Token fetched by the gateway", "OAuth 2.0 client credentials", "oauth"),
      use("Signed requests", "HMAC", "hmac"),
      use("Gateway's client certificate (mTLS)", "Shown to the backend, which asks for it", "rest-backend-mtls", "rest-remote-mtls"),
      use("Backend over TLS", "TLS 1.2 and 1.3; every backend on another machine is reached this way too", "rest-backend-tls", "rest-remote-tls", "tls12"),
      use("Backend with a bad certificate", "Expired, or for another name: not called", "tls-expired", "tls-name"),
      use("Backend with TLS 1.1 only", "Not called", "tls11"),
    ],
  },
  {
    title: "Encryption towards callers",
    cases: [
      use("TLS 1.3", "", "edge/tls/1.3"),
      use("TLS 1.2", "Taken by NGINX, refused by a gateway's own port", "edge/tls/1.2"),
      use("TLS 1.0 and 1.1", "Refused", ...edge("tls", "1.0", "1.1")),
      use("Weak ciphers", "CBC and static RSA: refused", ...edge("tls", "cbc", "static-rsa")),
      use("Post-quantum key exchange", "", "edge/tls/post-quantum"),
      use("Caller without post-quantum", "Key exchange P-384", "edge/tls/p384"),
      use("What NIST does not accept in 2028", "ChaCha20, X25519 and P-256: refused", ...edge("tls", "chacha", "x25519", "p256")),
      use("Name nobody configured", "Not served", "edge/tls/unknown-name"),
      use("No encryption, or half a handshake", "Turned away; others are not held up", "edge/http/plain-text-to-tls", "edge/leave/half-a-handshake"),
    ],
  },
  {
    title: "HTTP as it should be",
    cases: [
      use("Plain call", "The measure of speed for all the others", "rest-plain"),
      use("Every method", "Each to its own operation; an undeclared one is refused", "edge/http/methods"),
      use("HTTP/2", "60 calls at once on one connection, uploads, 40 cancelled calls", ...edge("h2", "parallel", "upload-and-headers", "cancelled")),
      use("HTTP/1.0", "", "edge/http/version-1.0"),
      use("Connection used again", "Thirty calls, a pause, one more; four sent without waiting", ...edge("http", "reused-and-idle", "pipeline")),
      use("Upload in pieces", "One byte at a time, or asking first whether it may", ...edge("http", "chunks-and-trailers", "expect-continue")),
      use("Large headers", "Both ways; beyond the limit a proper refusal", "edge/http/large-headers", "bighead"),
      use("Address left as it was", "Emoji, spaces, the same name twice", "edge/http/query-untouched"),
    ],
  },
  {
    title: "Broken and hostile requests",
    cases: [
      use("Request hidden inside another", "Request smuggling in eight forms: the hidden one goes nowhere", ...edge("http", "two-lengths", "length-list", "length-and-chunks", "te-unknown", "te-twice", "space-before-colon", "folded-header", "bad-chunk-size")),
      use("Not quite HTTP", "Impossible lengths, methods and targets; plain noise", ...edge("http", "length-sign", "huge-chunk-size", "nul-in-header", "no-version", "bad-method", "space-in-target", "random-bytes")),
      use("No host, or two", "", ...edge("http", "no-host", "two-hosts")),
      use("Addresses attackers try", "/.env, ../../etc/passwd and the like: 404, in JSON", "edge/http/unknown-paths"),
      use("Addresses outside the domains", "NGINX answers 404 itself; the gateway never sees them", "edge/http/outside-the-domains"),
      use("Private addresses", "Health and metrics are closed to the world", "edge/http/private-endpoints"),
      use("Claims about itself", "A made-up address or name never reaches the backend, nor does the key", "edge/forged/seen-by-backend"),
      use("Portal from outside", "Nothing without signing in", "edge/portal/from-outside"),
    ],
  },
  {
    title: "Slow callers, and those who leave",
    cases: [
      use("Slow upload", "One letter every quarter of a second", "edge/slow/upload"),
      use("Headers that never end", "The connection is closed", "edge/slow/headers"),
      use("Slow reader of 5 MB", "Gets all of it", "edge/slow/reader"),
      use("Caller that never reads", "The others are served meanwhile", "edge/slow/never-reads"),
      use("Leaves during its upload", "Half a request never reaches the backend", "edge/leave/mid-upload"),
      use("Leaves during the answer", "Or in the middle of a stream", ...edge("leave", "mid-answer", "mid-stream")),
    ],
  },
  {
    title: "Streams and WebSocket",
    cases: [
      use("Event stream", "Every event arrives", "sse"),
      use("Answer of a language model", "Token by token, longer than the timeout", "sse-llm", "rest-ndjson"),
      use("Five-minute stream", "", "edge/sse/long"),
      use("WebSocket", "Text, 1 MB, 500 messages in a row, in order", "edge/ws/echo"),
      use("Five-minute WebSocket", "", "edge/ws/long"),
      use("Stream cut off at its limit", "By number, time, silence and size, each with its reason", ...edge("policy", "stream-count", "stream-lifetime", "stream-idle", "stream-bytes", "websocket-limits")),
      use("WebSocket without a key", "Refused with 401", "edge/ws/refused"),
    ],
  },
  {
    title: "AI tools, agents and Kafka",
    cases: [
      use("MCP server", "Tools listed and called, wrong arguments refused", "mcp-passthrough"),
      use("REST API as an MCP server", "A tool call becomes a REST call", "mcp-from-rest"),
      use("Agent (A2A)", "A message and its answer, whole or as a stream", "a2a"),
      use("Agent's card", "", "edge/a2a/card"),
      use("Kafka through HTTP", "One call is one record in the topic", "kafka"),
    ],
  },
  {
    title: "Between caller and backend",
    cases: [
      use("Headers added and removed", "Both ways, and the browser's permission (CORS)", "rest-headers-cors"),
      use("Browser asks first", "CORS preflight; a foreign site is not allowed", "edge/cors/preflight"),
      use("Answer reshaped", "Fields picked, renamed, removed and shortened", "reshape"),
      use("Compressed answers", "gzip, deflate, Brotli and zstd, still validated", "coded"),
      use("Path passed on as it is", "", "rest-nostrip"),
      use("Cached answers", "30 seconds, for each subscription", "rest-cache"),
      use("Cache of another subscriber", "Never answered from", "edge/cache/apart"),
      use("Shares of two backends", "One to three, counted", "rest-roundrobin", "edge/burst/split"),
    ],
  },
  {
    title: "Policies together",
    cases: [
      use("Every pair of policy options", "All that can stand together, up to eighteen at once", "together"),
      use("One of many policies refuses", "The right one, with its own answer", ...refusals("together")),
      use("Policies drawn at random", "Another set every few minutes, up to fifteen at once", "combo"),
      use("One of a random set refuses", "", ...refusals("combo")),
      use("Policies beside Kafka", "Whatever can stand beside it", "together-kafka", ...refusals("together-kafka", 401, 403)),
      use("Counts that are shared", "A rate limit over two APIs of a product, and one for a single operation", ...edge("burst", "product-rate-limit", "operation-rate-limit")),
    ],
  },
  {
    title: "Changes while calls go on",
    cases: [
      use("New API", "Published and called", "churn/publish"),
      use("New revision", "Not served before its release", "churn/revision"),
      use("Back to the previous revision", "", "churn/rollback"),
      use("Second version beside the first", "The first is marked as ending", "churn/version"),
      use("Promotion to test and production", "", "churn/promote"),
      use("API withdrawn", "Answers 404 everywhere, then is deleted", "churn/retire"),
      use("Policy added and removed", "", "churn/policy"),
      use("Whole set of policies swapped", "", "churn/mix"),
      use("Rule for every API", "On, off, on, with one API excepted, and removed", "churn/globalrule"),
      use("Gateway setting changed", "", "churn/settings"),
      use("Backends exchanged", "Moved to the other one and back", "churn/backend"),
      use("Backend down for 20 seconds", "Left out, then used again", "churn/outage"),
      use("Subscription key replaced", "The old one stops, the new one works", "churn/rotate"),
      use("Access withdrawn", "Open streams and WebSockets end too", "churn/revoke"),
      use("Backend's key replaced", "", "churn/credential"),
      use("Gateway's certificate renewed", "", "churn/renewcert"),
      use("New SOAP operation", "", "churn/soap"),
      use("MCP server generated from a REST API", "Made and called; a new parameter is offered once released", "churn/mcp"),
      use("Exception from checking a backend", "Withdrawn: 502 at once; given again: served", "churn/exception"),
      use("Forbidden changes", "Sixteen mistakes and trespasses, all refused", "churn/refused"),
      use("Every screen of the portal", "Read, and its count of calls held against the driver's", "churn/reads"),
    ],
  },
  {
    title: MANAGED,
    cases: [
      use("Product", "Made, changed, asked for, refused, allowed, used, given back, deleted", "churn/product"),
      use("Secret and certificate", "Added, replaced, deleted", "churn/secret"),
      use("Account and application", "Made, given and refused rights, signed out, shut out, let in again", "churn/people"),
      use("Trusted authority and blocked host", "Previewed, added, copied, in force, deleted", "churn/trust"),
      use("Gateway beside the others", "Added, paused, resumed, given a token, removed", "churn/fleet"),
      use("Whole life of an API", "Published, corrected, a second version, promotion planned and called off, given away, deleted", "churn/life"),
      use("Change called off, and limits put back", "", "churn/undo"),
      use("Playground", "A call, its history and a saved check", "churn/tryout"),
      use("Bodies recorded for an hour", "Begun and ended", "churn/capture"),
      use("Order of the rules for every API", "Changed, and copied to the next environment", "churn/rules"),
      use("Kafka topic", "Made, staged, access given and taken, a message sent, its HTTP proxy, deleted", "churn/topic"),
      use("Messages", "One read, then all of them", "churn/messages"),
      use("Estate as a whole", "Quality checks, a migration announced, a call explained, the roll-out paused", "churn/estate"),
    ],
  },
  ...[...new Set(SERVERS.map((server) => server.group))].map((group): UseCaseGroup => ({
    title: group,
    cases: [
      ...SERVERS.filter((server) => server.group === group).map((server) => use(server.title, server.how, `server/${server.id}`)),
      ...(group === "How backends speak HTTP" ? [use("Connections the backend has just closed", "Used again without losing a call", "edge/backend/kept-connections")] : []),
    ],
  })),
  ...FAMILIES.map((family): UseCaseGroup => ({
    title: nameOf(family), policy: true,
    cases: OPTIONS.filter((option) => placeIn(option) === family).map((option) => use(option.title, option.how, `policy/${option.id}`)),
  })),
];

/** The changes that are also made by hand, in a real browser at the portal's screens (../features.ts, `screen:`), each under the words it has above. */
const byHand = ALL.flatMap((group) => group.cases).flatMap(({ title, how, of }) => of.filter((name) => ORDER.split(",").includes(name.replace("churn/", "screen:"))).map((name) => use(`${title}, by hand`, how, name.replace("churn/", "churn/screen:"))));
export const GROUPS: UseCaseGroup[] = ALL.flatMap((group) => (group.title === MANAGED ? [group, { title: "The same by hand, at the portal's screens", cases: byHand }] : [group]));

/** The use case of each name in it, as "group/case". */
const PLACES = new Map(GROUPS.flatMap((group, g) => group.cases.flatMap((c, i) => c.of.map((name) => [name, `${g}/${i}`] as const))));
/** Where a name belongs: an answer that no use case names of its own is with the others of its profile. */
export const placeOf = (what: string): string | undefined => PLACES.get(what) ?? PLACES.get(what.replace(/:\d+$/, ""));

// ------------------------------------------------------------------------------------------------ how long it took

/** Bounds in milliseconds, half an octave apart, from one to about six minutes; the last bucket is everything over. */
export const BOUNDS = Array.from({ length: 38 }, (_, i) => 2 ** (i / 2));
export const bucketOf = (ms: number) => { const i = BOUNDS.findIndex((bound) => ms <= bound); return i < 0 ? BOUNDS.length : i; };
/** The time that `p` of 100 were faster than, read off the counts; between two bounds it is as good as their distance. */
export function timeFrom(counts: number[], p: number): number | null {
  const all = counts.reduce((a, b) => a + b, 0);
  if (!all) return null;
  let left = (p / 100) * all;
  for (let i = 0; i < counts.length; i++) {
    const n = counts[i]!;
    if (left > n || !n) { left -= n; continue; }
    const low = i ? BOUNDS[i - 1]! : 0, high = BOUNDS[i] ?? BOUNDS.at(-1)! * 1.5;
    return Math.round(low + (high - low) * (left / n));
  }
  return Math.round(BOUNDS.at(-1)!);
}

// ---------------------------------------------------------------------------------------------------- the overview

/** What was counted of one name. `times` are of calls or checks; a change has the time until every gateway had it. */
export interface Counted { what: string; n: number; failed: number; planned: number; refused: number; last: number; lastFailed: number | null; times?: number[]; mean?: number | null; worst?: number | null }
export interface Shown { title: string; how: string; n: number; failed: number; planned: number; refused: number; last: number | null; lastFailed: number | null; of: "call" | "check" | "change"; /** The response time of calls, half of them and 95 of 100; of a change, how long until every gateway had it, on average and at most. */ usual: number | null; slow: number | null }

export interface PairsShown {
  policies: string[];
  /** Pairs of options: how many can stand together, and how many of those have. */
  possible: number;
  met: number;
  /** Two policies by their place in `policies`: the pairs of their options, those that met, the calls, and the wrong answers among them. */
  cells: Array<[row: number, column: number, possible: number, met: number, calls: number, failed: number]>;
}
/** Which policies met, from the sets of options that were called together. */
export function pairsOf(sets: Array<{ options: string; n: number; failed: number }>): PairsShown {
  const policies = FAMILIES.filter((family) => family !== "disabled"), at = new Map(policies.map((family, i) => [family, i]));
  const cells = new Map<string, { possible: number; met: Set<string>; calls: number; failed: number }>();
  const cellOf = (pair: string) => {
    const [a, b] = pair.split("|").map((id) => at.get(placeIn(optionOf(id)))!).sort((x, y) => y - x);
    const key = `${a},${b}`;
    let cell = cells.get(key);
    if (!cell) cells.set(key, cell = { possible: 0, met: new Set(), calls: 0, failed: 0 });
    return cell;
  };
  for (const pair of POSSIBLE) cellOf(pair).possible++;
  for (const { options, n, failed } of sets) {
    const ids = options.split(" ");
    for (const [i, a] of ids.entries()) for (const b of ids.slice(i + 1)) {
      const pair = pairOf(a, b);
      // An older driver's set may name what is no longer in the table.
      if (!POSSIBLE.has(pair)) continue;
      const cell = cellOf(pair);
      cell.met.add(pair);
      cell.calls += n;
      cell.failed += failed;
    }
  }
  const all = [...cells];
  return {
    policies: policies.map(nameOf), possible: POSSIBLE.size, met: all.reduce((sum, [, cell]) => sum + cell.met.size, 0),
    cells: all.map(([key, cell]) => [...key.split(",").map(Number) as [number, number], cell.possible, cell.met.size, cell.calls, cell.failed]),
  };
}

export function overview(counted: Counted[]): Array<{ title: string; policy?: boolean; cases: Shown[] }> {
  const by = new Map<string, Counted[]>();
  for (const c of counted) {
    const place = placeOf(c.what);
    if (place) by.set(place, [...(by.get(place) ?? []), c]);
  }
  return GROUPS.map((group, g) => ({
    title: group.title, policy: group.policy,
    cases: group.cases.map(({ title, how, of }, i) => {
      const mine = by.get(`${g}/${i}`) ?? [];
      const sum = (key: "n" | "failed" | "planned" | "refused") => mine.reduce((a, c) => a + c[key], 0);
      const latest = (key: "last" | "lastFailed") => Math.max(0, ...mine.map((c) => c[key] ?? 0)) || null;
      const kind = of.every((name) => name.startsWith("churn/")) ? "change" : of.every((name) => name.startsWith("edge/")) ? "check" : "call";
      // A check lasts as long as what it tries out, pauses and all: that is no response time, and is not shown as one.
      const timed = mine.filter((c) => !c.what.startsWith("edge/"));
      const times = timed.reduce<number[]>((all, c) => { c.times?.forEach((n, b) => (all[b] = (all[b] ?? 0) + n)); return all; }, []);
      const change = kind === "change" ? mine[0] : undefined;
      return {
        title, how, of: kind, n: sum("n"), failed: sum("failed"), planned: sum("planned"), refused: sum("refused"), last: latest("last"), lastFailed: latest("lastFailed"),
        usual: change ? change.mean ?? null : timeFrom(times, 50), slow: change ? change.worst ?? null : timeFrom(times, 95),
      };
    }),
  }));
}
