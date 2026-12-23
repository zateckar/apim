/**
 * Policy combinations, through the management API: every pair of the units a REST caller can observe
 * is attached together on at least one API, every combination the control plane must refuse is
 * offered to it, and every refusal is provoked alone and beside another so the pipeline's order is
 * what decides the answer.
 *
 *   bun realworld/combos.ts            # publish, probe, report, then withdraw and delete what it made
 *   RW_KEEP=1 bun realworld/combos.ts  # leave the combination APIs in place
 *
 * The estate's profiles carry one or two units each, which is how production APIs look but says
 * nothing about how units compose. Here the design is a pairwise covering one (greedy, so a few
 * APIs carry most of the vocabulary at once), plus one API per unit alone, so a failure can be read
 * as "this pair" rather than "something in a set of ten".
 *
 * Expectations come from the specs, not from what the gateway did last time: data-plane-gateway
 * "Apply the pipeline in a fixed order", api-policy-controls "Refuse a passthrough combination…",
 * "Merge two tiers by whole unit", and the per-unit refusals in rust-gateway-qualification.
 * Also checked: a global rule reaching all 1000 APIs and applying beside a resource's own unit, the
 * per-operation overrides, and the limits (rate, quota, concurrency, breaker) at their thresholds,
 * measured on one replica so the count is exact.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { domainPrefix } from "../shared/domains.ts";
import { ApiError, type Client, pool, waitFor } from "./client.ts";
import { credentials } from "./creds.ts";
import { admin, converged, loadState, person, PKI, release, setUnits, STATE_FILE, subscribeOne } from "./estate.ts";
import { KEY_HEADER, ORIGIN_A, PUBLISHER_APP } from "./profiles.ts";

const GATEWAY = process.env.RW_GATEWAY_URL ?? "https://localhost/dev";
/** One dev replica, called directly: a per-instance limit counts exactly here. */
const REPLICA = process.env.RW_REPLICA_URL ?? "http://127.0.0.1:18101";
const CA = process.env.RW_CA_FILE ? readFileSync(process.env.RW_CA_FILE, "utf8") : undefined;
const ENV = "dev";
const SALT = Date.now().toString(36).slice(-5);
const ORIGIN_HEADER = "https://app.rw.example";

// ------------------------------------------------------------------------------------------- units

/** The units a caller of a REST API can observe, with the value each combination API carries. */
const UNITS: Record<string, unknown> = {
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
const NAMES = Object.keys(UNITS);

/**
 * Pairs no request can satisfy or no gateway can serve: the control plane must refuse the second
 * unit of each. `why` is what the refusal is about, matched loosely against its text.
 */
const FORBIDDEN: Array<{ pair: [string, string]; values?: Record<string, unknown>; why: RegExp; spec: string }> = [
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
const forbidden = (a: string, b: string) =>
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

// -------------------------------------------------------------------------------------------- spec

const ITEM = { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } };
const ISSUE = { type: "object", required: ["id", "rows"], properties: { id: { type: "integer" }, rows: { type: "array" } } };
const q = (...names: string[]) => names.map((name) => ({ name, in: "query", required: false, schema: { type: name === "ms" ? "integer" : "string" } }));
const comboSpec = {
  openapi: "3.0.3",
  info: { title: "Real-world policy combinations", version: "1.0.0" },
  paths: {
    "/items/{id}": {
      get: {
        operationId: "getItem",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer", minimum: 1 } }, ...q("ms", "rid")],
        responses: { "200": { description: "OK", content: { "application/json": { schema: ITEM } } } },
      },
    },
    "/flaky": { get: { operationId: "flaky", parameters: q("fail", "transient", "rid", "ms"), responses: { "200": { description: "OK", content: { "application/json": { schema: ISSUE } } } } } },
    "/bad": { get: { operationId: "bad", parameters: q("rid"), responses: { "200": { description: "OK" } } } },
    "/latency": { get: { operationId: "latency", parameters: q("ms", "rid"), responses: { "200": { description: "OK", content: { "application/json": { schema: ISSUE } } } } } },
    "/sse": { get: { operationId: "sse", parameters: q("events", "gap", "rid"), responses: { "200": { description: "event stream" } } } },
  },
};

// ------------------------------------------------------------------------------------------ checks

interface Result {
  api: string;
  units: string;
  probe: string;
  ok: boolean;
  detail: string;
}
const results: Result[] = [];
const record = (api: string, units: string[], probe: string, problem: string | null, seen = "") => {
  results.push({ api, units: units.join(","), probe, ok: !problem, detail: problem ?? seen });
  if (problem) console.log(`FAIL ${api} [${units.join(",")}] ${probe}: ${problem}`);
};

const gw = (base: string, path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(20_000), // @ts-ignore Bun's fetch extension
    tls: CA ? { ca: CA } : undefined });

