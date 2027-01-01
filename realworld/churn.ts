/**
 * Lifecycle under load: what owners and consumers do to a live estate, through the management API,
 * while realworld/load.ts sends traffic at it.
 *
 * Each action is a real change with an observable effect at the gateway, and is measured twice: how
 * long the management call took, and how long until the gateway answered *only* the new way
 * (propagation). An API being changed is "in flux" from the first call until propagation is seen, so
 * the load driver can tell "the old answer, while the change travelled" from "a wrong answer".
 *
 *   policy      a response header and one more unit are added to a live API, then removed
 *   publish     a new API is published into an existing product and answers under its key
 *   outage      one backend of a pool with a breaker goes down for twenty seconds: every caller is
 *               still answered, by the other one, and it is used again when it returns
 *   revision    a new revision adds an operation; it 404s until released, then serves
 *   backend     a round-robin pool is narrowed to one member, then restored
 *   promote     an API is configured and released to test and then prod, through the dry-run plan
 *   version     v2 is created beside v1, bound, released and added to the product; v1 is deprecated
 *   rotate      the consumer rotates a key; the old one stops working, the new one starts
 *   retire      an API is withdrawn everywhere and deleted; it then 404s
 *   settings    an administrator turns Server-Timing on for dev, sees it, turns it off
 *   soap        a SOAP revision adds an operation; it is refused until released, then answers
 *   rollback    a revision adds an operation, then the one before it is released again and the operation is gone
 *   mix         an API exchanges its policies for another set that can stand together, drawn at random
 *   revoke      a second consumer subscribes, is served, and is revoked: its key stops, and so do its open streams
 *   credential  the key a backend is called with is rotated while it is in use
 *   renewcert   the certificate a backend is shown is renewed while it is in use
 *   globalrule  an administrator gives every API a header, turns it off, on, and removes it
 *   exception   an administrator's leave not to verify one backend is withdrawn, and given again
 *   refused     changes that must be refused, and change nothing
 *   reads       what the portal's screens read, and its call counts against the driver's
 *   mcp         the REST API behind a generated MCP server gains a parameter; the server is
 *               regenerated and released, and tools/list then carries it
 *
 * Who uses the portal uses its screens as well as its API, so most of these have a second way: `screen:policy` is `policy` with the
 * change made by hand in a real browser (hands.ts), and only the change; what is checked at the gateway is the same. What is
 * managed beside the life of a live API (products, people, trust, gateways, Kafka topics, …) is in manage.ts, in both ways too.
 * Which route of the control plane is used by which, or by none and why, is in features.ts, and is held against what was sent.
 *
 * policy and backend pick their API from every kind the estate holds — REST, SOAP, SSE, an NDJSON
 * token stream and MCP passthrough — and probe it with that profile's own request, so a change is
 * seen through the protocol the API speaks rather than through a REST GET.
 */
import { readFileSync } from "node:fs";
import { Client, Histogram } from "./client.ts";
import { admin, context, ENVIRONMENTS, except, exceptionsOf, person, PKI, publishOne, relaxed, release, saveState, replaceUnits, setUnits, subscribeOne, unitsAt, type EstateApi, type State } from "./estate.ts";
import { anyOptions, optionsIn, policyOf } from "./options.ts";
import { openSocket } from "./edge.ts";
import { before, FEATURES, ORDER, routeOf } from "./features.ts";
import { Hands } from "./hands.ts";
import { manage } from "./manage.ts";
import { BROWSER } from "./screens.ts";
import { SOAP_NS } from "./origin.ts";
import { live } from "./live.ts";
import { planned } from "./planned.ts";
import { mint, Wire, request } from "./wire.ts";
import { DOMAINS, KEY_HEADER, ORIGIN_A, ORIGIN_B, ORIGIN_PEERS, placed, PROFILES, PUBLISHER_APP, restSpec, soapRequest, wsdl, type Credentials } from "./profiles.ts";

const GATEWAYS = (process.env.RW_GATEWAY_URL ?? "https://localhost/dev").split(",");
const GATEWAY = GATEWAYS[0]!;
let turn = 0;
/** The dev gateways in turn, so a change counts as propagated only when each of them carries it. */
const devGateway = () => GATEWAYS[turn++ % GATEWAYS.length]!;
/** Where test and prod are called: `<base>/<environment>`. */
const GATEWAY_BASE = process.env.RW_GATEWAY_BASE ?? GATEWAY.replace(/\/[a-z]+$/, "");
const CA = process.env.RW_CA_FILE ? readFileSync(process.env.RW_CA_FILE, "utf8") : undefined;
const INTERVAL = Number(process.env.RW_CHURN_INTERVAL_MS ?? 4000);
const PROPAGATION_TIMEOUT = Number(process.env.RW_PROPAGATION_TIMEOUT_MS ?? 90_000);


export interface Flux {
  enter(apiId: string): void;
  leave(apiId: string): void;
  inFlux(apiId: string): boolean;
  report?(): unknown;
}

/** In flux from `enter` until `leave`, plus a short tail for exchanges already on the wire. */
export class FluxWindow implements Flux {
  private readonly until = new Map<string, number>();
  report?: () => unknown;
  enter(apiId: string) {
    this.until.set(apiId, Number.POSITIVE_INFINITY);
  }
  leave(apiId: string) {
    this.until.set(apiId, Date.now() + 3000);
  }
  inFlux(apiId: string) {
    return (this.until.get(apiId) ?? 0) > Date.now();
  }
}

interface ActionResult {
  action: string;
  api?: string;
  ok: boolean;
  apiMs: number;
  propagationMs?: number;
  error?: string;
  skipped?: boolean;
}

const call = (url: string, init: RequestInit = {}) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(20_000), // @ts-ignore Bun's fetch extension
    tls: CA ? { ca: CA } : undefined });

/**
 * Poll the gateway until `accept` holds `stable` times in a row: the change is the only answer.
 * Returns when the confirming run began, not when it ended — eight reads of a three-second LLM
 * stream are confirmation, and round 7 reported them as a 32 s propagation (2026-12-09).
 */
async function propagated(what: string, probe: () => Promise<Response>, accept: (r: Response, body: string) => boolean, stable = 4): Promise<number> {
  const started = Date.now();
  let streak = 0;
  let streakFrom = 0;
  let last = "";
  while (Date.now() - started < PROPAGATION_TIMEOUT) {
    try {
      const asked = Date.now();
      const response = await probe();
      const body = await response.text();
      last = `${response.status} ${body.slice(0, 120)}`;
      if (accept(response, body)) {
        if (streak++ === 0) streakFrom = asked;
      } else streak = 0;
      if (streak >= stable) return streakFrom - started;
    } catch (err) {
      last = String(err);
      streak = 0;
    }
    await Bun.sleep(250);
  }
  throw new Error(`${what} did not propagate in ${PROPAGATION_TIMEOUT} ms; last answer ${last}`);
}

