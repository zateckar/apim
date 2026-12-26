/**
 * The kinds of API the numbered estate does not hold: awkward backends, encodings, credentials for backends, A2A, Kafka,
 * every pair of policies under traffic, and the APIs only the edge cases (edge.ts) call because their limits are tight
 * or their protocol is not plain HTTP. `estate.ts edge` publishes them beside the 1310, as rw-x-<profile>-<i>.
 *
 * Imported for its effect: it adds itself to PROFILES, with a count of 0, so the numbered names stay what they are.
 */
import { ENCODINGS, MORE_PORT, RAW, RAW_PORT, type RawKind } from "./origin-more.ts";
import { faultFor, fraction, SOAP_NS } from "./origin.ts";
import {
  get, heavy, ISSUE, ITEM_IN, ITEM_OUT, ORIGIN_A, ORIGIN_A_TLS, ORIGIN_B, ORIGIN_HEADER, pool, PROFILES, PUBLISHER_APP, restSpec, routed, soapRequest, strip,
  url, wsdl, type Call, type Credentials, type Expect, type Profile,
} from "./profiles.ts";
import { cover, NAMES, UNITS } from "./units.ts";

const host = new URL(ORIGIN_A).hostname;
export const ORIGIN_RAW = process.env.RW_ORIGIN_RAW ?? `http://${host}:${RAW_PORT}`;
export const ORIGIN_MORE = process.env.RW_ORIGIN_MORE ?? `http://${host}:${MORE_PORT}`;
/** The TLS front's other listeners: origin-tls-nginx.conf. */
const tlsAt = (port: number) => ORIGIN_A_TLS.replace(/:\d+$/, `:${port}`);

// ------------------------------------------------------------------------------------------- spec

const json = (schema: unknown) => ({ "application/json": { schema } });
const any = { description: "whatever the backend says" };
const strings = (...names: string[]) => names.map((name) => ({ name, in: "query", required: false, schema: { type: "string" } }));
const inPath = (name: string, schema: unknown = { type: "string" }) => ({ name, in: "path", required: true, schema });
const thing = (method: string, body = false) => ({
  operationId: `${method}Thing`,
  parameters: [
    inPath("id", { type: "integer", minimum: 1 }),
    { name: "n", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100 } },
    { name: "color", in: "query", required: false, schema: { type: "string", enum: ["red", "green"] } },
  ],
  ...(body ? { requestBody: { required: true, content: json(ITEM_IN) } } : {}),
  responses: { "200": { description: "OK", content: json({ type: "object", required: ["method"] }) } },
});
const mirror = { parameters: strings("rid", "q"), responses: { "200": { description: "OK", content: json({ type: "object", required: ["headers"] }) } } };

const edgeSpec = () => {
  const spec = restSpec("Real-world edge cases", 0) as { paths: Record<string, Record<string, Record<string, unknown>>> };
  const { "/items/{id}": item, ...paths } = spec.paths;
  for (const path of ["/fast", "/latency", "/flaky", "/sse", "/ndjson"]) (paths[path]!.get!.parameters as unknown[]).push(...strings("rid"));
  Object.assign(paths, {
    "/items/{id}": { get: { ...item!.get, parameters: [inPath("id", { type: "integer", minimum: 1 }), ...strings("verbose", "rid")] } },
    "/things/{id}": { get: thing("get"), head: thing("head"), delete: thing("delete"), put: thing("put", true), patch: thing("patch", true) },
    "/mirror": { get: { operationId: "mirror", ...mirror } },
    "/files": {
      post: {
        operationId: "files",
        ...mirror,
        requestBody: {
          required: true,
          content: {
            "application/octet-stream": { schema: { type: "string", format: "binary" } },
            "text/plain": { schema: { type: "string" } },
            "application/x-www-form-urlencoded": { schema: { type: "object" } },
            "multipart/form-data": { schema: { type: "object" } },
          },
        },
      },
    },
    "/status/{code}": { get: { operationId: "status", parameters: [inPath("code")], responses: { default: any } } },
    "/bighead": { get: { operationId: "bighead", responses: { "200": { description: "OK", content: json(ISSUE) } } } },
    "/coded": { get: { operationId: "coded", parameters: strings("enc"), responses: { "200": { description: "OK", content: json(ISSUE) } } } },
    "/coded-short": { get: { operationId: "codedShort", responses: { "200": { description: "OK", content: json(ISSUE) } } } },
    "/bomb": { get: { operationId: "bomb", responses: { "200": { description: "OK", content: json(ISSUE) } } } },
    "/protected": { get: { operationId: "protected", responses: { "200": { description: "OK", content: json(ISSUE) } } } },
    "/signed": { get: { operationId: "signed", responses: { "200": { description: "OK", content: json(ISSUE) } } } },
    "/secured": { get: { operationId: "secured", responses: { "200": { description: "OK", content: json(ISSUE) } } } },
    "/wrapped": { get: { operationId: "wrapped", responses: { "200": any } } },
    "/ws": { get: { operationId: "ws", parameters: strings("silent"), responses: { default: any } } },
    ...Object.fromEntries(Object.keys(RAW).map((kind) => [`/${kind}`, { get: { operationId: `raw-${kind}`, responses: { "200": { description: "OK", content: json(ISSUE) } } } }])),
  });
  return { ...spec, paths };
};
const definition = () => ({ spec: edgeSpec() });