interface Combo {
  name: string;
  id: string;
  units: string[];
  basePath: string;
  values: Record<string, unknown>;
}

async function publishCombo(publisher: Client, name: string, values: Record<string, unknown>): Promise<Combo> {
  const resource = await publisher.post<{ id: string }>("/api/resources", { kind: "rest", name, applicationId: PUBLISHER_APP, apiVersion: "v1", domain: "Quality" });
  const revision = await publisher.post<{ rev: number }>(`/api/resources/${resource.id}/revisions`, { spec: comboSpec });
  const basePath = `${domainPrefix("Quality", null)}/${name}/v1`;
  await publisher.put(`/api/resources/${resource.id}/routes`, { environment: ENV, host: "*", basePath });
  await publisher.put(`/api/resources/${resource.id}/binding`, { environment: ENV, urls: [ORIGIN_A] });
  await setUnits(publisher, resource.id, ENV, { "auth.subscriptionKey": { in: "header", name: KEY_HEADER }, rewrite: { stripBasePath: true }, ...values });
  await release(publisher, resource.id, revision.rev, ENV);
  return { name, id: resource.id, units: Object.keys(values), basePath, values };
}

async function probeCombo(c: Combo, key: string, creds: Awaited<ReturnType<typeof credentials>>, publisher: Client) {
  const has = (u: string) => c.units.includes(u);
  // A request carrying Authorization is never cached (data-plane-gateway, "An exchange requires
  // private handling…"), so beside auth.basic or auth.introspection the cache is bypassed — and the
  // control plane says so on the policy read (api-policy-controls, "Say when a cache can never answer").
  const bypassed = has("cache") && (has("auth.basic") || has("auth.introspection"));
  if (has("cache")) {
    const policy = await publisher.get<{ warnings: string[] }>(`/api/resources/${c.id}/policy?environment=${ENV}`);
    const warned = policy.warnings.some((w) => w.includes("cache will never answer"));
    record(c.name, c.units, bypassed ? "lint: the policy read warns the cache can never answer" : "lint: no never-answers warning for a cache that can",
      warned === bypassed ? null : `warnings: ${JSON.stringify(policy.warnings).slice(0, 240)}`);
  }
  const rid = () => `${SALT}-${Math.random().toString(36).slice(2, 10)}`;
  // Everything every present unit asks for.
  const full = (): Record<string, string> => ({
    [KEY_HEADER]: key,
    "x-rw-id": rid(),
    ...(has("auth.basic") ? { authorization: `Basic ${creds.basic}` } : {}),
    ...(has("auth.introspection") ? { authorization: "Bearer rw-active-combo" } : {}),
    ...(has("auth.jwt") ? { "x-rw-set-jwt": `Bearer ${creds.jwtValid}` } : {}),
    ...(has("preconditions") ? { "x-rw-tenant": "t1" } : {}),
    ...(has("cors") ? { origin: ORIGIN_HEADER } : {}),
  });
  const without = (...names: string[]) => {
    const h = full();
    for (const n of names) delete h[n];
    return h;
  };
  const read = async (r: Response) => ({ status: r.status, h: r.headers, text: await r.text() });
  const expectRefusal = (got: { status: number; h: Headers; text: string }, status: number, text: RegExp) => {
    if (got.status !== status) return `status ${got.status}, expected ${status}: ${got.text.slice(0, 160)}`;
    if (!text.test(got.text)) return `body ${JSON.stringify(got.text.slice(0, 160))} does not match ${text}`;
    if (!/problem\+json/.test(got.h.get("content-type") ?? "")) return `content-type ${got.h.get("content-type")}, expected problem+json`;
    return null;
  };

  // S1: the full request succeeds and every unit leaves its evidence.
  const n = 1 + Math.floor(Math.random() * 900);
  const s1Path = `/items/${n}?rid=${rid()}`;
  const s1Headers = full();
  // A cache is per replica: the miss and the hit must reach the same one, not NGINX's next.
  const s1Base = has("cache") ? REPLICA : GATEWAY;
  const s1 = await read(await gw(s1Base, c.basePath + s1Path, { headers: s1Headers }));
  {
    const problems: string[] = [];
    if (s1.status !== 200) problems.push(`status ${s1.status}: ${s1.text.slice(0, 200)}`);
    else {
      if (!s1.text.includes(`item ${n}`)) problems.push(`body lacks "item ${n}"`);
      const want: Array<[string, string, string | RegExp | null]> = [
        ["headers.response", "x-rw-combo", "yes"],
        ["cors", "access-control-allow-origin", ORIGIN_HEADER],
        ["rateLimit", "x-ratelimit-limit", "100000"],
        ["quota", "x-quota-limit", "10000000"],
        ["headers.request", "x-rw-saw-x-rw-set-combo", "yes"],
        ["backendAuth", "x-rw-saw-x-rw-backend-key", /.+/],
        ["cache", "x-cache", bypassed ? null : "miss"],
        // The inbound credential never reaches the origin (pipeline order: stripping before backend auth).
        ["auth.basic", "x-rw-saw-authorization", null],
        ["auth.introspection", "x-rw-saw-authorization", null],
        ["auth.jwt", "x-rw-saw-x-rw-set-jwt", null],
      ];
      for (const [unit, header, value] of want) {
        if (!has(unit)) continue;
        const got = s1.h.get(header);
        if (value === null ? got !== null : typeof value === "string" ? got !== value : !(got && value.test(got))) {
          problems.push(`${unit}: ${header}=${got ?? "(absent)"}, expected ${value ?? "(absent)"}`);
        }
      }
    }
    record(c.name, c.units, "full request: 200 with every unit's evidence", problems.length ? problems.join("; ") : null, `${s1.status}`);
  }

  // S1b: the same URL again is a hit, carrying the stored answer's id.
  if (has("cache") && !bypassed && s1.status === 200) {
    const again = await read(await gw(s1Base, c.basePath + s1Path, { headers: full() }));
    const echo = again.h.get("x-rw-echo-id");
    record(c.name, c.units, "cache: the repeat is a hit with the stored answer",
      again.h.get("x-cache") !== "hit" ? `x-cache=${again.h.get("x-cache")}` : echo !== s1Headers["x-rw-id"] ? `served a fresh answer (echo ${echo})` : null);
  }

  // S2: a transient 503 is cleared by the retry, and only with the retry unit.
  {
    const path = has("retries") ? `/flaky?fail=1&transient=1&rid=${rid()}` : `/flaky?fail=0&rid=${rid()}`;
    const got = await read(await gw(GATEWAY, c.basePath + path, { headers: full() }));
    const attempt = got.h.get("x-rw-attempt");
    record(c.name, c.units, has("retries") ? "retries: a transient 503 is retried once" : "no retries: one attempt",
      got.status !== 200 ? `status ${got.status}: ${got.text.slice(0, 160)}` : attempt !== (has("retries") ? "2" : "1") ? `x-rw-attempt=${attempt}` : null);
  }

  // S3: the timeout answers 504 and is not retried (retries are on 503 only).
  if (has("timeoutMs")) {
    const got = await read(await gw(GATEWAY, c.basePath + `/latency?ms=3000&rid=${rid()}`, { headers: full() }));
    record(c.name, c.units, "timeoutMs: a 3 s origin is cut at 1.5 s", got.status === 504 ? null : `status ${got.status}`);
  }

  // S4: a CORS preflight is answered before authentication.
  if (has("cors")) {
    const got = await read(await gw(GATEWAY, c.basePath + "/items/1", { method: "OPTIONS", headers: { origin: ORIGIN_HEADER, "access-control-request-method": "GET" } }));
    const methods = got.h.get("access-control-allow-methods") ?? "";
    record(c.name, c.units, "cors: preflight 204 without credentials", got.status !== 204 ? `status ${got.status}: ${got.text.slice(0, 120)}` : !/GET/.test(methods) ? `allow-methods=${methods}` : null);
  }

  // S5: an event stream arrives whole.
  if (has("passthrough")) {
    const r = await gw(GATEWAY, c.basePath + `/sse?events=3&gap=50&rid=${rid()}`, { headers: { ...full(), accept: "text/event-stream" } });
    const text = await r.text();
    const events = text.split(/\n\n/).filter((b) => /^(data|event):/m.test(b)).length;
    record(c.name, c.units, "passthrough: the stream arrives whole", r.status !== 200 ? `status ${r.status}` : events !== 4 ? `${events} events, expected 4` : null);
  }

  // V: each credential or condition withdrawn alone.
  const v = async (probe: string, headers: Record<string, string>, path: string, status: number, text: RegExp, extra?: (h: Headers) => string | null) => {
    const got = await read(await gw(GATEWAY, c.basePath + path, { headers }));
    record(c.name, c.units, probe, expectRefusal(got, status, text) ?? extra?.(got.h) ?? null);
  };
  const ok = `/items/${n}?rid=${rid()}`;
  await v("no subscription key → 401", without(KEY_HEADER), ok, 401, /subscription key/i);
  if (has("auth.basic")) {
    const h = full();
    h.authorization = `Basic ${btoa("rw-user:wrong")}`;
    await v("wrong basic password → 401 with a challenge", h, ok, 401, /credentials|basic/i, (rh) => (/^Basic realm="rw"/.test(rh.get("www-authenticate") ?? "") ? null : `www-authenticate=${rh.get("www-authenticate")}`));
  }
  if (has("auth.jwt")) {
    await v("no token on the jwt header → 401", without("x-rw-set-jwt"), ok, 401, /bearer token is required/i);
    await v("expired token → 401", { ...full(), "x-rw-set-jwt": `Bearer ${creds.jwtExpired}` }, ok, 401, /not accepted|expired/i);
  }
  if (has("auth.introspection")) await v("inactive token → 401", { ...full(), authorization: "Bearer rw-inactive-combo" }, ok, 401, /not active/i);
  if (has("preconditions")) await v("missing tenant → the precondition's 403", without("x-rw-tenant"), ok, 403, /tenant required/);
  if (has("validate")) await v("a path parameter outside its schema → 400", full(), `/items/abc?rid=${rid()}`, 400, /./);

  // Two at once: the earlier pipeline stage answers.
  if (has("auth.basic")) {
    const h = without(KEY_HEADER);
    h.authorization = `Basic ${btoa("rw-user:wrong")}`;
    await v("order: no key and a wrong password → the key's 401", h, ok, 401, /subscription key/i);
  }
  if (has("preconditions") && has("auth.basic")) {
    const h = without("x-rw-tenant");
    h.authorization = `Basic ${btoa("rw-user:wrong")}`;
    await v("order: wrong password and no tenant → authentication first", h, ok, 401, /credentials|basic/i);
  }
  if (has("preconditions") && has("auth.jwt")) await v("order: no token and no tenant → authentication first", without("x-rw-set-jwt", "x-rw-tenant"), ok, 401, /bearer/i);
  if (has("preconditions") && has("validate")) await v("order: no tenant and a bad parameter → the precondition first", without("x-rw-tenant"), `/items/abc?rid=${rid()}`, 403, /tenant required/);
  if (has("validate")) await v("order: no key and a bad parameter → authentication first", without(KEY_HEADER), `/items/abc?rid=${rid()}`, 401, /subscription key/i);
}

