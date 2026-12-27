/**
 * The real-world estate's catalogue: what each of the 1310 APIs is, and what a call to it must do.
 *
 * A profile is one kind of production API — a plain REST read, a validated write, a slow backend
 * behind a timeout, a pool that fails over, an LLM token stream, a SOAP service, an MCP server — with
 * the spec, backend and policy units an owner would give it, and a function that says, for a given
 * request id, exactly what the caller must see. Faults and latency are functions of the id
 * (`origin.ts`), so the expectation is computed rather than guessed: a gateway that turns a 503
 * into a 200, retries a write, or drops a header fails the check on the very request it happened to.
 *
 * Every API validates both directions in blocking mode, streams and MCP excepted (a stream is not a document), and
 * about one call in four is a heavy document to a slow backend (bulk.ts): that is the traffic that breaks gateways,
 * and a figure measured without it says little (the user's rule, 2026-12-23).
 *
 * Counts lean towards what an estate actually holds — mostly ordinary REST,
 * with every fault, auth scheme, transport and protocol present in numbers large enough that the
 * config build, the route table and the gateways carry them at scale, not as a single specimen.
 */
import { bulkSpec, bulkWsdl, document, SIZES, type Format, type Size } from "./bulk.ts";
import { faultFor, fraction, issue, latencyFor, SOAP_NS } from "./origin.ts";
import { HOSTS } from "./servers.ts";

export const ORIGIN_A = process.env.RW_ORIGIN_A ?? "http://rw-origin-a:19083";
export const ORIGIN_B = process.env.RW_ORIGIN_B ?? "http://rw-origin-b:19083";
/** Where a second host's origins of the same names are reached, as `<peer>/a` and `<peer>/b`. */
export const ORIGIN_PEERS = (process.env.RW_ORIGIN_PEERS ?? "").split(",").filter(Boolean);
export const ORIGIN_A_TLS = process.env.RW_ORIGIN_A_TLS ?? "https://rw-origin-a:8443";
/** The heavy documents' backend (bulk.ts). */
export const ORIGIN_BULK = process.env.RW_ORIGIN_BULK ?? "http://rw-origin-bulk:19084";
/** A port nothing listens on, on a host that exists: a connect failure, not a DNS one. */
export const ORIGIN_DEAD = process.env.RW_ORIGIN_DEAD ?? "http://rw-origin-a:19099";
/**
 * An origin on another host, behind its own TLS (realworld/deploy-origin.sh on alpha): the only
 * backend the estate reaches across a real network rather than loopback. Unset, the remote profiles
 * fall back to the local TLS origin so the estate still builds on one machine.
 */
export const ORIGIN_REMOTE = process.env.RW_ORIGIN_REMOTE ?? ORIGIN_A_TLS;
const REMOTE_NAME = process.env.RW_ORIGIN_REMOTE_NAME ?? "rw-origin-a";

export const PUBLISHER_APP = "rw_platform";
export const CONSUMER_APP = "rw_consumer";
export const KEY_HEADER = "x-api-key";
/** Where an administrator lets the key be in the address. */
export const KEY_QUERY = "rw-key";
/** The one web origin every `cors` unit here allows. */
export const ORIGIN_HEADER = "https://app.rw.example";

export type Kind = "rest" | "soap" | "mcp" | "a2a";

export interface Call {
  method: string;
  /** Appended to the API's base path. */
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** How the body is read: whole, or as a stream whose shape is checked. */
  read?: "text" | "ndjson" | "sse";
  expect: Expect;
  /** A write whose delivery count at the origin is audited afterwards: exactly once. */
  auditOnce?: boolean;
  /** How the subscription key is sent; in its own header unless said. */
  key?: "header" | "query" | "bearer" | "wrong";
  /** The certificate the caller shows, where the gateway asks for one; what the others owe is `without`. */
  certificate?: string;
  without?: Expect;
  /** The same call once more at the same gateway, with these headers, and what is owed then. */
  again?: { headers?: Record<string, string>; expect: Expect };
  /** What the console counts it as, where that is not its profile. */
  as?: string;
  /** The policy options it met together (options.ts). */
  with?: string[];
}

export interface Expect {
  status: number[];
  /** Header → exact value, or a pattern; null where there must be none. */
  headers?: Record<string, string | RegExp | null>;
  /** What the backend's /mirror says it was sent: null where there must be none. */
  seen?: { headers?: Record<string, string | RegExp | null>; query?: Record<string, string | RegExp | null>; path?: string };
  /** A substring the body must contain. */
  contains?: string;
  /** For streams: how many data units must arrive. */
  units?: number;
  /** The hash (bulk.ts, `hashOf`) of the exact bytes owed. */
  hash?: string;
  /** A failure explanation the report groups by. */
  why?: string;
}

export interface Credentials {
  basic: string;
  jwtValid: string;
  jwtExpired: string;
  /** Tokens for the policy options: without the right to write, and for another audience. */
  tokens?: { readOnly: string; otherAudience: string };
}