const topics = {
  openapi: "3.0.3", info: { title: "Real-world topics", version: "1.0.0" },
  paths: { "/topics/{topic}": { post: {
    operationId: "produce", parameters: [inPath("topic")],
    requestBody: { required: true, content: json({ type: "object", required: ["id"] }) }, responses: { "200": { description: "OK" } },
  } } },
};

/** The SOAP 1.1 contract of the estate, bound to SOAP 1.2. */
const wsdl12 = () => wsdl(2, `${ORIGIN_A}/soap12`).replace('xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"', 'xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap12/"');

// --------------------------------------------------------------------------------------- profiles

const rest = (name: string, extra: number, binding: string, call: Profile["call"], units: Record<string, unknown> = {}): Profile =>
  ({ name, kind: "rest", count: 0, extra, definition, binding: () => url(binding), policy: () => ({ ...strip, ...units }), call });
/** One only the edge cases call; `call` is what a change to it is watched with. */
const only = (name: string, units: Record<string, unknown>, more: Partial<Profile> = {}): Profile =>
  ({ ...rest(name, 1, ORIGIN_A, () => get("/fast", { status: [200] })), edgeOnly: true, policy: () => ({ ...strip, ...units }), ...more });

const pick = <T>(id: string, of: readonly T[], salt: string): T => of[Math.floor(fraction(id, salt) * of.length)]!;
const STATUSES = [204, 206, 301, 304, 400, 404, 409, 418, 422, 500, 501];
const COMBO_UNITS: Record<string, unknown> = { ...UNITS, ipAllow: ["0.0.0.0/0"] };
export const COMBOS = cover(NAMES);
export const comboPolicy = (units: string[]) => ({ rewrite: routed.rewrite, ...Object.fromEntries(units.map((unit) => [unit, COMBO_UNITS[unit]])) });