// ------------------------------------------------------------------------------------- dedicated

async function limits(publisher: Client, key: string, dedicated: Record<string, Combo>) {
  const headers = { [KEY_HEADER]: key };
  const call = (c: Combo, path: string, base = REPLICA) => gw(base, c.basePath + path, { headers: { ...headers, "x-rw-id": `${SALT}-${Math.random()}` } });

  {
    const c = dedicated.rate!;
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 5; i++) {
      const r = await call(c, "/items/1");
      await r.arrayBuffer();
      statuses.push(r.status);
      if (r.status === 429) retryAfter = r.headers.get("retry-after");
    }
    record(c.name, c.units, "rateLimit 3/min on one replica: calls 4 and 5 are 429 with Retry-After",
      statuses.join(",") === "200,200,200,429,429" && retryAfter ? null : `statuses ${statuses.join(",")}, retry-after ${retryAfter}`);
  }
  {
    // Fleet-wide: through NGINX across the three replicas. Overshoot is the price of a fleet count
    // that converges through the control plane; how much is reported, not judged.
    const c = dedicated.quota!;
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) {
      const r = await call(c, "/items/1", GATEWAY);
      await r.arrayBuffer();
      statuses.push(r.status);
      if (r.status === 403) break;
      await Bun.sleep(500);
    }
    const served = statuses.filter((s) => s === 200).length;
    record(c.name, c.units, "quota 5/min fleet-wide: refused with 403 once spent",
      statuses.includes(403) ? null : `never refused: ${statuses.join(",")}`, `${served} served before the first 403`);
  }
  {
    const c = dedicated.concurrency!;
    const rs = await Promise.all(Array.from({ length: 6 }, () => call(c, "/latency?ms=800")));
    const statuses = await Promise.all(rs.map(async (r) => (await r.arrayBuffer(), r.status)));
    const served = statuses.filter((s) => s === 200).length;
    const shed = rs.filter((r) => r.status === 503 && r.headers.get("retry-after") === "1").length;
    record(c.name, c.units, "concurrency 2 in flight on one replica: the rest are shed with Retry-After",
      served === 2 && shed === 4 ? null : `statuses ${statuses.join(",")}`);
  }
  {
    const c = dedicated.breaker!;
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await call(c, "/bad");
      const text = await r.text();
      seen.push(`${r.status}:${/circuit breaker is open/.test(text) ? "open" : "origin"}`);
    }
    // A 503 is a breaker failure only when `retries.on` names it (plan §8.3, linted when missing),
    // so the unit carries one retry on 503: two failures a request, four open it — the first two
    // requests are the origin's 503, every one after is the breaker's.
    record(c.name, c.units, "circuitBreaker opens after 4 failures (2 requests × 2 attempts) on one replica",
      seen.slice(0, 2).every((s) => s === "503:origin") && seen.slice(2).every((s) => s === "503:open") ? null : seen.join(" "));
    await Bun.sleep(5500);
    const r = await call(c, "/items/1");
    await r.arrayBuffer();
    record(c.name, c.units, "circuitBreaker half-opens after openSec and a good probe closes it", r.status === 200 ? null : `after 5.5 s → ${r.status}`);
  }
  {
    const c = dedicated.denied!;
    const r = await gw(GATEWAY, c.basePath + "/items/1");
    const text = await r.text();
    record(c.name, c.units, "ipAllow refuses before authentication (no key → 403, not 401)", r.status === 403 && /not allowed/.test(text) ? null : `${r.status} ${text.slice(0, 120)}`);
  }
  {
    const c = dedicated.perop!;
    const slowItem = await call(c, "/items/1?ms=1200", GATEWAY);
    await slowItem.arrayBuffer();
    const slowOther = await call(c, "/latency?ms=1200", GATEWAY);
    await slowOther.arrayBuffer();
    record(c.name, c.units, "per-operation timeoutMs 800 on getItem only (route 5000)",
      slowItem.status === 504 && slowOther.status === 200 ? null : `getItem ${slowItem.status}, latency ${slowOther.status}`);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await call(c, "/items/2");
      await r.arrayBuffer();
      statuses.push(r.status);
    }
    const other = await call(c, "/latency?ms=1");
    await other.arrayBuffer();
    record(c.name, c.units, "per-operation rateLimit 2/min on getItem only, on one replica",
      statuses.join(",") === "200,200,429,429" && other.status === 200 ? null : `getItem ${statuses.join(",")}, latency ${other.status}`);
  }
  void publisher;
}