export interface Profile {
  name: string;
  kind: Kind;
  /** How many the numbered estate of 1310 holds. */
  count: number;
  /** How many `estate.ts edge` adds beside it (edge-profiles.ts), named rw-x-<profile>-<i>. */
  extra?: number;
  /** Called by the edge cases alone (edge.ts), never by the steady load. */
  edgeOnly?: boolean;
  /** Units, in addition to the subscription key every API carries; `nth` is which of the profile's APIs it is. */
  policy: (ctx: BuildContext, nth?: number) => Record<string, unknown>;
  binding: (ctx: BuildContext, nth?: number) => Record<string, unknown>;
  /** What is different about its nth API. */
  at?: (nth: number) => Partial<Pick<Profile, "kind" | "definition" | "binding">>;
  /** The policy options (options.ts) of its nth API. */
  options?: (nth: number) => string[];
  /** One call for request id `id`; `units` are the API's options. */
  call: (id: string, creds: Credentials, units?: string[]) => Call;
  /** The spec as `{ spec }`, or a discovery URL as `{ discoverUrl }`. */
  definition?: (operations: number) => Record<string, unknown>;
  /**
   * An MCP server generated from a REST API (mcp-from-rest): the REST operations that become its
   * tools. The estate publishes a source REST API first and generates the server from it.
   */
  generateFrom?: string[];
  /** Only published when RW_FEATURES names it — for capabilities the deployed build may lack. */
  feature?: string;
}

export interface BuildContext {
  environment: string;
  /** Certificate id of the backend client identity in this environment. */
  clientCertId: string;
}

// ------------------------------------------------------------------------------------------- specs

export const ISSUE = {
  type: "object",
  required: ["id", "title", "rows"],
  additionalProperties: false,
  properties: {
    id: { type: "integer" },
    title: { type: "string", maxLength: 128 },
    rows: {
      type: "array",
      maxItems: 4096,
      items: {
        type: "object",
        required: ["id", "message"],
        additionalProperties: false,
        properties: { id: { type: "integer" }, message: { type: "string", minLength: 1, maxLength: 512 } },
      },
    },
  },
};
export const ITEM_IN = {
  type: "object",
  required: ["name", "quantity"],
  additionalProperties: false,
  properties: { name: { type: "string", minLength: 1, maxLength: 64 }, quantity: { type: "integer", minimum: 1, maximum: 1000 } },
};
export const ITEM_OUT = {
  type: "object",
  required: ["id", "name"],
  properties: { id: { type: "string" }, name: { type: "string" }, quantity: { type: "integer" } },
};

const BULK = JSON.stringify(issue(2000));

const json = (schema: unknown) => ({ "application/json": { schema } });
const ok = (schema: unknown = ISSUE) => ({ "200": { description: "OK", content: json(schema) } });
const query = (...names: string[]) => names.map((name) => ({ name, in: "query", required: false, schema: { type: "string" } }));

/**
 * One REST contract for every REST profile. Its paths are the origin's behaviours, so the profile
 * decides which backend behaviour a call meets by the path it calls, and the backend is the origin's
 * root. Operations past the working set are padding, at the sizes real contracts reach.
 */
export function restSpec(title: string, operations: number) {
  const latencyQ = query("ms", "dist", "p99", "fail", "transient", "rows", "tokens", "gap", "events");
  const paths: Record<string, unknown> = {
    "/fast": { get: { operationId: "fast", parameters: latencyQ, responses: ok() } },
    "/latency": { get: { operationId: "latency", parameters: latencyQ, responses: ok() } },
    "/flaky": { get: { operationId: "flaky", parameters: latencyQ, responses: ok() } },
    "/reset": { get: { operationId: "reset", parameters: latencyQ, responses: ok() } },
    "/denied": { get: { operationId: "denied", responses: ok() } },
    "/bad": { get: { operationId: "bad", responses: ok() } },
    "/credential": { get: { operationId: "credential", responses: ok() } },
    "/tls": { get: { operationId: "tls", parameters: latencyQ, responses: ok() } },
    "/mtls-only": { get: { operationId: "mtlsOnly", parameters: latencyQ, responses: ok() } },
    // No response schema: a stream is not a document, and validation would have to buffer it.
    "/ndjson": { get: { operationId: "ndjson", parameters: latencyQ, responses: { "200": { description: "token stream" } } } },
    "/sse": { get: { operationId: "sse", parameters: latencyQ, responses: { "200": { description: "event stream" } } } },
    "/sse-llm": { get: { operationId: "sseLlm", parameters: latencyQ, responses: { "200": { description: "LLM event stream" } } } },
    "/bulk": { post: { operationId: "bulk", requestBody: { required: true, content: json(ISSUE) }, responses: ok() } },
    "/items": {
      post: {
        operationId: "createItem",
        requestBody: { required: true, content: json(ITEM_IN) },
        responses: { "201": { description: "Created", content: json(ITEM_OUT) } },
      },
    },
    "/items/{id}": {
      get: {
        operationId: "getItem",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, ...query("verbose")],
        responses: { "200": { description: "OK", content: json(ITEM_OUT) }, "404": { description: "Not found" } },
      },
    },
  };
  const padding = "Contract documentation for a synthetic enterprise resource, as long as real ones are. ".repeat(3);
  for (let op = Object.keys(paths).length; op < operations; op++) {
    const resource = ["projects", "issues", "spaces", "pages", "attachments", "permissions", "audit"][op % 7];
    paths[`/fast/${resource}/action-${op}/{id}`] = {
      get: {
        operationId: `action${op}`,
        description: padding,
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
        responses: ok(),
      },
    };
  }
  return { openapi: "3.0.3", info: { title, version: "1.0.0" }, paths, components: { schemas: { Issue: ISSUE } } };
}