export async function runChurn(state: State, flux: Flux, stop: { stopped: boolean }, refresh: () => void, creds: () => Credentials = () => ({ basic: "", jwtValid: "", jwtExpired: "" }), minutes = new Map<number, number>()) {
  const publisher = await person(state, "rw-publisher");
  const consumer = await person(state, "rw-consumer");
  const root = await admin();
  const partner = await person(state, "rw-partner");
  const by: Record<string, { n: number; failed: number; skipped: number; apiMsMax: number; propagation: Histogram; propagationMsMax: number; errors: string[] }> = {};
  const note = (r: ActionResult) => {
    live.changed({ action: r.action, api: r.api, ok: r.ok, skipped: r.skipped, reachedMs: r.propagationMs, error: r.error });
    if (!r.ok) live.failed(`churn/${r.action} ${r.api ?? ""}: ${r.error}`);
    const entry = (by[r.action] ??= { n: 0, failed: 0, skipped: 0, apiMsMax: 0, propagation: new Histogram(), propagationMsMax: 0, errors: [] });
    entry.n++;
    if (r.skipped) entry.skipped++;
    if (!r.ok) {
      entry.failed++;
      entry.errors.push(`${new Date().toISOString()} ${r.api ?? ""} ${r.error}`);
      if (entry.errors.length > 4) entry.errors.shift();
    }
    entry.apiMsMax = Math.max(entry.apiMsMax, r.apiMs);
    if (r.propagationMs === undefined) return;
    entry.propagation.add(r.propagationMs);
    entry.propagationMsMax = Math.max(entry.propagationMsMax, r.propagationMs);
  };
  const summary = () => Object.fromEntries(Object.entries(by).map(([action, { propagation, ...entry }]) =>
    [action, { ...entry, errors: [...entry.errors], propagationMsP50: propagation.percentile(50) }]));
  flux.report = summary;
  const keyOf = (api: EstateApi, environment = "dev") => state.keys[api.productId!]?.[environment]?.primaryKey ?? "";
  const pick = (profile: string, predicate: (a: EstateApi) => boolean = () => true) => {
    const candidates = state.apis.filter((a) => a.profile === profile && !a.gone && a.productId && predicate(a));
    return candidates[Math.floor(Math.random() * candidates.length)];
  };
  /** What a product holds, less what was retired and what an earlier driver made and forgot: the portal refuses a list with one that is gone. */
  const members = (product: State["products"][number]) => { const known = new Set(state.apis.filter((a) => !a.gone).map((a) => a.id)); return product.apis.filter((id) => known.has(id)); };
  /** The APIs this churn, or one before it, published. */
  const added = () => state.apis.filter((a) => a.index === -1 && !a.gone);
  const gw = (api: EstateApi, path: string, environment = "dev", gateway = environment === "dev" ? devGateway() : `${GATEWAY_BASE}/${environment}`) =>
    call(`${gateway}${api.basePath}${path}`, {
      headers: { [KEY_HEADER]: keyOf(api, environment), "x-rw-id": `churn-${Date.now()}-${Math.random()}` },
    });

  /** The API's own kind of request (a SOAP envelope, a JSON-RPC call, a stream), from its profile. */
  const speak = async (api: EstateApi, environment = "dev") => {
    const c = PROFILES.find((p) => p.name === api.profile)!.call(`churn-${Date.now()}-${Math.random()}`, creds(), api.units);
    const response = await call(`${environment === "dev" ? devGateway() : `${GATEWAY_BASE}/${environment}`}${api.basePath}${c.path}`, {
      method: c.method,
      body: c.body as string | undefined,
      headers: { [KEY_HEADER]: keyOf(api, environment), ...c.headers },
    });
    // Read to the end, so a stream's answer is judged whole and its connection returned.
    const body = await response.text();
    return new Response(body, { status: response.status, headers: response.headers });
  };
  const anyOf = (...profiles: string[]) => pick(profiles[Math.floor(Math.random() * profiles.length)]!) ?? pick(profiles[0]!)!;

  // A driver that ended in the middle of an exchange never wrote down what became of it.
  for (const api of state.apis.filter((a) => a.profile === "combo" && !a.gone)) {
    try {
      const options = optionsIn(await unitsAt(publisher, api.id));
      if (options) { api.units = options; delete api.unsettled; } else api.unsettled = true;
    } catch {
      api.unsettled = true;
    }
  }
  saveState(state);

  // Salted per run: an unsalted counter restarts at 1 in every run, so round 4 sent rw-0948 the
  // exact spec round 3 had released as its r2, the control plane rightly answered with that r2, and
  // the operation "served before its release" had been served since round 3 (2026-12-08).
  const salt = Date.now().toString(36);
  let n = 0;
  const hands = new Hands();
  /** Set while an action is done at the screens. */
  let hand = false;
  /** An API's own units as the workspace holds them, whole. */
  const whole = async (api: EstateApi) => (await publisher.get<{ settings: { policy: Record<string, unknown> } }>(`/api/resources/${api.id}/editor?environment=dev`)).settings.policy;
  const liveRev = async (api: EstateApi) => (await publisher.get<{ live: Record<string, number> }>(`/api/resources/${api.id}/revisions`)).live.dev!;
  const actions: Record<string, () => Promise<Omit<ActionResult, "action" | "ok" | "apiMs"> & { apiMs: number }>> = {
    async policy() {
      const api = anyOf("rest-plain", "soap-plain", "sse", "rest-ndjson", "mcp-passthrough");
      const marker = `churn-${salt}-${++n}`;
      flux.enter(api.id);
      try {
        const t0 = Date.now();
        // One unit the API does not have for itself, each wide enough to change no answer.
        const own = PROFILES.find((p) => p.name === api.profile)!.policy(context(state, "dev"));
        const extras: Array<[string, unknown]> = ([
          ["rateLimit", { calls: 1_000_000, periodSec: 60, per: "instance", by: "subscription", scope: "route", emitHeaders: true }],
          ["concurrency", { maxInFlight: 500, per: "instance", retryAfterSec: 1 }],
          ["ipAllow", ["0.0.0.0/0"]],
          ["circuitBreaker", { failures: 50, windowSec: 30, openSec: 5, halfOpenProbes: 1 }],
        ] as Array<[string, unknown]>).filter(([unit]) => !(unit in own));
        const [unit, value] = extras[n % extras.length]!;
        const before = hand ? await whole(api) : {};
        const added = { [unit]: value, "headers.response": { set: { "x-rw-churn": marker } } };
        if (hand) await hands.policy(publisher, api.id, { ...before, ...added }); else await setUnits(publisher, api.id, "dev", added);
        const apiMs = Date.now() - t0;
        const propagationMs = await propagated(`header ${marker} on ${api.name}`, () => speak(api), (r) => r.headers.get("x-rw-churn") === marker);
        if (hand) await hands.policy(publisher, api.id, Object.fromEntries(Object.entries(before).filter(([name]) => name !== unit && name !== "headers.response")));
        else for (const name of [unit, "headers.response"]) await publisher.del(`/api/resources/${api.id}/policy/units/${encodeURIComponent(name)}?environment=dev`);
        await propagated(`${unit} and the header removed from ${api.name}`, () => speak(api), (r) => r.status < 300 && !r.headers.has("x-rw-churn"));
        return { api: api.name, apiMs, propagationMs };
      } finally {
        flux.leave(api.id);
      }
    },
    async revision() {
      const api = pick("rest-plain")!;
      flux.enter(api.id);
      try {
        const t0 = Date.now();
        const spec = restSpec("Real-world enterprise REST", api.operations) as { paths: Record<string, unknown> };
        const path = `/fast/churn-${salt}-${++n}`;
        spec.paths[path] = { get: { operationId: `churn${n}`, responses: { "200": { description: "OK" } } } };
        // The workspace saves and releases at once; the API has a step between the two.
        const rev = hand ? 0 : (await publisher.post<{ rev: number }>(`/api/resources/${api.id}/revisions`, { spec })).rev;
        // Not yet released: the new operation must not be served.
        const before = await gw(api, path);
        await before.arrayBuffer();
        if (hand) await hands.definition(publisher, api.id, spec); else await release(publisher, api.id, rev, "dev");
        api.released.dev = rev || await liveRev(api);
        const apiMs = Date.now() - t0;
        if (before.status === 200) throw new Error(`r${api.released.dev}'s operation was served before its release`);
        const propagationMs = await propagated(`r${api.released.dev} of ${api.name}`, () => gw(api, path), (r) => r.status === 200);
        return { api: api.name, apiMs, propagationMs };
      } finally {
        flux.leave(api.id);
      }
    },
    async backend() {
      // By hand one that has one backend: the first field is then all there is to change.
      const api = hand ? anyOf("soap-plain", "mcp-passthrough", "sse-llm") : anyOf("rest-roundrobin", "soap-plain", "mcp-passthrough", "sse-llm");
      const profile = PROFILES.find((p) => p.name === api.profile)!;
      // The same behaviour on the other origin: a SOAP or MCP binding carries the origin's path.
      const suffix = api.kind === "soap" ? "/soap" : api.profile === "mcp-passthrough" ? "/mcp" : "";
      flux.enter(api.id);
      try {
        const t0 = Date.now();
        const bind = async (binding: Record<string, unknown>) => {
          const there = placed(api.name, profile, binding), url = (there as { urls?: string[] }).urls?.[0];
          if (hand && url) return void await hands.backend(publisher, api.id, url);
          await publisher.put(`/api/resources/${api.id}/binding`, { environment: "dev", ...there });
          await publisher.post(`/api/resources/${api.id}/releases`, { revision: api.released.dev, environment: "dev" }).catch(() => {});
        };
        await bind({ urls: [`${ORIGIN_B}${suffix}`] });
        const apiMs = Date.now() - t0;
        const propagationMs = await propagated(`${api.name} moved to b`, () => speak(api), (r) => r.status < 300 && r.headers.get("x-rw-origin") === "rw-origin-b", 8);
        await bind(profile.binding(context(state, "dev")));
        const back = profile.name === "rest-roundrobin" ? () => true : (r: Response) => r.headers.get("x-rw-origin") !== "rw-origin-b";
        await propagated(`${api.name} restored`, () => speak(api), back, profile.name === "rest-roundrobin" ? 1 : 4);
        return { api: api.name, apiMs, propagationMs };
      } finally {
        flux.leave(api.id);
      }
    },
    async publish() {
      if (added().length >= 20) return { apiMs: 0, skipped: true };
      const profile = PROFILES.find((p) => p.name === ["rest-plain", "rest-plain", "rest-validate", "rest-breaker-pool"][n % 4])!;
      const product = state.products.find((p) => state.keys[p.id]?.dev && state.apis.some((a) => !a.gone && a.productId === p.id && a.profile === profile.name));
      if (!product) return { apiMs: 0, skipped: true };
      const t0 = Date.now();
      const api = await publishOne(publisher, state, { index: -1, name: `rw-${salt}${++n}-${profile.name}`, profile, domain: DOMAINS[n % DOMAINS.length]!, operations: 14 });
      // Written down before anything else can fail: one that never arrives is still there to be retired.
      state.apis.push(api);
      saveState(state);
      product.apis = [...new Set([...members(product), api.id])];
      await publisher.put(`/api/products/${product.id}/members`, { resourceIds: product.apis });
      api.productId = product.id;
      const apiMs = Date.now() - t0;
      saveState(state);
      const propagationMs = await propagated(`${api.name} served`, () => speak(api), (r) => r.status < 300 || r.status === 400, 8);
      refresh();
      return { api: api.name, apiMs, propagationMs };
    },
    async outage() {
      const api = pick("rest-breaker-pool");
      if (!api) return { apiMs: 0, skipped: true };
      const t0 = Date.now();
      const [down, name] = ++n % 2 ? [ORIGIN_A, "rw-origin-a"] : [ORIGIN_B, "rw-origin-b"];
      for (const origin of [down, ...ORIGIN_PEERS.map((peer) => `${peer}/${name.slice(-1)}`)]) {
        await (await call(`${origin}/__outage?sec=20`)).arrayBuffer();
      }
      const apiMs = Date.now() - t0;
      const propagationMs = await propagated(`${api.name} without ${name}`, () => speak(api), (r) => r.status === 200 && r.headers.get("x-rw-origin") !== name, 8);
      await Bun.sleep(Math.max(0, 20_000 - (Date.now() - t0)));
      await propagated(`${name} used again by ${api.name}`, () => speak(api), (r) => r.status === 200 && r.headers.get("x-rw-origin") === name, 1);
      return { api: api.name, apiMs, propagationMs };
    },
    async promote() {
      const api = pick("rest-plain", (a) => !a.released.prod);
      if (!api) return { apiMs: 0, skipped: true };
      const profile = PROFILES.find((p) => p.name === api.profile)!;
      const t0 = Date.now();
      let propagationMs = 0;
      // Subscribing waits for the approval and for the environment's fleet to carry the key, which
      // is propagation rather than an API call's latency; round 1 folded it into apiMs (39 s).
      let subscribeMs = 0;
      for (const environment of ENVIRONMENTS.slice(1)) {
        await publisher.put(`/api/resources/${api.id}/routes`, { environment, host: "*", basePath: api.basePath });
        await publisher.put(`/api/resources/${api.id}/binding`, { environment, ...placed(api.name, profile, profile.binding(context(state, environment))) });
        await setUnits(publisher, api.id, environment, { "auth.subscriptionKey": { in: "header", name: KEY_HEADER }, ...profile.policy(context(state, environment)) });
        await release(publisher, api.id, api.released.dev!, environment);
        api.released[environment] = api.released.dev!;
        if (!state.keys[api.productId!]?.[environment]) {
          const s0 = Date.now();
          state.keys[api.productId!] = { ...state.keys[api.productId!], [environment]: await subscribeOne(publisher, consumer, api.productId!, environment) };
          subscribeMs += Date.now() - s0;
        }
        propagationMs += await propagated(`${api.name} in ${environment}`, () => gw(api, "/fast", environment), (r) => r.status === 200);
      }
      saveState(state);
      return { api: api.name, apiMs: Date.now() - t0 - propagationMs - subscribeMs, propagationMs: propagationMs + subscribeMs };
    },
    async version() {
      if (added().length >= 20) return { apiMs: 0, skipped: true };
      // Not a v2, and not a v1 that already has one: the control plane refuses a second v2 (409).
      const versioned = new Set(state.apis.filter((a) => a.name.endsWith("-v2")).map((a) => a.name.slice(0, -3)));
      const api = pick("rest-plain", (a) => !a.name.endsWith("-v2") && !versioned.has(a.name));
      if (!api) return { apiMs: 0, skipped: true };
      const profile = PROFILES.find((p) => p.name === api.profile)!;
      // One that a driver made and did not live to write down: nobody would ever retire it, and a second v2 is refused.
      const { versions } = await publisher.get<{ versions: Array<{ id: string; apiVersion: string }> }>(`/api/resources/${api.id}`);
      const left = versions.find((v) => v.id !== api.id && v.apiVersion === "v2");
      if (left) {
        await publisher.request("DELETE", `/api/resources/${left.id}/releases?environment=dev`);
        for (const until = Date.now() + 60_000; ; await Bun.sleep(2000)) {
          const deleted = await publisher.request("DELETE", `/api/resources/${left.id}`);
          if (deleted.status < 300 || deleted.status === 404) break;
          if (Date.now() > until) throw new Error(`DELETE the v2 left of ${api.name} → ${deleted.status} ${deleted.text.slice(0, 200)}`);
        }
      }
      const t0 = Date.now();
      const v2 = await publisher.post<{ id: string }>(`/api/resources/${api.id}/versions`, { apiVersion: "v2", createRoutes: true, copyPolicyFrom: "dev" });
      await publisher.put(`/api/resources/${v2.id}/binding`, { environment: "dev", ...placed(`${api.name}-v2`, profile, profile.binding(context(state, "dev"))) });
      await release(publisher, v2.id, 1, "dev");
      const product = state.products.find((p) => p.id === api.productId)!;
      product.apis = [...members(product), v2.id];
      await publisher.put(`/api/products/${product.id}/members`, { resourceIds: product.apis });
      const routes = await publisher.get<{ items: Array<{ environment: string; basePath: string }> }>(`/api/resources/${v2.id}/routes`);
      const basePath = routes.items.find((r) => r.environment === "dev")!.basePath;
      const sunset = new Date(Date.now() + 90 * 86_400_000).toISOString();
      const current = await publisher.request("GET", `/api/resources/${api.id}`);
      await publisher.ok("PATCH", `/api/resources/${api.id}`, { lifecycle: "deprecated", sunsetAt: sunset }, [200], { "if-match": current.headers.get("etag") ?? "" });
      const apiMs = Date.now() - t0;
      const v2Api: EstateApi = { ...api, index: -1, id: v2.id, name: `${api.name}-v2`, basePath, released: { dev: 1 } };
      state.apis.push(v2Api);
      saveState(state);
      const propagationMs = await propagated(`${v2Api.name} served, v1 deprecated`, async () => {
        // Both of one gateway, then both of the next. Taking turns per call asked v2 of one gateway only, and a v1
        // that an earlier, since retired v2 had deprecated vouched for the other before it had polled (2026-12-26).
        const gateway = devGateway();
        const [a, b] = await Promise.all([gw(v2Api, "/fast", "dev", gateway), gw(api, "/fast", "dev", gateway)]);
        await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
        return new Response(null, { status: a.status === 200 && b.headers.get("deprecation") === "true" ? 200 : 503 });
      }, (r) => r.status === 200);
      refresh();
      return { api: api.name, apiMs, propagationMs };
    },
    async rotate() {
      // Not the ones the edge cases count calls and answers of.
      const quiet = new Set(state.apis.filter((a) => PROFILES.find((p) => p.name === a.profile)?.edgeOnly).map((a) => a.productId));
      const products = state.products.filter((p) => !quiet.has(p.id));
      const product = products[Math.floor(Math.random() * products.length)]!;
      const keys = state.keys[product.id]?.dev;
      // The probe sends the key in its header: an API that reads it elsewhere refuses the new one too, for ever (2026-12-30).
      const elsewhere = (a: EstateApi) => a.units?.some((unit) => /^auth\.subscriptionKey:(query|bearer)$/.test(unit));
      const api = state.apis.find((a) => a.productId === product.id && !a.gone && a.profile !== "rest-dead" && !elsewhere(a));
      if (!keys || !api) return { apiMs: 0 };
      const members = state.apis.filter((a) => a.productId === product.id);
      for (const m of members) flux.enter(m.id);
      try {
        const t0 = Date.now();
        const old = keys.primaryKey;
        const shown = hand ? await hands.key(consumer, keys.subscriptionId, true) : undefined;
        const rotated = hand ? { primaryKey: shown!, secondaryKey: keys.secondaryKey } : await consumer.post<{ primaryKey: string; secondaryKey: string }>(`/api/subscriptions/${keys.subscriptionId}/rotate`, { which: "primary" });
        const fresh = rotated.primaryKey ?? (await consumer.post<{ primaryKey: string }>(`/api/subscriptions/${keys.subscriptionId}/reveal`)).primaryKey;
        state.keys[product.id]!.dev = { ...keys, primaryKey: fresh, secondaryKey: rotated.secondaryKey ?? keys.secondaryKey };
        saveState(state);
        const apiMs = Date.now() - t0;
        const probe = (gateway: string, key: string) => call(`${gateway}${api.basePath}`, { headers: { [KEY_HEADER]: key } });
        // Judged on the subscription-key verdict alone: an API that also wants a bearer token or a
        // password answers the fresh key 401 too, for the credential the probe does not carry, and
        // round 3 waited out a rotation that had propagated (rw-rest-introspection, 2026-12-08).
        const keyRefused = async (r: Response) => r.status === 401 && /subscription key/i.test(await r.text());
        const propagationMs = await propagated(`rotation on ${product.name}`, async () => {
          const gateway = devGateway();
          const [o, f] = await Promise.all([probe(gateway, old), probe(gateway, fresh)]);
          const [oldRefused, freshRefused] = await Promise.all([keyRefused(o), keyRefused(f)]);
          return new Response(null, { status: oldRefused && !freshRefused ? 200 : 503 });
        }, (r) => r.status === 200);
        return { api: product.name, apiMs, propagationMs };
      } finally {
        for (const m of members) flux.leave(m.id);
      }
    },
    async retire() {
      // What `publish` and `version` added, of any kind, so an endless run keeps its size; else down to a few.
      const extra = added();
      const live = state.apis.filter((a) => a.profile === "rest-plain" && !a.gone && a.productId);
      const api = extra[Math.floor(Math.random() * extra.length)] ?? (live.length > 5 ? pick("rest-plain") : undefined);
      if (!api) return { apiMs: 0, skipped: true };
      api.gone = true;
      refresh();
      await Bun.sleep(2000);
      const t0 = Date.now();
      for (const environment of Object.keys(api.released).reverse()) await publisher.request("DELETE", `/api/resources/${api.id}/releases?environment=${environment}`);
      const apiMs = Date.now() - t0;
      const propagationMs = await propagated(`${api.name} withdrawn`, () => gw(api, "/fast"), (r) => r.status === 404);
      const deleted = await publisher.request("DELETE", `/api/resources/${api.id}`);
      if (deleted.status >= 300) throw new Error(`DELETE ${api.name} → ${deleted.status} ${deleted.text.slice(0, 200)}`);
      state.apis = state.apis.filter((a) => a !== api);
      for (const p of state.products) p.apis = p.apis.filter((id) => id !== api.id);
      saveState(state);
      return { api: api.name, apiMs, propagationMs };
    },
    async soap() {
      const api = pick("soap-plain")!;
      const operation = `Churn${salt}${++n}`;
      flux.enter(api.id);
      try {
        const t0 = Date.now();
        const document = wsdl(api.operations, `${ORIGIN_A}/soap`, [operation]);
        const made = hand ? 0 : (await publisher.post<{ rev: number }>(`/api/resources/${api.id}/revisions`, { spec: document })).rev;
        const invoke = () =>
          call(`${devGateway()}${api.basePath}`, {
            method: "POST",
            headers: { [KEY_HEADER]: keyOf(api), "content-type": "text/xml; charset=utf-8", soapaction: `"${SOAP_NS}:${operation}"` },
            body: soapRequest(operation, "<m:value>churn</m:value>"),
          });
        const before = await invoke();
        await before.arrayBuffer();
        if (hand) await hands.definition(publisher, api.id, document); else await release(publisher, api.id, made, "dev");
        api.released.dev = made || await liveRev(api);
        const apiMs = Date.now() - t0;
        if (before.status === 200) throw new Error(`${operation} answered 200 before r${api.released.dev} was released`);
        const propagationMs = await propagated(`${operation} on ${api.name}`, invoke, (r, body) => r.status === 200 && body.includes(`${operation}Response`));
        return { api: api.name, apiMs, propagationMs };
      } finally {
        flux.leave(api.id);
      }
    },
    async mcp() {
      const api = pick("mcp-from-rest");
      if (!api) return { apiMs: 0, skipped: true };
      const server = await publisher.get<{ generatedFrom?: { resourceId: string } }>(`/api/resources/${api.id}`);
      const restId = server.generatedFrom?.resourceId;
      if (!restId) throw new Error(`${api.name} does not say which REST API it was generated from`);
      const param = `churn${salt}${++n}`;
      flux.enter(api.id);
      try {
        const t0 = Date.now();
        const spec = restSpec("Real-world items REST", 14) as { paths: Record<string, { get?: { parameters: unknown[] } }> };
        spec.paths["/items/{id}"]!.get!.parameters.push({ name: param, in: "query", required: false, schema: { type: "string" } });
        await publisher.post(`/api/resources/${restId}/revisions`, { spec });
        const regenerated = await publisher.post<{ rev: number; unchanged?: boolean }>(`/api/resources/${api.id}/regenerate`);
        if (regenerated.unchanged) throw new Error(`regenerating ${api.name} after a new parameter changed nothing`);
        const toolsList = () =>
          call(`${devGateway()}${api.basePath}`, {
            method: "POST",
            headers: { [KEY_HEADER]: keyOf(api), "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          });
        const before = await (await toolsList()).text();
        await release(publisher, api.id, regenerated.rev, "dev");
        api.released.dev = regenerated.rev;
        const apiMs = Date.now() - t0;
        if (before.includes(param)) throw new Error(`tools/list offered ${param} before r${regenerated.rev} was released`);
        const propagationMs = await propagated(`${param} in ${api.name}'s tools`, toolsList, (r, body) => r.status === 200 && body.includes(param));
        return { api: api.name, apiMs, propagationMs };
      } finally {
        flux.leave(api.id);
      }
    },
    async rollback() {
      const api = pick("rest-plain")!;
      flux.enter(api.id);
      try {
        const t0 = Date.now();
        const before = api.released.dev!;
        const path = `/fast/rollback-${salt}-${++n}`;
        const spec = restSpec("Real-world enterprise REST", api.operations) as { paths: Record<string, unknown> };
        spec.paths[path] = { get: { operationId: `rollback${n}`, responses: { "200": { description: "OK" } } } };
        const revision = await publisher.post<{ rev: number }>(`/api/resources/${api.id}/revisions`, { spec });
        await release(publisher, api.id, revision.rev, "dev");
        await propagated(`r${revision.rev} of ${api.name}`, () => gw(api, path), (r) => r.status === 200);
        if (hand) await hands.rollback(publisher, api.id, before); else await release(publisher, api.id, before, "dev");
        const apiMs = Date.now() - t0;
        const propagationMs = await propagated(`${api.name} back at r${before}`, () => gw(api, path), (r) => r.status === 404);
        await propagated(`${api.name} served at r${before}`, () => gw(api, "/fast"), (r) => r.status === 200);
        return { api: api.name, apiMs, propagationMs };
      } finally {
        flux.leave(api.id);
      }
    },
    async mix() {
      // One left half-way first: the portal was stopped during an exchange, and its API asked for a token nobody sent (2026-12-27).
      const api = pick("combo", (a) => a.unsettled === true) ?? pick("combo");
      if (!api) return { apiMs: 0, skipped: true };
      const marker = `mix-${salt}-${++n}`;
      const old = api.units ?? [];
      // The marker's own option is always among them, so the new set can be told from the old.
      const next = anyOptions(4 + Math.floor(Math.random() * 12));
      const usual = policyOf(next), policy = { ...usual, "headers.response": { set: { ...(usual["headers.response"] as { set: Record<string, string> }).set, "x-rw-mix": marker } } };
      flux.enter(api.id);
      // Until every gateway has the change, a call may only count on what is in both.
      api.units = old.filter((unit) => next.includes(unit));
      api.unsettled = true;
      saveState(state);
      try {
        const t0 = Date.now();
        // From what the portal has, not from what the last exchange meant it to have.
        if (hand) await hands.policy(publisher, api.id, policy); else await replaceUnits(publisher, api.id, policy);
        const apiMs = Date.now() - t0;
        const profile = PROFILES.find((p) => p.name === "combo")!;
        const probe = () => {
          for (;;) {
            const c = profile.call(`${marker}-${Math.random()}`, creds(), next);
            if (c.expect.seen && c.method === "GET" && !c.again) return call(`${devGateway()}${api.basePath}${c.path}`, { headers: { [KEY_HEADER]: keyOf(api), ...c.headers } });
          }
        };
        const propagationMs = await propagated(`${next.join(",")} on ${api.name}`, probe, (r) => r.status === 200 && r.headers.get("x-rw-mix") === marker);
        api.units = next;
        delete api.unsettled;
        saveState(state);
        return { api: api.name, apiMs, propagationMs };
      } finally {
        flux.leave(api.id);
      }
    },
    async revoke() {
      const api = pick(++n % 2 ? "ws" : "stream") ?? pick("sse")!;
      const t0 = Date.now();
      const { subscriptionId, primaryKey: key } = await subscribeOne(publisher, partner, api.productId!, "dev", "rw_partner");
      const apiMs = Date.now() - t0;
      const path = api.profile === "ws" ? "/ws" : "/sse?events=1&gap=1";
      const probe = () => call(`${devGateway()}${api.basePath}${path}`, { headers: { [KEY_HEADER]: key } });
      await propagated(`the second subscription to ${api.name}`, probe, (r) => r.status !== 401 && r.status !== 403);
      // One open at each gateway, which the revocation has to end.
      const open = await Promise.all(GATEWAYS.map(async (gateway) => {
        if (api.profile === "ws") { const socket = await openSocket(`${gateway}${api.basePath}/ws`, key); return async () => (await socket.ended(1))?.code === 1008; }
        const url = new URL(gateway);
        const wire = await Wire.open({ host: url.hostname, port: Number(url.port || 443) });
        wire.send(request("GET", `${url.pathname.replace(/\/$/, "")}${api.basePath}/sse?events=1500&gap=100`, [["Host", url.host], [KEY_HEADER, key], ["Accept", "text/event-stream"]]));
        const started = Date.now();
        const all = wire.next({ timeoutMs: 170_000 }).then(() => Date.now() - started, () => 170_000);
        return async () => { const ms = await Promise.race([all, Bun.sleep(1)]); return typeof ms === "number" && ms < 140_000; };
      }));
      if (hand) await hands.withdraw(partner, subscriptionId, "RW Partner"); else await partner.del(`/api/subscriptions/${subscriptionId}`);
      const propagationMs = await propagated(`the revocation on ${api.name}`, probe, (r) => r.status === 401);
      for (const until = Date.now() + 30_000; ; await Bun.sleep(500)) {
        if ((await Promise.all(open.map((ended) => ended()))).every(Boolean)) break;
        if (Date.now() > until) throw new Error(`a ${api.profile === "ws" ? "WebSocket" : "stream"} on ${api.name} outlived its subscription by 30 s`);
      }
      return { api: api.name, apiMs, propagationMs };
    },
    async credential() {
      const api = pick("rest-backend-key")!;
      const secret = `${process.env.RW_BACKEND_KEY ?? "rw-backend-secret"}-${salt}-${++n}`;
      const t0 = Date.now();
      const id = state.credentials["dev:rw-backend"];
      if (!id) throw new Error("the state file does not say which credential rw-backend is");
      if (hand) await hands.renew(publisher, "rw-backend", [[/^New/, secret]]); else await publisher.post(`/api/credentials/${id}/rotate`, { secret });
      const apiMs = Date.now() - t0;
      const propagationMs = await propagated(`the backend key of ${api.name}`, () => gw(api, "/credential"), (r) => r.status === 200 && r.headers.get("x-rw-saw-x-rw-backend-key") === secret);
      return { api: api.name, apiMs, propagationMs };
    },
    async renewcert() {
      const api = pick("rest-backend-mtls")!;
      const { certPem, keyPem, serial } = await mint(PKI, "apim-gateway-client");
      const t0 = Date.now();
      if (hand) await hands.renew(publisher, "rw-backend-client", [[/^Certificate \(PEM\)/, certPem], [/^Private key/, keyPem]]);
      else await publisher.post(`/api/certificates/${state.certificates.dev}/renew`, { certPem, keyPem });
      const apiMs = Date.now() - t0;
      const propagationMs = await propagated(`the renewed certificate at ${api.name}'s backend`, () => gw(api, "/mtls-only"), (r) => r.status === 200 && r.headers.get("x-rw-client-serial")?.toUpperCase() === serial);
      return { api: api.name, apiMs, propagationMs };
    },
    async globalrule() {
      const marker = `global-${salt}-${++n}`;
      const sample = ["rest-plain", "soap-plain", "rest-latency", "mcp-passthrough"].flatMap((profile) => pick(profile) ?? []);
      // In turn a header of every answer, and one of every request, which the backend says back.
      const [unit, name, shown] = n % 2 ? ["headers.response", "x-rw-global", "x-rw-global"] as const : ["headers.request", "x-rw-set-global", "x-rw-saw-x-rw-set-global"] as const;
      const seen = async (what: string, on: boolean, at = sample) => Math.max(...(await Promise.all(at.map((api) => propagated(`${what} on ${api.name}`, () => speak(api), (r) => (r.headers.get(shown) === marker) === on)))));
      const t0 = Date.now();
      if (hand) await hands.addRule(root, unit, name, marker);
      const rule = hand
        ? (await root.get<{ rules: Array<{ id: string; value: unknown }> }>("/api/policy/global?environment=dev")).rules.find((r) => JSON.stringify(r.value).includes(marker))!
        : (await root.post<{ rule: { id: string } }>("/api/policy/global/rules?environment=dev", { unit, value: { set: { [name]: marker } }, confirm: true })).rule;
      const apiMs = Date.now() - t0;
      const address = `/api/policy/global/rules/${rule.id}?environment=dev`;
      try {
        const propagationMs = await seen("the global header", true);
        const turned = (on: boolean) => hand ? hands.turnRule(root, unit, on) : root.put(address, { enabled: on, confirm: true });
        await turned(false);
        await seen("the global header turned off", false);
        await turned(true);
        await seen("the global header turned on again", true);
        const [other, ...rest] = sample;
        const exception = `/api/policy/global/rules/${rule.id}/exceptions/${other!.id}?environment=dev`;
        if (hand) await hands.exceptRule(root, other!.id, unit, true); else await root.put(exception, { kind: "off", reason: "the soak excepts one API", confirm: true });
        await seen("the exception from the global header", false, [other!]);
        await seen("the global header beside an exception", true, rest);
        if (hand) await hands.exceptRule(root, other!.id, unit, false); else await root.del(`${exception}&confirm=1`);
        await seen("the exception withdrawn", true, [other!]);
        if (hand) await hands.removeRule(root, unit);
        return { apiMs, propagationMs };
      } finally {
        await root.request("DELETE", `${address}&confirm=1`);
        await seen("the global header removed", false);
      }
    },
    async exception() {
      // Those of the steady load are renewed here as they come near their end: none may be longer than 30 days.
      for (const other of state.apis.filter((a) => a.profile === "server" && !a.gone)) await except(root, other);
      const api = pick("exception")!;
      const t0 = Date.now();
      // One that an earlier round was stopped before giving back is made first, so that there is one to take away.
      if (!(await exceptionsOf(root, api.id)).length) await except(root, api);
      const there = await exceptionsOf(root, api.id);
      if (hand) for (const _ of there) await hands.endException(root, api.name); else for (const { id } of there) { await root.post(`/api/trust/exceptions/${id}/check`, {}); await root.del(`/api/trust/exceptions/${id}`); }
      const apiMs = Date.now() - t0;
      const propagationMs = await propagated(`the exception withdrawn from ${api.name}`, () => gw(api, "/tls"), (r) => r.status === 502);
      if (hand) { const { mode, pinThumbprint } = relaxed(api)!; await hands.exception(root, api, mode, pinThumbprint); } else await except(root, api);
      await propagated(`the exception for ${api.name}`, () => gw(api, "/tls"), (r) => r.status === 200);
      return { api: api.name, apiMs, propagationMs };
    },
    async refused() {
      const api = pick("rest-plain")!;
      const t0 = Date.now();
      if (hand) { await hands.trespass(partner, api.id); return { api: api.name, apiMs: Date.now() - t0 }; }
      const at = `/api/resources/${api.id}`;
      const unit = (name: string) => `${at}/policy/units/${encodeURIComponent(name)}?environment=dev`;
      /** One operation's own validation, on an API that streams it: `says` is what tells this refusal from any other. */
      const watched = (profile: string, operation: string, value: Record<string, string>) =>
        publisher.request("PUT", `/api/resources/${(pick(profile) ?? api).id}/policy/units/${encodeURIComponent(`operations["${operation}"].validate`)}?environment=dev`, { value });
      const wanted: Array<[what: string, reply: Promise<{ status: number; text: string }>, statuses: number[], says?: string]> = [
        ["a spec that is not one", publisher.request("POST", `${at}/revisions`, { spec: { openapi: "3.0.3", paths: "none" } }), [400, 422]],
        ["a unit nobody knows", publisher.request("PUT", unit("rateLimitt"), { value: { calls: 1 } }), [400, 404]],
        ["a unit out of range", publisher.request("PUT", unit("timeoutMs"), { value: -1 }), [400]],
        ["a write that may be sent twice", publisher.request("PUT", unit("retries"), { value: { attempts: 1, on: ["503"], idempotentOnly: false } }), [400]],
        ["a cache beside a stream", publisher.request("PUT", `/api/resources/${(pick("sse") ?? api).id}/policy/units/cache?environment=dev`, { value: { ttlSec: 5 } }), [400]],
        ["a check of an answer that is a stream", watched("sse", "sse", { response: "blocking" }), [400], "passthrough.sse"],
        ["a check of what a WebSocket is sent", watched("ws", "ws", { request: "blocking" }), [400], "passthrough.websocket"],
        ["a backend on the deny list", publisher.request("PUT", `${at}/binding`, { environment: "dev", urls: ["http://169.254.169.254/latest"] }), [400, 403, 409, 422]],
        ["a backend whose name does not exist", publisher.request("PUT", `${at}/binding`, { environment: "dev", urls: ["http://no-such-host.invalid"] }), [400, 409, 422]],
        ["another application's API", partner.request("PUT", unit("timeoutMs"), { value: 1000 }), [403]],
        ["deleting another application's API", partner.request("DELETE", at), [403]],
        ["global rules without being an administrator", publisher.request("POST", "/api/policy/global/rules?environment=dev", { unit: "timeoutMs", value: 1000 }), [403]],
        ["a change made from an old copy", publisher.request("PATCH", at, { lifecycle: "active" }, { "if-match": '"0-old"' }), [409, 412]],
        ["deleting a certificate in use", publisher.request("DELETE", `/api/certificates/${state.certificates.dev}`), [409]],
        ["a revision that does not exist", publisher.request("POST", `${at}/releases`, { revision: 99_999, environment: "dev" }), [400, 404]],
        ["test before a plan was seen", publisher.request("POST", `${at}/releases`, { revision: api.released.dev, environment: "test" }), [400, 409, 412, 428]],
      ];
      for (const [what, reply, statuses, says] of wanted) {
        const { status, text } = await reply;
        if (!statuses.includes(status)) throw new Error(`${what} was answered ${status}, expected ${statuses.join(" or ")}: ${text.slice(0, 160)}`);
        if (says && !text.includes(says)) throw new Error(`${what} was refused for something else: ${text.slice(0, 160)}`);
      }
      const after = await speak(api);
      if (after.status !== 200) throw new Error(`${api.name} answers ${after.status} after changes that were refused`);
      return { api: api.name, apiMs: Date.now() - t0 };
    },
    async reads() {
      const api = pick("rest-plain")!;
      const t0 = Date.now();
      if (hand) { const opened = await hands.everyScreen(publisher, root, api.id); return { apiMs: Math.round((Date.now() - t0) / opened), api: `${opened} screens` }; }
      let slowest = 0;
      for (const path of ["/api/dashboard", "/api/resources?limit=100", `/api/resources/${api.id}`, `/api/resources/${api.id}/revisions`, `/api/resources/${api.id}/policy/effective?environment=dev`, "/api/catalog?q=rw", "/api/catalog/facets",
        "/api/products", "/api/subscriptions", "/api/gateways", "/api/gateway-settings", "/api/targets/dev/health", "/api/telemetry/resources?environment=dev", "/api/telemetry/consumers?environment=dev", "/api/telemetry/instances?environment=dev",
        "/api/operations", "/api/audit", "/api/logs?environment=dev&limit=20", "/api/notifications", "/api/certificates", "/api/trust/anchors?environment=dev", "/api/health/uptime", "/api/policy/global?environment=dev"]) {
        const reply = await root.request("GET", path);
        if (reply.status !== 200) throw new Error(`GET ${path} → ${reply.status} ${reply.text.slice(0, 160)}`);
        slowest = Math.max(slowest, reply.ms);
      }
      // The fifteen minutes that ended five minutes ago: every call the driver made has to have been counted.
      const to = Math.floor(Date.now() / 60_000) - 5;
      const from = to - 15;
      if (minutes.has(from - 1)) {
        const summary = await root.get<{ series: Array<{ windowStart: string; requests: number }> }>("/api/telemetry/summary?environment=dev&sinceMin=60");
        const counted = summary.series.filter((w) => { const m = Date.parse(w.windowStart) / 60_000; return m >= from && m < to; }).reduce((sum, w) => sum + w.requests, 0);
        let sent = 0;
        for (let m = from; m < to; m++) sent += minutes.get(m) ?? 0;
        if (counted < sent * 0.97) throw new Error(`the portal counted ${counted} calls in fifteen minutes in which the driver alone made ${sent}`);
      }
      return { apiMs: Math.round(slowest), api: `${Date.now() - t0} ms in all` };
    },
    async settings() {
      const api = pick("rest-plain")!;
      const t0 = Date.now();
      const timing = (on: boolean) => hand ? hands.serverTiming(root, on) : root.patch("/api/gateway-settings", { scope: "environment", scopeId: "dev", values: { serverTiming: on } });
      await timing(true);
      const apiMs = Date.now() - t0;
      try {
        const propagationMs = await propagated("Server-Timing on", () => gw(api, "/fast"), (r) => r.headers.has("server-timing"));
        return { api: api.name, apiMs, propagationMs };
      } finally {
        await timing(false);
      }
    },
  };

  const both = manage({ state, publisher, partner, consumer, root, hands, salt, propagated, pick,
    reach: (path, key, environment = "dev") => call(`${environment === "dev" ? devGateway() : `${GATEWAY_BASE}/${environment}`}${path}`, { headers: key ? { [KEY_HEADER]: key } : {} }) });
  /** The routes that were used and answered well since the action began, and those a browser asked for. */
  const used = { api: new Set<string>(), screen: new Set<string>() };
  const heard = (way: "api" | "screen") => (method: string, path: string, status: number) => { if (status < 400) used[way].add(routeOf(method, path) ?? `${method} ${path}`); };
  Client.sent = heard("api");
  hands.screens.sent = heard("screen");

  // As many retired as added: with one fewer, twenty extra APIs were soon reached and `version` never ran again.
  const order = (process.env.RW_CHURN_ACTIONS ?? ORDER).split(",").filter((name) => BROWSER || !name.startsWith("screen:"));
  let i = 0;
  while (!stop.stopped) {
    const action = order[i++ % order.length]!;
    const t0 = Date.now();
    live.begins(action);
    const name = action.replace(/^screen:/, "");
    hand = name !== action;
    hands.action = name;
    used.api.clear();
    used.screen.clear();
    try {
      const outcome = await (both[name] ? both[name](hand) : actions[name]!());
      // Done another way than features.ts says is not done: a feature nobody tries any more would otherwise go unnoticed.
      const way = hand ? "screen" : "api";
      const unused = outcome.skipped ? [] : FEATURES.filter((f) => f[way] === name && !used[way].has(f.route) && !(hand && f.since && before(hands.screens.release, f.since)));
      if (unused.length) throw new Error(`done without ${unused.map((f) => f.route).join(", ")}`);
      const strange = [...used.screen].filter((route) => { const f = FEATURES.find((f) => f.route === route); return !f || (typeof f.screen !== "string" && !f.sometimes); });
      if (strange.length) throw new Error(`a screen uses ${strange.join(", ")}, which features.ts says none does`);
      note({ action, ok: true, ...outcome });
    } catch (err) {
      const was = planned("portal", t0) ?? GATEWAYS.map((gateway) => planned(gateway, t0)).find(Boolean);
      note({ action, ok: Boolean(was), skipped: Boolean(was), apiMs: Date.now() - t0, error: (err as Error).message.slice(0, 400) });
    }
    // A browser of its own for each: one that runs for weeks only grows.
    if (hand) await hands.screens.close()?.catch(() => {});
    const wait = INTERVAL - (Date.now() - t0);
    if (wait > 0) await Bun.sleep(wait);
  }
  await hands.screens.close();
  void PUBLISHER_APP;
  return summary();
}