/** The control plane refuses what cannot work, at write time and naming why. */
async function refusals(publisher: Client) {
  const scratch = await publisher.post<{ id: string }>("/api/resources", { kind: "rest", name: `rw-combo-${SALT}-refusals`, applicationId: PUBLISHER_APP, apiVersion: "v1", domain: "Quality" });
  await publisher.post(`/api/resources/${scratch.id}/revisions`, { spec: comboSpec });
  const put = (unit: string, value: unknown) => publisher.request("PUT", `/api/resources/${scratch.id}/policy/units/${encodeURIComponent(unit)}?environment=${ENV}`, { value });
  const del = (unit: string) => publisher.request("DELETE", `/api/resources/${scratch.id}/policy/units/${encodeURIComponent(unit)}?environment=${ENV}`);
  await put("auth.subscriptionKey", { in: "header", name: KEY_HEADER });
  for (const { pair: [a, b], values, why, spec } of FORBIDDEN) {
    const first = await put(a, values?.[a] ?? UNITS[a]);
    const second = await put(b, values?.[b] ?? UNITS[b]);
    record("refusals", [a, b], `refused: ${spec}`,
      first.status >= 300 ? `${a} alone → ${first.status} ${first.text.slice(0, 120)}` : second.status !== 400 ? `${b} beside ${a} → ${second.status}` : !why.test(second.text) ? `refusal does not say why: ${second.text.slice(0, 200)}` : null,
      second.text.slice(0, 160));
    await del(b);
    await del(a);
  }
  const key = await put("auth.subscriptionKey", { in: "header", name: "x-another-key" });
  record("refusals", ["auth.subscriptionKey"], "refused: an owner changing what a fixed global rule decides", key.status === 403 ? null : `→ ${key.status}`);
  const jsonrpc = await put("errorFormat", { shape: "jsonrpc" });
  record("refusals", ["errorFormat"], "refused: errorFormat jsonrpc on a REST API", jsonrpc.status === 400 ? null : `→ ${jsonrpc.status}`);
  const soap = await put("transform", { request: "none", response: "soap-to-json" });
  record("refusals", ["transform"], "refused: soap-to-json on a REST API", soap.status === 400 ? null : `→ ${soap.status}`);
  const hop = await put("headers.request", { set: { "transfer-encoding": "chunked" } });
  record("refusals", ["headers.request"], "refused: a hop-by-hop header in a rule", hop.status === 400 ? null : `→ ${hop.status}`);
  const op = await put('operations["noSuchOperation"].timeoutMs', 500);
  record("refusals", ["operations"], "refused: an override for an operation the revision lacks", op.status === 400 ? null : `→ ${op.status}`);
  const unknown = await put("rateLimitt", { calls: 1 });
  record("refusals", ["?"], "refused: a unit outside the vocabulary", unknown.status === 400 || unknown.status === 404 ? null : `→ ${unknown.status}`);
  await publisher.request("DELETE", `/api/resources/${scratch.id}`);
}