/** `extra` names operations beyond the numbered ones: the churn adds one per SOAP revision. */
export function wsdl(operations: number, address: string, extra: string[] = []): string {
  const names = ["Read", ...Array.from({ length: Math.max(0, operations - 1) }, (_, i) => `Action${i + 1}`), ...extra];
  const el = (name: string) =>
    `<xsd:element name="${name}"><xsd:complexType><xsd:sequence><xsd:element name="value" type="xsd:string"/></xsd:sequence></xsd:complexType></xsd:element>`;
  return `<definitions xmlns="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:tns="${SOAP_NS}" targetNamespace="${SOAP_NS}" name="RwService">
  <types><xsd:schema targetNamespace="${SOAP_NS}" elementFormDefault="qualified">${names.map((n) => el(`${n}Request`) + el(`${n}Response`)).join("")}</xsd:schema></types>
  ${names.map((n) => `<message name="${n}In"><part name="body" element="tns:${n}Request"/></message><message name="${n}Out"><part name="body" element="tns:${n}Response"/></message>`).join("")}
  <portType name="RwPort">${names.map((n) => `<operation name="${n}"><input message="tns:${n}In"/><output message="tns:${n}Out"/></operation>`).join("")}</portType>
  <binding name="RwBinding" type="tns:RwPort"><soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>${names
    .map((n) => `<operation name="${n}"><soap:operation soapAction="${SOAP_NS}:${n}" style="document"/><input><soap:body use="literal"/></input><output><soap:body use="literal"/></output></operation>`)
    .join("")}</binding>
  <service name="RwService"><port name="RwPort" binding="tns:RwBinding"><soap:address location="${address}"/></port></service></definitions>`;
}

export const SOAP_NS_12 = "http://www.w3.org/2003/05/soap-envelope";
export const soapRequest = (operation: string, inner: string) =>
  `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="${SOAP_NS}"><s:Body><m:${operation}Request>${inner}</m:${operation}Request></s:Body></s:Envelope>`;

// ------------------------------------------------------------------------------------------- units

export const routed = { rewrite: { stripBasePath: true } };
export const strip = { ...routed, validate: { request: "blocking", response: "blocking" } };
export const url = (base: string) => ({ urls: [base] });
export const pool = (members: Array<{ url: string; weight?: number }>, rule: "failover" | "round-robin") => ({ pool: members, rule });

/**
 * Where backends are, seen from a gateway: on the peers (RW_ORIGIN_PEERS), each behind its own HTTPS front. The first
 * RW_ORIGIN_OWN of them, one unless said, are machines of the estate's own and take the most; the others are guests on
 * somebody's machine and take turns. A machine that is there twice takes twice as much. One API in so many keeps the backends
 * beside the gateway, to compare, and none does with RW_ORIGIN_AWAY=1. A gateway whose own machine is the peer reaches it by the public
 * address, as it would any other. RW_BULK_PEERS names who takes all the heavy documents: between regions they are paid for by the gigabyte.
 */
const OWN = ORIGIN_PEERS.slice(0, Number(process.env.RW_ORIGIN_OWN ?? 1)), GUESTS = ORIGIN_PEERS.slice(OWN.length);
const PLACES = [...(GUESTS.length ? GUESTS.flatMap((peer) => [...OWN, peer]) : OWN), ...(OWN.length && process.env.RW_ORIGIN_AWAY === "1" ? [] : [undefined])];
const BULK_PEERS = (process.env.RW_BULK_PEERS ?? "").split(",").filter(Boolean);
/** The profiles of heavy documents, by name. */
export const isLarge = (name: string) => /^(json|soap)-(2k|500k|5m|20m)$/.test(name);
/** What these do to a connection, the front of another machine would answer for them. */
const BESIDE = new Set(["rest-reset"]);
/** Judged by how long the backend took, to a quarter of a second. A guest's may do nothing for longer than that: it has a small share of a CPU. */
const TIMED = new Set(["rest-timeout"]);

const HERE: BuildContext = { environment: "dev", clientCertId: "" };
/** The other machines with backends; of an estate on one machine, none. */
const ELSEWHERE = new Set([...[...ORIGIN_PEERS, ...BULK_PEERS].map((peer) => new URL(peer).hostname), ...HOSTS.filter((host) => host.includes("."))]);
/** The host that answers this API's calls, or the second of its pool where `second`; undefined beside the gateway. */
export function placeOf(name: string, profile: Pick<Profile, "name" | "edgeOnly" | "binding">, second = false): string | undefined {
  const { urls = [], pool: members = [] } = placed(name, profile, profile.binding(HERE, Number(/^rw-x-.*-(\d+)$/.exec(name)?.[1] ?? 0))) as { urls?: string[]; pool?: Array<{ url: string }> };
  const all = [...urls, ...members.map((m) => m.url)];
  const url = (second ? all[1] : undefined) ?? all[0];
  return url && ELSEWHERE.has(new URL(url).hostname) ? new URL(url).hostname : undefined;
}