/** What one API carrying `units` owes a request that has everything, or everything but one thing. */
function comboCall(id: string, creds: Credentials, units: string[]): Call {
  const has = (unit: string) => units.includes(unit);
  const headers: Record<string, string> = {
    ...(has("auth.basic") ? { authorization: `Basic ${creds.basic}` } : {}),
    ...(has("auth.introspection") ? { authorization: "Bearer rw-active-combo" } : {}),
    ...(has("auth.jwt") ? { "x-rw-set-jwt": `Bearer ${creds.jwtValid}` } : {}),
    ...(has("preconditions") ? { "x-rw-tenant": "t1" } : {}),
    ...(has("cors") ? { origin: ORIGIN_HEADER } : {}),
  };
  const evidence: Expect["headers"] = {
    ...(has("headers.response") ? { "x-rw-combo": "yes" } : {}),
    ...(has("headers.request") ? { "x-rw-saw-x-rw-set-combo": "yes" } : {}),
    ...(has("cors") ? { "access-control-allow-origin": ORIGIN_HEADER } : {}),
    ...(has("rateLimit") ? { "x-ratelimit-limit": "100000" } : {}),
    ...(has("quota") ? { "x-quota-limit": "10000000" } : {}),
    ...(has("backendAuth") ? { "x-rw-saw-x-rw-backend-key": /.+/ } : {}),
  };
  const n = 1 + Math.floor(fraction(id, "item") * 300);
  const full = get(`/items/${n}`, { status: [200], contains: `item ${n}`, headers: evidence, why: units.join(",") }, { headers });
  const refused = (status: number, unit: string, change: Record<string, string | undefined>, path = full.path): Call => {
    const sent = Object.fromEntries(Object.entries({ ...headers, ...change }).filter(([, value]) => value !== undefined)) as Record<string, string>;
    return { ...full, path, headers: sent, expect: { status: [status], why: `${unit} refuses, among ${units.join(",")}` } };
  };
  const others: Call[] = [
    ...(has("auth.basic") ? [refused(401, "auth.basic", { authorization: `Basic ${btoa("rw-user:wrong")}` })] : []),
    ...(has("auth.introspection") ? [refused(401, "auth.introspection", { authorization: "Bearer rw-inactive-combo" })] : []),
    ...(has("auth.jwt") ? [refused(401, "auth.jwt", { "x-rw-set-jwt": `Bearer ${creds.jwtExpired}` })] : []),
    ...(has("preconditions") ? [refused(403, "preconditions", { "x-rw-tenant": undefined })] : []),
    ...(has("validate") ? [refused(400, "validate", {}, "/items/abc")] : []),
    ...(has("retries") ? [{ ...full, path: `/flaky?fail=1&transient=1&rid=${id}`, expect: { status: [200], headers: { ...evidence, "x-rw-attempt": "2" }, why: "one retry" } }] : []),
    ...(has("timeoutMs") ? [{ ...full, path: `/latency?ms=3000&rid=${id}`, expect: { status: [504], why: "cut at 1.5 s" } }] : []),
    ...(has("passthrough") ? [{ ...full, path: `/sse?events=3&gap=50&rid=${id}`, read: "sse" as const, headers: { ...headers, accept: "text/event-stream" }, expect: { status: [200], units: 4 } }] : []),
  ];
  return others.length && fraction(id, "combo") < 0.4 ? pick(id, others, "other") : full;
}