/** A global rule reaches every API, beside whatever an API sets on other headers. */
async function globalRule(root: Client, state: ReturnType<typeof loadState>) {
  const marker = `g-${SALT}`;
  const sample = state.apis.filter((a) => !a.gone && a.productId && state.keys[a.productId]?.[ENV] && ["rest-plain", "rest-latency", "rest-backend-tls"].includes(a.profile)).slice(0, 12);
  const own = state.apis.find((a) => a.profile === "rest-headers-cors" && !a.gone && a.productId && state.keys[a.productId]?.[ENV]);
  const probe = async (api: (typeof sample)[number], path = "/fast") => {
    const r = await gw(GATEWAY, api.basePath + path, { headers: { [KEY_HEADER]: state.keys[api.productId!]![ENV]!.primaryKey, origin: "https://app.rw.example" } });
    await r.arrayBuffer();
    return r.headers;
  };
  const t0 = Date.now();
  const put = await root.request("POST", `/api/policy/global/rules?environment=${ENV}`, { unit: "headers.response", value: { set: { "x-rw-global": marker } } });
  if (put.status >= 300) {
    record("global", ["headers.response"], "global rule: written", `→ ${put.status} ${put.text.slice(0, 200)}`);
    return;
  }
  const rule = (JSON.parse(put.text) as { rule: { id: string } }).rule.id;
  const apiMs = Date.now() - t0;
  try {
    await waitFor("the global header on every sampled API", async () => (await Promise.all(sample.map((a) => probe(a)))).every((h) => h.get("x-rw-global") === marker), { timeoutMs: 180_000, intervalMs: 1000 });
    const ms = Date.now() - t0;
    record("global", ["headers.response"], `global rule reaches the estate (${sample.length} sampled)`, null, `write ${apiMs} ms, served after ${ms} ms`);
    if (own) {
      const h = await probe(own);
      record("global", ["headers.response"], "a resource's own headers.response applies beside the global one",
        h.get("x-rw-global") === marker && h.get("x-rw-policy") === "headers" ? null : `x-rw-global=${h.get("x-rw-global")}, x-rw-policy=${h.get("x-rw-policy")}`);
    }
  } catch (err) {
    record("global", ["headers.response"], "global rule reaches the estate", (err as Error).message);
  } finally {
    const t1 = Date.now();
    await root.request("DELETE", `/api/policy/global/rules/${rule}?environment=${ENV}`);
    await waitFor("the global header to go", async () => (await Promise.all(sample.map((a) => probe(a)))).every((h) => !h.has("x-rw-global")), { timeoutMs: 180_000, intervalMs: 1000 })
      .then(() => record("global", ["headers.response"], "removing the global rule removes it everywhere", null, `${Date.now() - t1} ms`))
      .catch((err) => record("global", ["headers.response"], "removing the global rule removes it everywhere", (err as Error).message));
  }
}