/** A binding with its backends where the API of this name has them. The two of a pool are on two machines. */
export function placed<T extends Record<string, unknown>>(name: string, profile: Pick<Profile, "name" | "edgeOnly">, binding: T): T {
  if (profile.edgeOnly || BESIDE.has(profile.name)) return binding;
  const nth = Math.floor(fraction(name, "place") * PLACES.length);
  const at = (step: number) => {
    const place = PLACES[(nth + step) % PLACES.length];
    return place && TIMED.has(profile.name) && !OWN.includes(place) ? OWN[nth % OWN.length] : place;
  };
  const moved = (url: string): string => {
    // The heavy documents go to no guest that was not named for them.
    for (const [origin, path, place] of [[ORIGIN_A, "a", at(0)], [ORIGIN_B, "b", at(1)], [ORIGIN_BULK, "bulk", BULK_PEERS.length ? BULK_PEERS[nth % BULK_PEERS.length] : OWN.includes(at(0)!) ? at(0) : undefined]] as const) {
      if (place && (url === origin || url.startsWith(`${origin}/`))) return `${place}/${path}${url.slice(origin.length)}`;
    }
    return url;
  };
  const { urls, pool: members } = binding as { urls?: string[]; pool?: Array<{ url: string }> };
  return { ...binding, ...(urls ? { urls: urls.map(moved) } : {}), ...(members ? { pool: members.map((m) => ({ ...m, url: moved(m.url) })) } : {}) };
}

/** The latency shape a "real" backend has: a median of tens of ms and a long tail. */
const REALISTIC = "rows=150&ms=40&dist=lognormal&p99=900";
const TIMEOUT_MS = 1500;
const TIMEOUT_Q = "ms=400&dist=lognormal&p99=4000";
/** Within this of the deadline either answer is right: scheduling noise, not a defect. */
const TIMEOUT_MARGIN_MS = 250;

const evidence = (path: string): Record<string, string | RegExp> => ({ "x-rw-path": path });

const LATENCY_TIMEOUT_MS = 10_000;
const LATENCY_Q = "rows=600&ms=80&dist=lognormal&p99=2500";

function timeoutExpect(id: string, q = TIMEOUT_Q, timeoutMs = TIMEOUT_MS): Expect {
  const delay = latencyFor(id, new URLSearchParams(q));
  if (delay < timeoutMs - TIMEOUT_MARGIN_MS) return { status: [200], why: `origin delay ${delay} ms under the ${timeoutMs} ms timeout` };
  if (delay > timeoutMs + TIMEOUT_MARGIN_MS) return { status: [504], why: `origin delay ${delay} ms over the ${timeoutMs} ms timeout` };
  return { status: [200, 504], why: "within the timeout margin" };
}

export const get = (path: string, expect: Expect, extra: Partial<Call> = {}): Call => ({ method: "GET", path, expect, ...extra });

// ---------------------------------------------------------------------------------------- profiles