const EDGE: Profile[] = [
  // ------------------------------------------------------------------------------ under the steady load
  { ...heavy("json", "20m", "2k", 0), extra: 2 },
  rest("raw", 3, ORIGIN_RAW, (id) => {
    const kind = pick(id, Object.keys(RAW) as RawKind[], "raw");
    return get(`/${kind}`, { status: [RAW[kind]], ...(RAW[kind] === 200 ? { contains: `"title":"${id}"` } : {}), why: `the backend's answer is ${kind}` });
  }, { timeoutMs: 2000 }),
  rest("coded", 3, ORIGIN_A, (id) => {
    const kind = pick(id, [...ENCODINGS, ...ENCODINGS, "short", "bomb"], "coded");
    if (kind === "short") return get("/coded-short", { status: [502], contains: "ended before it was complete", why: "gzip that ends early" });
    if (kind === "bomb") return get("/bomb", { status: [502], contains: "larger than", why: "64 KB that inflate to 64 MB" });
    return get(`/coded?enc=${kind}`, { status: [200], contains: '"id":199', why: `a ${kind} answer` });
  }),
  rest("statuses", 2, ORIGIN_A, (id) => {
    const status = pick(id, STATUSES, "status");
    return get(`/status/${status}`, { status: [status], ...(status === 301 ? { headers: { location: "https://elsewhere.rw.example/moved?a=1&b=2" } } : {}), why: "the backend's status is the caller's" });
  }),
  rest("bighead", 2, ORIGIN_A, () => get("/bighead", { status: [200], headers: { "x-rw-large-39": /^v{400}$/, "set-cookie": /rw5=c{900}/ } })),
  rest("typed", 2, ORIGIN_A, (id) => {
    const method = pick(id, ["GET", "PUT", "PATCH", "DELETE"], "method");
    const wrong = pick(id, ["", "", "", "/things/0", "/things/7?n=101", "/things/7?color=blue", "/things/7?n=x"], "wrong");
    const body = method === "PUT" || method === "PATCH" ? { body: JSON.stringify({ name: id, quantity: 2 }), headers: { "content-type": "application/json" } } : {};
    return { method, path: wrong || "/things/7?n=5&color=red", ...body, expect: wrong ? { status: [400], why: `outside the contract: ${wrong}` } : { status: [200], contains: `"method":"${method}"` } };
  }),
  // Warning mode lets through what blocking mode refuses, both ways.
  rest("warn", 2, ORIGIN_A, (id) => ({
    method: "POST", path: "/items", headers: { "content-type": "application/json" }, body: JSON.stringify(faultFor(id, 0.5, "warn") ? { name: id, quantity: "many" } : { name: id, quantity: 1 }),
    expect: { status: [201], contains: id, why: "validation only warns" }, auditOnce: true,
  }), { validate: { request: "warning", response: "warning", downgradeReason: "the soak's warning mode" } }),
  rest("oauth", 2, ORIGIN_A, () => get("/protected", { status: [200], why: "the gateway fetched a token for the backend" }), { backendAuth: { type: "oauth2-client-credentials", tokenProviderRef: "rw-backend" } }),
  rest("hmac", 2, ORIGIN_A, () => get("/signed", { status: [200], why: "the gateway signed the request" }), { backendAuth: { type: "hmac-sa-key-lite", schemeRef: "rw-hmac", serviceShortcut: "rw" } }),
  rest("backend-basic", 2, ORIGIN_A, () => get("/secured", { status: [200], why: "the gateway sent the backend's password" }), { backendAuth: { type: "basic", credentialRef: `app:${PUBLISHER_APP}:rw-basic` } }),
  rest("tls12", 2, tlsAt(8444), () => get("/tls", { status: [200], headers: { "x-rw-tls": "TLSv1.2" } })),
  rest("tls-expired", 1, tlsAt(8445), () => get("/tls", { status: [502], why: "the backend's certificate has expired" })),
  rest("tls-name", 1, tlsAt(8446), () => get("/tls", { status: [502], why: "the backend's certificate is for another name" })),
  rest("tls11", 1, tlsAt(8447), () => get("/tls", { status: [502], why: "the backend offers TLS 1.1 only" })),
  rest("reshape", 2, ORIGIN_A, () => get("/wrapped", { status: [200], contains: `{"id":7,"text":"${"x".repeat(50)}","new":"renamed","stamp":true}` }),
    { validate: { request: "blocking" }, transform: { reshape: { select: "/data/0", remove: ["/internal"], rename: { "/old": "new" }, set: { "/stamp": true }, truncate: { "/text": 50 } } } }),
  {
    name: "soap12", kind: "soap", count: 0, extra: 2,
    definition: () => ({ spec: wsdl12() }), binding: () => url(`${ORIGIN_A}/soap12`), policy: () => ({ validate: strip.validate }),
    call: (id) => {
      const invalid = faultFor(id, 0.2, "invalid");
      return {
        method: "POST", path: "", headers: { "content-type": `application/soap+xml; charset=utf-8; action="${SOAP_NS}:Read"` },
        body: soapRequest("Read", invalid ? "<m:unexpected>x</m:unexpected>" : `<m:value>${id}</m:value>`).replace("http://schemas.xmlsoap.org/soap/envelope/", "http://www.w3.org/2003/05/soap-envelope"),
        expect: invalid ? { status: [400], why: "a body outside the schema" } : { status: [200], contains: "ReadResponse" },
      };
    },
  },
  {
    name: "a2a", kind: "a2a", count: 0, extra: 3,
    definition: () => ({ discoverUrl: `${ORIGIN_MORE}/a2a` }), binding: () => url(`${ORIGIN_MORE}/a2a`), policy: () => ({ passthrough: { sse: true, streamIdleTimeoutSec: 30 } }),
    call: (id) => {
      const stream = faultFor(id, 0.3, "a2a");
      const params = { message: { role: "user", kind: "message", messageId: id, parts: [{ kind: "text", text: "Is doggie still available?" }] } };
      return {
        method: "POST", path: "", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: stream ? "message/stream" : "message/send", params }),
        ...(stream ? { read: "sse" as const } : {}), expect: { status: [200], contains: "doggie is available", ...(stream ? { units: 2 } : {}) },
      };
    },
  },
  {
    name: "kafka", kind: "rest", count: 0, extra: 2,
    definition: () => ({ spec: topics }), binding: () => url(ORIGIN_MORE), policy: () => ({ kafkaProduce: { clusterId: "rw" } }),
    call: (id) => ({ method: "POST", path: "/topics/rw-events", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }), expect: { status: [200], contains: `"data":{"id":"${id}"}`, why: "one record in the topic" } }),
  },
  { ...rest("combo", COMBOS.length * 2, ORIGIN_A, (id, creds, units = []) => comboCall(id, creds, units)), policy: (_, nth = 0) => comboPolicy(COMBOS[nth % COMBOS.length]!) },

  // ------------------------------------------------------------------------------ for the edge cases alone
  only("core", { timeoutMs: 45_000 }, { extra: 2 }),
  // Request validation reads every declared body as JSON, so an upload API has to switch it off.
  only("files", { validate: { request: "disabled", downgradeReason: "uploads are not JSON", always: { contentType: ["application/octet-stream", "text/plain", "application/x-www-form-urlencoded", "multipart/form-data"] } } }),
  only("xml", {}, { kind: "soap", definition: () => ({ spec: wsdl(2, `${ORIGIN_A}/soap`) }), binding: () => url(`${ORIGIN_A}/soap`), policy: () => ({ validate: strip.validate }), call: (id) => PROFILES.find((p) => p.name === "soap-plain")!.call(id, { basic: "", jwtValid: "", jwtExpired: "" }) }),
  only("jwt", { "auth.jwt": { issuerRef: "rw", requiredScopes: ["rw.read"] } }),
  only("mtls", { "auth.mtls": { allowedIssuers: ["CN=apim realworld CA"], allowedSubjectCns: ["rw-consumer"] } }),
  only("ipallow", { ipAllow: ["192.0.2.0/24"] }),
  only("cache", { cache: { ttlSec: 30, varyBySubscription: true, downstream: "private" } }),
  only("cors", { cors: { origins: [ORIGIN_HEADER], methods: ["GET", "POST"], maxAgeSec: 60 } }),
  only("rate", { rateLimit: { calls: 20, periodSec: 10, per: "instance", by: "subscription", scope: "route", emitHeaders: true } }),
  only("quota", { quota: { calls: 40, periodSec: 60, per: "fleet", by: "subscription", scope: "route", emitHeaders: true } }),
  only("bulkhead", { concurrency: { maxInFlight: 3, per: "instance", retryAfterSec: 1 } }),
  only("breaker", { circuitBreaker: { failures: 6, windowSec: 30, openSec: 5, halfOpenProbes: 1 }, retries: { attempts: 1, on: ["503"], idempotentOnly: true } }),
  only("split", {}, { binding: () => pool([{ url: ORIGIN_A, weight: 1 }, { url: ORIGIN_B, weight: 3 }], "round-robin") }),
  only("stream", {}, { policy: () => ({ ...routed, passthrough: { sse: true, streamIdleTimeoutSec: 60, maxConnectionSec: 1800 } }) }),
  only("ws", {}, {
    binding: () => url(ORIGIN_MORE),
    policy: () => ({ ...routed, validate: { request: "disabled", downgradeReason: "a WebSocket is not a document" }, passthrough: { websocket: true, streamIdleTimeoutSec: 60, maxConnectionSec: 1800 } }),
    call: () => get("/ws", { status: [426] }),
  }),
];
PROFILES.push(...EDGE);

/** What `estate.ts edge` publishes. Numbered from 10000, so the churn's own additions (-1) stay apart. */
export const EDGE_PLAN = EDGE.flatMap((profile, p) => Array.from({ length: profile.extra ?? 0 }, (_, nth) =>
  ({ index: 10_000 + p * 100 + nth, name: `rw-x-${profile.name}-${nth}`, profile, nth, domain: ["Quality", null] as [string, string | null], operations: 0 })));