// --------------------------------------------------------------------------------------------- main

async function main() {
  const state = loadState();
  const root = await admin();
  const publisher = await person(state, "rw-publisher");
  const consumer = await person(state, "rw-consumer");
  const probe = await gw(GATEWAY, "/");
  const skewMs = Date.parse(probe.headers.get("date") ?? "") - Date.now() || 0;
  await probe.arrayBuffer();
  const creds = await credentials(PKI, state.basicSecret ?? "", skewMs);

  // RW_COMBOS_PAIRS_WITH=<unit>: only that unit beside each other one, to bisect a failing set.
  const pairsWith = process.env.RW_COMBOS_PAIRS_WITH;
  if (!pairsWith) await refusals(publisher);

  const sets = pairsWith ? NAMES.filter((u) => u !== pairsWith && !forbidden(u, pairsWith)).map((u) => [pairsWith, u]) : cover(NAMES);
  const designs: Array<{ name: string; values: Record<string, unknown> }> = [
    ...(pairsWith ? [] : NAMES.map((u, i) => ({ name: `rw-combo-${SALT}-s${i}`, values: { [u]: UNITS[u] } }))),
    ...sets.map((set, i) => ({ name: `rw-combo-${SALT}-p${i}`, values: Object.fromEntries(set.map((u) => [u, UNITS[u]])) })),
  ];
  const dedicatedValues: Record<string, Record<string, unknown>> = {
    rate: { rateLimit: { ...(UNITS.rateLimit as object), calls: 3 } },
    quota: { quota: { ...(UNITS.quota as object), calls: 5, periodSec: 60 } },
    concurrency: { concurrency: { maxInFlight: 2, per: "instance", retryAfterSec: 1 } },
    breaker: { circuitBreaker: { failures: 4, windowSec: 30, openSec: 5, halfOpenProbes: 1 }, retries: { attempts: 1, on: ["503"], idempotentOnly: true } },
    denied: { ipAllow: ["192.0.2.0/24"] },
    perop: { timeoutMs: 5000, 'operations["getItem"].timeoutMs': 800, 'operations["getItem"].rateLimit': { ...(UNITS.rateLimit as object), calls: 2 } },
  };
  if (!pairsWith) for (const [k, values] of Object.entries(dedicatedValues)) designs.push({ name: `rw-combo-${SALT}-${k}`, values });
  console.log(`[combos] ${NAMES.length} units, ${sets.length} pairwise sets (largest ${Math.max(...sets.map((s) => s.length))}), ${designs.length} APIs`);

  const combos: Combo[] = [];
  const t0 = Date.now();
  await pool(designs, 4, async (d) => {
    try {
      combos.push(await publishCombo(publisher, d.name, d.values));
    } catch (err) {
      record(d.name, Object.keys(d.values), "publish", err instanceof ApiError ? err.message.slice(0, 300) : String(err));
    }
  });
  const product = await publisher.post<{ id: string }>("/api/products", { name: `rw-combos-${SALT}`, applicationId: PUBLISHER_APP, resourceIds: combos.map((c) => c.id) });
  const keys = await subscribeOne(publisher, consumer, product.id, ENV);
  const conv = await converged(root, ENV);
  console.log(`[combos] published ${combos.length} in ${Math.round((Date.now() - t0) / 1000)} s; converged in ${conv.ms} ms`);

  const byName = new Map(combos.map((c) => [c.name, c]));
  const dedicated = Object.fromEntries(Object.keys(dedicatedValues).map((k) => [k, byName.get(`rw-combo-${SALT}-${k}`)!]));
  const general = combos.filter((c) => !Object.values(dedicated).includes(c));
  await pool(general, 4, (c) => probeCombo(c, keys.primaryKey, creds, publisher));
  if (Object.values(dedicated).every(Boolean)) await limits(publisher, keys.primaryKey, dedicated);
  if (!pairsWith) await globalRule(root, state);

  if (!process.env.RW_KEEP) {
    await publisher.request("DELETE", `/api/subscriptions/${keys.subscriptionId}`).catch(() => {});
    for (const c of combos) await publisher.request("DELETE", `/api/resources/${c.id}/releases?environment=${ENV}`);
    await publisher.request("DELETE", `/api/products/${product.id}`);
    for (const c of combos) await publisher.request("DELETE", `/api/resources/${c.id}`);
  }

  const failed = results.filter((r) => !r.ok);
  const out = process.env.RW_COMBOS_REPORT ?? `${dirname(STATE_FILE)}/rw-combos-report.json`;
  writeFileSync(out, JSON.stringify({ salt: SALT, sets, results }, null, 1));
  const byProbe = new Map<string, { n: number; failed: number }>();
  for (const r of results) {
    const k = r.probe;
    const e = byProbe.get(k) ?? { n: 0, failed: 0 };
    e.n++;
    if (!r.ok) e.failed++;
    byProbe.set(k, e);
  }
  for (const [k, e] of [...byProbe].sort((a, b) => b[1].failed - a[1].failed)) console.log(`${e.failed ? "FAIL" : "ok  "} ${String(e.n - e.failed).padStart(3)}/${String(e.n).padEnd(3)} ${k}`);
  for (const r of results.filter((r) => r.ok && r.detail && /global|quota/.test(r.probe))) console.log(`     ${r.probe}: ${r.detail}`);
  console.log(`\n[combos] ${results.length - failed.length}/${results.length} checks passed; report ${out}`);
  if (failed.length) process.exitCode = 1;
}

if (import.meta.main) await main();