export const PROFILES: Profile[] = [
  {
    name: "rest-plain",
    kind: "rest",
    count: 40,
    policy: () => strip,
    binding: () => url(ORIGIN_A),
    call: (id) => get(`/fast?${REALISTIC}`, { status: [200], headers: { ...evidence("/fast"), "x-rw-echo-id": id } }),
  },
  {
    name: "rest-validate",
    kind: "rest",
    count: 60,
    policy: () => ({ ...strip, validate: { request: "blocking", response: "blocking" } }),
    binding: () => url(ORIGIN_A),
    call: (id) => {
      const invalid = fraction(id, "invalid") < 0.1;
      const body = invalid ? JSON.stringify({ name: "", quantity: "many" }) : JSON.stringify({ name: `item-${id}`, quantity: 3 });
      return {
        method: "POST",
        path: "/items",
        headers: { "content-type": "application/json" },
        body,
        expect: invalid ? { status: [400], why: "an invalid body is refused before the backend" } : { status: [201], contains: `item-${id}` },
        auditOnce: !invalid,
      };
    },
  },
  {
    name: "rest-headers-cors",
    kind: "rest",
    count: 40,
    policy: () => ({
      ...strip,
      "headers.request": { set: { "x-rw-set-gateway": "rw-yes", "x-rw-set-tenant": "estate" } },
      "headers.response": { set: { "x-rw-policy": "headers" }, remove: ["x-rw-client-cert"] },
      cors: { origins: ["https://app.rw.example"], methods: ["GET", "POST"], maxAgeSec: 60 },
    }),
    binding: () => url(ORIGIN_A),
    call: () =>
      get(`/fast?${REALISTIC}`, {
        status: [200],
        headers: { "x-rw-saw-x-rw-set-gateway": "rw-yes", "x-rw-saw-x-rw-set-tenant": "estate", "x-rw-policy": "headers", "access-control-allow-origin": "https://app.rw.example" },
      }, { headers: { origin: "https://app.rw.example" } }),
  },
  {
    name: "rest-cache",
    kind: "rest",
    count: 40,
    policy: () => ({ ...strip, cache: { ttlSec: 30, varyBySubscription: true, downstream: "private" } }),
    binding: () => url(ORIGIN_A),
    // The same URL for every id, so most calls are hits; a hit carries an earlier id's evidence.
    call: () => get("/fast?rows=8", { status: [200], headers: evidence("/fast") }),
  },
  {
    name: "rest-ratelimit",
    kind: "rest",
    count: 30,
    policy: () => ({ ...strip, rateLimit: { calls: 600, periodSec: 60, per: "instance", by: "subscription", scope: "route", emitHeaders: true } }),
    binding: () => url(ORIGIN_A),
    call: () => get(`/fast?${REALISTIC}`, { status: [200, 429] }),
  },
  {
    name: "rest-quota",
    kind: "rest",
    count: 20,
    policy: () => ({ ...strip, quota: { calls: 1_000_000, periodSec: 86_400, per: "fleet", by: "subscription", scope: "product", emitHeaders: true } }),
    binding: () => url(ORIGIN_A),
    call: () => get(`/fast?${REALISTIC}`, { status: [200] }),
  },
  {
    name: "rest-latency",
    kind: "rest",
    count: 70,
    policy: () => ({ ...strip, timeoutMs: LATENCY_TIMEOUT_MS }),
    binding: () => url(ORIGIN_A),
    // A median of 80 ms and a p99 of 2.5 s put about one call in two thousand past ten seconds; that
    // one is owed a 504, and round 1 counted the gateway's correct answer as a failure.
    call: (id) => {
      const expect = timeoutExpect(id, LATENCY_Q, LATENCY_TIMEOUT_MS);
      return get(`/latency?${LATENCY_Q}`, expect.status.includes(200) ? { ...expect, headers: { "x-rw-echo-id": id } } : expect);
    },
  },
  {
    name: "rest-timeout",
    kind: "rest",
    count: 30,
    policy: () => ({ ...strip, timeoutMs: TIMEOUT_MS }),
    binding: () => url(ORIGIN_A),
    call: (id) => get(`/latency?${TIMEOUT_Q}`, timeoutExpect(id)),
  },
  {
    name: "rest-transient-retry",
    kind: "rest",
    count: 40,
    policy: () => ({ ...strip, retries: { attempts: 2, on: ["503", "connect"], idempotentOnly: true } }),
    binding: () => url(ORIGIN_A),
    call: (id) => {
      const faulted = faultFor(id, 0.3);
      return get("/flaky?fail=0.3&transient=1", {
        status: [200],
        headers: { "x-rw-attempt": faulted ? "2" : "1" },
        why: faulted ? "a transient 503 is cleared by one retry" : "no fault",
      });
    },
  },
  {
    name: "rest-flaky",
    kind: "rest",
    count: 30,
    policy: () => strip,
    binding: () => url(ORIGIN_A),
    call: (id) => {
      const faulted = faultFor(id, 0.2);
      return get("/flaky?fail=0.2", faulted ? { status: [503], why: "the origin's 503 is passed through, not retried" } : { status: [200], headers: { "x-rw-attempt": "1" } });
    },
  },
  {
    name: "rest-failover-503",
    kind: "rest",
    count: 25,
    policy: () => ({ ...strip, retries: { attempts: 1, on: ["503"], idempotentOnly: true } }),
    binding: () => pool([{ url: `${ORIGIN_A}/bad` }, { url: ORIGIN_B }], "failover"),
    call: () => get("/fast", { status: [200], headers: { "x-rw-origin": "rw-origin-b" }, why: "the first member's 503 fails over to the second" }),
  },
  {
    name: "rest-failover-dead",
    kind: "rest",
    count: 20,
    policy: () => ({ ...strip, retries: { attempts: 1, on: ["connect"], idempotentOnly: true } }),
    binding: () => pool([{ url: ORIGIN_DEAD }, { url: ORIGIN_B }], "failover"),
    call: () => get("/fast", { status: [200], headers: { "x-rw-origin": "rw-origin-b" }, why: "a refused connection fails over" }),
  },
  {
    name: "rest-roundrobin",
    kind: "rest",
    count: 30,
    policy: () => strip,
    binding: () => pool([{ url: ORIGIN_A, weight: 1 }, { url: ORIGIN_B, weight: 3 }], "round-robin"),
    call: () => get(`/fast?${REALISTIC}`, { status: [200], headers: { "x-rw-origin": /^rw-origin-[ab]$/ } }),
  },
  {
    // Two thousand rows each way, about 170 KB, checked against the schema in both directions.
    name: "rest-bulk",
    kind: "rest",
    count: 10,
    policy: () => ({ ...strip, validate: { request: "blocking", response: "blocking" } }),
    binding: () => pool([{ url: ORIGIN_A }, { url: ORIGIN_B }], "round-robin"),
    call: () => ({ method: "POST", path: "/bulk", headers: { "content-type": "application/json" }, body: BULK, expect: { status: [200], contains: '"id":1999' } }),
  },
  {
    // Either backend may go down for a while (origin.ts, `/__outage`): the retry covers the failures the
    // breaker counts, then the open breaker keeps the backend out, and no caller sees any of it.
    name: "rest-breaker-pool",
    kind: "rest",
    count: 15,
    policy: () => ({
      ...strip,
      retries: { attempts: 1, on: ["503", "connect"], idempotentOnly: true },
      circuitBreaker: { failures: 3, windowSec: 30, openSec: 5, halfOpenProbes: 1 },
    }),
    binding: () => pool([{ url: `${ORIGIN_A}/switch` }, { url: `${ORIGIN_B}/switch` }], "round-robin"),
    call: () => get("/fast", { status: [200], headers: { "x-rw-origin": /^rw-origin-[ab]$/ }, why: "one backend is always up" }),
  },
  {
    name: "rest-dead",
    kind: "rest",
    count: 10,
    policy: () => ({ ...strip, timeoutMs: 3000 }),
    binding: () => url(ORIGIN_DEAD),
    call: () => get("/fast", { status: [502, 503], why: "nothing listens at the backend" }),
  },
  {
    name: "rest-reset",
    kind: "rest",
    count: 15,
    policy: () => strip,
    binding: () => url(ORIGIN_A),
    call: (id) => get("/reset?fail=0.2", faultFor(id, 0.2, "reset") ? { status: [502], why: "the origin reset the connection" } : { status: [200] }),
  },
  {
    name: "rest-denied",
    kind: "rest",
    count: 10,
    policy: () => strip,
    binding: () => url(ORIGIN_A),
    call: () => get("/denied", { status: [403], contains: "origin forbidden" }),
  },
  {
    name: "rest-bad",
    kind: "rest",
    count: 10,
    policy: () => strip,
    binding: () => url(ORIGIN_A),
    call: () => get("/bad", { status: [503] }),
  },
  {
    name: "rest-circuit",
    kind: "rest",
    count: 15,
    policy: () => ({ ...strip, circuitBreaker: { failures: 5, windowSec: 30, openSec: 10, halfOpenProbes: 1 } }),
    binding: () => url(`${ORIGIN_A}/bad`),
    call: () => get("/fast", { status: [503], why: "a failing backend: 503 from it, or from the open breaker" }),
  },
  {
    name: "rest-concurrency",
    kind: "rest",
    count: 15,
    policy: () => ({ ...strip, concurrency: { maxInFlight: 2, per: "instance", retryAfterSec: 1 } }),
    binding: () => url(ORIGIN_A),
    call: () => get("/latency?ms=200", { status: [200, 503] }),
  },
  {
    name: "rest-basic",
    kind: "rest",
    count: 25,
    policy: () => ({ ...strip, "auth.basic": { credentialRef: `app:${PUBLISHER_APP}:rw-basic`, realm: "rw" } }),
    binding: () => url(ORIGIN_A),
    call: (id, creds) => {
      const wrong = fraction(id, "auth") < 0.05;
      return get("/fast", wrong ? { status: [401], why: "a wrong password" } : { status: [200] }, {
        headers: { authorization: `Basic ${wrong ? btoa("rw-user:wrong") : creds.basic}` },
      });
    },
  },
  {
    name: "rest-jwt",
    kind: "rest",
    count: 25,
    policy: () => ({ ...strip, "auth.jwt": { issuerRef: "rw", requiredScopes: ["rw.read"] } }),
    binding: () => url(ORIGIN_A),
    call: (id, creds) => {
      const expired = fraction(id, "auth") < 0.05;
      return get("/fast", expired ? { status: [401], why: "an expired token" } : { status: [200] }, {
        headers: { authorization: `Bearer ${expired ? creds.jwtExpired : creds.jwtValid}` },
      });
    },
  },
  {
    name: "rest-introspection",
    kind: "rest",
    count: 15,
    policy: () => ({ ...strip, "auth.introspection": { issuerRef: "rw", cacheTtlSec: 30 } }),
    binding: () => url(ORIGIN_A),
    call: (id) => {
      const inactive = fraction(id, "auth") < 0.05;
      return get("/fast", inactive ? { status: [401], why: "an inactive token" } : { status: [200] }, {
        headers: { authorization: `Bearer ${inactive ? "rw-inactive-token" : "rw-active-estate"}` },
      });
    },
  },
  {
    name: "rest-backend-key",
    kind: "rest",
    count: 20,
    policy: () => ({ ...strip, backendAuth: { type: "api-key", credentialRef: `app:${PUBLISHER_APP}:rw-backend`, in: "header", name: "x-rw-backend-key" } }),
    binding: () => url(ORIGIN_A),
    call: () => get("/credential", { status: [200], why: "the gateway presents the stored backend key" }),
  },
  {
    name: "rest-backend-tls",
    kind: "rest",
    count: 25,
    policy: () => strip,
    binding: () => url(ORIGIN_A_TLS),
    call: () => get(`/tls?${REALISTIC}`, { status: [200], headers: { "x-rw-transport": "tls" } }),
  },
  {
    name: "rest-backend-mtls",
    kind: "rest",
    count: 20,
    policy: () => strip,
    binding: (ctx) => ({ pool: [{ url: ORIGIN_A_TLS }], rule: "failover", clientCertRef: ctx.clientCertId }),
    call: () => get("/mtls-only", { status: [200], headers: { "x-rw-transport": "mtls", "x-rw-client-cert": "apim-gateway-client" } }),
  },
  {
    name: "rest-remote-tls",
    kind: "rest",
    count: 15,
    policy: () => ({ ...strip, timeoutMs: 5000 }),
    binding: () => url(ORIGIN_REMOTE),
    call: () => get(`/tls?${REALISTIC}`, { status: [200, 504], headers: { "x-rw-transport": "tls", "x-rw-origin": REMOTE_NAME } }),
  },
  {
    name: "rest-remote-mtls",
    kind: "rest",
    count: 10,
    policy: () => ({ ...strip, timeoutMs: 5000 }),
    binding: (ctx) => ({ pool: [{ url: ORIGIN_REMOTE }], rule: "failover", clientCertRef: ctx.clientCertId }),
    call: () => get("/mtls-only", { status: [200], headers: { "x-rw-transport": "mtls", "x-rw-client-cert": "apim-gateway-client", "x-rw-origin": REMOTE_NAME } }),
  },
  {
    name: "rest-guards",
    kind: "rest",
    count: 20,
    policy: () => ({
      ...strip,
      preconditions: [{ requireHeader: { name: "x-rw-tenant", present: true }, deny: { status: 403, reason: "tenant required" } }],
      errorFormat: { shape: "problem+json" },
    }),
    binding: () => url(ORIGIN_A),
    call: (id) => {
      const missing = fraction(id, "guard") < 0.1;
      return get("/fast", missing ? { status: [403], headers: { "content-type": /problem\+json/ }, why: "a precondition refuses" } : { status: [200] }, {
        headers: missing ? {} : { "x-rw-tenant": "t1" },
      });
    },
  },
  {
    name: "rest-nostrip",
    kind: "rest",
    count: 10,
    policy: () => ({ ...strip, rewrite: { stripBasePath: false } }),
    binding: () => url(ORIGIN_A),
    // The base path reaches the origin, whose first segment is then the domain: a 404 that proves it.
    call: () => get("/fast", { status: [404], contains: "no behaviour" }),
  },
  {
    name: "rest-ndjson",
    kind: "rest",
    count: 40,
    // Shorter than the stream: a deadline on an ordinary exchange must not cut a producing stream.
    policy: () => ({ ...routed, timeoutMs: 2000 }),
    binding: () => url(ORIGIN_A),
    call: () => get("/ndjson?tokens=40&gap=75", { status: [200], units: 41 }, { read: "ndjson" }),
  },
  {
    name: "soap-plain",
    kind: "soap",
    count: 40,
    policy: () => ({ validate: strip.validate }),
    binding: () => url(`${ORIGIN_A}/soap`),
    call: (id) => soapCall("Read", `<m:value>${id}</m:value>`, { status: [200], contains: "ReadResponse" }),
    definition: (operations) => ({ spec: wsdl(operations, `${ORIGIN_A}/soap`) }),
  },
  {
    name: "soap-validate",
    kind: "soap",
    count: 30,
    policy: () => ({ validate: { request: "blocking", response: "blocking" } }),
    binding: () => url(`${ORIGIN_A}/soap`),
    call: (id) => {
      const invalid = fraction(id, "invalid") < 0.1;
      return soapCall("Read", invalid ? "<m:unexpected>x</m:unexpected>" : `<m:value>${id}</m:value>`, invalid ? { status: [400], why: "a body outside the schema" } : { status: [200], contains: "ReadResponse" });
    },
    definition: (operations) => ({ spec: wsdl(operations, `${ORIGIN_A}/soap`) }),
  },
  {
    name: "soap-transform",
    kind: "soap",
    count: 30,
    policy: () => ({ validate: strip.validate, transform: { request: "none", response: "soap-to-json" } }),
    binding: () => url(`${ORIGIN_A}/soap`),
    call: (id) => soapCall("Read", `<m:value>${id}</m:value>`, { status: [200], headers: { "content-type": /json/ }, contains: "result" }),
    definition: (operations) => ({ spec: wsdl(operations, `${ORIGIN_A}/soap`) }),
  },
  {
    name: "sse",
    kind: "rest",
    count: 25,
    policy: () => ({ ...routed, passthrough: { sse: true, streamIdleTimeoutSec: 10, maxConnectionSec: 60 } }),
    binding: () => url(ORIGIN_A),
    call: () => get("/sse?events=10&gap=100", { status: [200], units: 11 }, { read: "sse", headers: { accept: "text/event-stream" } }),
  },
  {
    name: "sse-llm",
    kind: "rest",
    count: 25,
    policy: () => ({ ...routed, timeoutMs: 2000, passthrough: { sse: true, streamIdleTimeoutSec: 10, maxConnectionSec: 120 } }),
    binding: () => url(ORIGIN_A),
    call: () => get("/sse-llm?events=60&gap=50", { status: [200], units: 61, contains: "[DONE]" }, { read: "sse", headers: { accept: "text/event-stream" } }),
  },
  {
    name: "mcp-passthrough",
    kind: "mcp",
    count: 30,
    policy: () => ({ passthrough: { sse: true, streamIdleTimeoutSec: 30 }, errorFormat: { shape: "jsonrpc" } }),
    binding: () => url(`${ORIGIN_A}/mcp`),
    call: (id) => {
      const which = fraction(id, "mcp");
      const rpc = (method: string, params?: unknown) =>
        JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": "rw-session-1" };
      if (which < 0.2) return { method: "POST", path: "", headers, body: rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rw", version: "1" } }), expect: { status: [200], contains: "rw-mcp" } };
      if (which < 0.4) return { method: "POST", path: "", headers, body: rpc("tools/list"), expect: { status: [200], contains: '"sum"' } };
      if (which < 0.9) return { method: "POST", path: "", headers, body: rpc("tools/call", { name: "sum", arguments: { a: 2, b: 40 } }), expect: { status: [200], contains: '"42"' } };
      // Arguments outside the tool's schema: the gateway answers with a JSON-RPC error.
      return { method: "POST", path: "", headers, body: rpc("tools/call", { name: "sum", arguments: { a: "two" } }), expect: { status: [200, 400], contains: '"error"', why: "tool arguments outside the schema" } };
    },
    definition: () => ({ discoverUrl: `${ORIGIN_A}/mcp` }),
  },
  {
    name: "mcp-from-rest",
    kind: "mcp",
    count: 20,
    feature: "mcp-from-rest",
    generateFrom: ["getItem", "fast"],
    policy: () => ({ errorFormat: { shape: "jsonrpc" } }),
    binding: () => url(ORIGIN_A),
    call: (id) => {
      const which = fraction(id, "mcp");
      const rpc = (method: string, params?: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 7, method, ...(params ? { params } : {}) });
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
      const post = (body: string, expect: Expect): Call => ({ method: "POST", path: "", headers, body, expect });
      if (which < 0.15) return post(rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rw", version: "1" } }), { status: [200], contains: '"serverInfo"' });
      if (which < 0.3) return post(rpc("tools/list"), { status: [200], contains: '"getItem"' });
      if (which < 0.8) {
        // 404 is the origin's missing item, which the branch below asks for on purpose.
        const n = Math.floor(fraction(id, "item") * 1000);
        const item = String(n === 404 ? 405 : n);
        return post(rpc("tools/call", { name: "getItem", arguments: { id: item } }), { status: [200], contains: `item ${item}`, why: "a tool call becomes GET /items/{id}" });
      }
      if (which < 0.9) return post(rpc("tools/call", { name: "getItem", arguments: { id: "404" } }), { status: [200], contains: '"isError":true', why: "the REST 404 is a tool error, not a transport one" });
      return post(rpc("tools/call", { name: "getItem", arguments: {} }), { status: [200, 400], contains: '"error"', why: "a required argument is missing" });
    },
  },
];

/** One size of heavy document each way. One in twenty requests is invalid and one answer in fifty is, in the last line. */
export function heavy(format: Format, size: Size, back: Size, count: number): Profile {
  const cap = Math.max(SIZES[size], SIZES[back]) * 2;
  return {
    name: `${format}-${size}`,
    kind: format === "json" ? "rest" : "soap",
    count,
    policy: () => ({
      ...(format === "json" ? routed : {}),
      validate: { ...strip.validate, always: { maxBodyBytes: cap, ...(format === "json" ? { json: { maxArrayLength: 1_000_000 } } : { xml: { maxElements: 2_000_000 } }) } },
      timeoutMs: 30_000,
    }),
    binding: () => url(format === "json" ? ORIGIN_BULK : `${ORIGIN_BULK}/soap`),
    definition: () => ({ spec: format === "json" ? bulkSpec() : bulkWsdl(`${ORIGIN_BULK}/soap`) }),
    call: (id) => {
      const badRequest = fraction(id, "invalid") < 0.05;
      const badAnswer = !badRequest && fraction(id, "answer") < 0.02;
      const sent = document(format, size, "Request", badRequest);
      const expect: Expect = badRequest ? { status: [400], why: "the last line of the request is invalid" }
        : badAnswer ? { status: [502], why: "the last line of the answer is invalid" }
        : { status: [200], headers: { "x-rw-request-hash": sent.hash }, hash: document(format, back, "Response").hash };
      const wish = `size=${back}${badAnswer ? "&invalid=1" : ""}`;
      return format === "json"
        ? { method: "POST", path: `/orders?${wish}`, headers: { "content-type": "application/json" }, body: sent.body, expect }
        : { method: "POST", path: "", headers: { "content-type": "text/xml; charset=utf-8", soapaction: `"${SOAP_NS}:Order"`, "x-rw-size": back, ...(badAnswer ? { "x-rw-invalid": "1" } : {}) }, body: sent.body, expect };
    },
  };
}
PROFILES.push(heavy("json", "500k", "500k", 200), heavy("soap", "500k", "500k", 80), heavy("json", "5m", "500k", 10), heavy("json", "2k", "5m", 10), heavy("soap", "5m", "5m", 6), heavy("soap", "20m", "2k", 4));

function soapCall(operation: string, inner: string, expect: Expect): Call {
  return {
    method: "POST",
    path: "",
    headers: { "content-type": "text/xml; charset=utf-8", soapaction: `"${SOAP_NS}:${operation}"` },
    body: soapRequest(operation, inner),
    expect,
  };
}

export const TOTAL = PROFILES.reduce((n, p) => n + p.count, 0);

/** How many operations the i-th API of the estate has: most are small, some are very large. */
export function operationsFor(index: number, kind: Kind): number {
  if (kind === "mcp") return 0;
  if (index % 20 === 17) return kind === "soap" ? 96 : 240;
  if (index % 3 === 0) return kind === "soap" ? 20 : 32;
  return kind === "soap" ? 2 : 14;
}

/** The domains the estate spreads across, so the catalogue and the route table see more than one. */
export const DOMAINS: Array<[string, string | null]> = [
  ["IT", "Solution"],
  ["Finances", "Accounting"],
  ["Production", "Orders"],
  ["HR", "Data"],
  ["Quality", null],
];
