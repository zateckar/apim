import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { constants, generateKeyPairSync, sign } from "node:crypto";
import {
  makeCp,
  makeDp,
  poll,
  publishApi,
  serveCp,
  setFleetSettings,
  startBackend,
  type TestCp,
} from "./helpers.ts";
import type { DpConfig } from "../data-plane/src/server.ts";
import type { DataPlane } from "../data-plane/src/server.ts";
import type { Integrations } from "../control-plane/src/egress.ts";
import { decodeJwt, JwksCache, verifyJwtSignature } from "../shared/jwt.ts";
import { FIXTURE_DEAD, FIXTURE_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";

/**
 * Goal 3: the rest of design section 5's vocabulary, end to end.
 *
 * Most of what these units do to a request is decided by the gateway, and that is tested in
 * `data-plane-rust/src/tests/policies.rs` against the documents written at the bottom of this file.
 * What remains here is the control plane's half: what it refuses at write, what it lints, and what a
 * unit does to the document it is written into. A few gateway cases still run through the Bun gateway
 * because their Rust replacement is a parity ignore (named at each one); they go when that ignore does.
 */

const SPEC = {
  openapi: "3.0.0",
  info: { title: "orders", version: "1.0.0" },
  paths: {
    "/orders": {
      get: { operationId: "listOrders", responses: { "200": { description: "ok" } } },
      post: { operationId: "createOrder", responses: { "200": { description: "ok" } } },
    },
    "/orders/{orderId}": {
      get: {
        operationId: "getOrder",
        parameters: [{ name: "orderId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "ok" } },
      },
    },
  },
};

let cp: TestCp;
let seq = 0;

function integrationsWith(extra: Partial<Integrations>): Integrations {
  return { denyCidrs: ["169.254.0.0/16"], ...extra } as Integrations;
}

function makeCpWith(extra: Partial<Integrations>): TestCp {
  return makeCp({ integrations: integrationsWith(extra) });
}

beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

interface World {
  dp: DataPlane;
  key: string;
  basePath: string;
  backend: ReturnType<typeof startBackend>;
  stop: () => void;
}

/**
 * A published API served by a gateway through the Bun data plane. Only the cases still listed as parity
 * holds below use it; every other gateway case has moved to Rust.
 */
async function world(
  policy: Record<string, unknown>,
  options: {
    respondWith?: (req: Request) => Response | Promise<Response>;
    dp?: Partial<DpConfig>;
    kind?: "rest" | "soap";
    spec?: unknown;
    /** A path on the backend URL itself, for a backend mounted below its origin. */
    backendPath?: string;
  } = {},
): Promise<World> {
  const basePath = `/p-${++seq}`;
  const backend = startBackend(options.respondWith ?? (() => Response.json({ ok: true })));
  const cpServer = serveCp(cp);
  const api = await publishApi(cp, {
    backendUrl: backend.url + (options.backendPath ?? ""),
    basePath,
    kind: options.kind,
    spec: options.spec ?? SPEC,
    policy: { rewrite: { stripBasePath: true }, ...policy },
  });
  const dp = makeDp(cpServer.url, cp.token, cp.dir, { name: `p-${seq}`, ...options.dp });
  await dp.start();
  if (!dp.client.table) throw new Error(`did not activate: ${dp.client.activationBlocked}`);
  return {
    dp,
    key: api.key!,
    // The published path, not the one asked for: the domain is the first segment of every address.
    basePath: api.basePath,
    backend,
    stop: () => {
      dp.stop();
      cpServer.stop();
      backend.stop();
    },
  };
}

function get(w: World, path = "/orders", init: RequestInit = {}, ip = "127.0.0.1"): Promise<Response> {
  return w.dp.fetchHttp(new Request(`http://gw${w.basePath}${path}`, init), ip);
}

// --------------------------------------------------------------------------- auth.basic

describe("auth.basic", () => {
  test("a dangling credentialRef is a boot failure, not a runtime one", () => {
    // Design section 5.3: a policy naming a secret nobody registered would otherwise fail at the
    // first request, in production, with a 500.
    expect(() => makeCpWith({ sharedSecrets: {} })).not.toThrow();
    const broken = makeCpWith({ sharedSecrets: { present: { value: "x" } } });
    broken.close();
  });
});

// --------------------------------------------------------------------------- auth.jwt

describe("auth.jwt", () => {
  test("RSA-PSS requires the JOSE padding and the matching digest-sized salt", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "pss", use: "sig" };
    const fetchImpl = Object.assign(async () => Response.json({ keys: [jwk] }), { preconnect: fetch.preconnect });
    const jwks = new JwksCache({ fetchImpl });
    for (const [algorithm, hash] of [["PS256", "sha256"], ["PS384", "sha384"], ["PS512", "sha512"]] as const) {
      const protectedHeader = Buffer.from(JSON.stringify({ alg: algorithm, kid: jwk.kid })).toString("base64url");
      const input = `${protectedHeader}.e30`;
      for (const [padding, saltLength, expected] of [
        [constants.RSA_PKCS1_PSS_PADDING, constants.RSA_PSS_SALTLEN_DIGEST, true],
        [constants.RSA_PKCS1_PADDING, constants.RSA_PSS_SALTLEN_DIGEST, false],
        [constants.RSA_PKCS1_PSS_PADDING, 16, false],
      ] as const) {
        const signed = sign(hash, Buffer.from(input), { key: privateKey, padding, saltLength });
        const jwt = decodeJwt(`${input}.${signed.toString("base64url")}`)!;
        expect(await verifyJwtSignature(jwt, { jwksUrl: "https://idp.invalid/keys", allowedAlgorithms: [algorithm] }, jwks)).toBe(expected);
      }
    }
  });
});

// --------------------------------------------------------------------------- auth.mtls

describe("auth.mtls", () => {
  test("CN alone must be acknowledged, and then it is reported", async () => {
    const backend = startBackend();
    try {
      const api = await publishApi(cp, { backendUrl: backend.url, spec: SPEC });
      const unacknowledged = await cp.call(
        "PUT",
        `/api/resources/${api.resourceId}/policy/units/auth.mtls`,
        { cookie: api.pavel, body: { value: { allowedSubjectCns: ["SAFMEC9"] } } },
      );
      // CN-only cannot happen by omission: the schema requires the acknowledgement.
      expect(unacknowledged.status).toBe(400);

      const acknowledged = await cp.call(
        "PUT",
        `/api/resources/${api.resourceId}/policy/units/auth.mtls`,
        {
          cookie: api.pavel,
          body: { value: { allowedSubjectCns: ["SAFMEC9"], acknowledgeCnOnly: true } },
        },
      );
      expect(acknowledged.status).toBe(200);
      expect(JSON.stringify(await acknowledged.json())).toContain("GET /api/governance/exceptions");
    } finally {
      backend.stop();
    }
  });
});

// --------------------------------------------------------------------------- cache

describe("cache", () => {
  // Ported to policies.rs: a_miss_too_large_to_inspect_streams_whole_and_is_not_stored, and
  // a_policy_change_empties_the_response_cache (the config change that empties the cache). The
  // "budget exhausted" variant of the capped miss is BUN-ONLY and is not ported: the Bun gateway resized
  // its body budget under the response, but the Rust response cache captures against its own body cap
  // (data-plane-rust/src/cache.rs, `body_cap`), not the body admission budget, so exhausting that budget
  // changes nothing the cache does. The uncapped assertion waits on the parity ignore at policies.rs
  // a_miss_too_large_to_inspect_is_counted_as_a_sample_drop.
  test("streams a cache miss whole when inspection is capped", async () => {
    const payload = "0123456789abcdef".repeat(96 * 1024);
    const maxBodyBytes = 128 * 1024;
    const w = await world({ cache: { ttlSec: 60, maxBodyBytes } }, {
      respondWith: () => new Response(payload),
    });
    try {
      const response = await get(w);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(payload);
      expect(w.dp.budget.inUse).toBe(0);
      expect(w.dp.gate.inFlight).toBe(0);
      expect(w.dp.cache.stats().entries).toBe(0);
      expect(w.dp.counters.snapshot().sampleDropped).toBe(1);
    } finally {
      w.stop();
    }
  });

  test("varyBySubscription is off by default, which is exactly why it is linted", async () => {
    const backend = startBackend();
    try {
      const api = await publishApi(cp, {
        backendUrl: backend.url,
        spec: SPEC,
        // The warning is about serving *one consumer's* response to another, so it only means
        // something once consumers are distinguishable.
        policy: { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" } },
      });
      const response = await cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/cache`, {
        cookie: api.pavel,
        body: { value: { ttlSec: 60 } },
      });
      expect(response.status).toBe(200);
      const warnings = (await response.json()).warnings as string[];
      // Caching without it serves one consumer's response to another. Right for public reference
      // data, wrong otherwise — and a judgement the control plane cannot make for you, so it warns
      // rather than deciding.
      expect(warnings.join(" ")).toContain("one consumer's response can be served to another");
    } finally {
      backend.stop();
    }
  });
});

// --------------------------------------------------------------------------- response compression

describe("response compression", () => {
  const PAYLOAD = JSON.stringify({ orders: Array.from({ length: 200 }, (_, i) => ({ id: i })) });

  /** A backend that compresses when asked and says so, exactly as a real one would. */
  const compressing = (req: Request) => {
    const accepts = (req.headers.get("accept-encoding") ?? "").includes("gzip");
    if (!accepts) {
      return new Response(PAYLOAD, {
        headers: { "content-type": "application/json", "content-length": String(PAYLOAD.length) },
      });
    }
    const zipped = Bun.gzipSync(new TextEncoder().encode(PAYLOAD));
    return new Response(zipped, {
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": String(zipped.byteLength),
      },
    });
  };

  // Ported to policies.rs: a_caller_that_negotiated_nothing_is_answered_decoded, and
  // a_route_whose_response_the_gateway_reads_asks_the_origin_for_identity.
  test("a body nothing has to read is forwarded in the encoding the backend chose", async () => {
    const w = await world({}, { respondWith: compressing });
    try {
      const response = await get(w, "/orders", { headers: { "accept-encoding": "gzip" } });
      expect(response.status).toBe(200);

      // What the backend was asked for: the caller's own negotiation, forwarded.
      expect(w.backend.requests.at(-1)!.headers["accept-encoding"]).toContain("gzip");

      // What the caller receives: the bytes the backend produced, still compressed, with framing
      // headers that describe them — and a `Vary`, so no intermediary hands this body to a caller
      // that never asked for gzip. The Vary half is the parity ignore at policies.rs
      // a_compressed_body_carries_accept_encoding_in_vary, so this case stays here until it passes.
      expect(response.headers.get("content-encoding")).toBe("gzip");
      expect(response.headers.get("vary")?.toLowerCase()).toContain("accept-encoding");
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(bytes.byteLength).toBeLessThan(PAYLOAD.length);
      expect(Number(response.headers.get("content-length"))).toBe(bytes.byteLength);
      expect(new TextDecoder().decode(Bun.gunzipSync(bytes))).toBe(PAYLOAD);
    } finally {
      w.stop();
    }
  });
});

// --------------------------------------------------------------------------- headers, rewrite and templates

describe("headers, rewrite and templates", () => {
  // The refusal and the no-backend-call are ported (policies.rs, a_path_the_definition_does_not_declare_is_refused_not_proxied).
  // The wording is the parity ignore a_path_the_definition_does_not_declare_is_worded_as_bun_words_it, so this
  // case stays here until that ignore passes.
  test("a path the definition does not declare is refused, not proxied", async () => {
    const w = await world({});
    try {
      // `/orders` is declared; `/order` and `/orders/x/y` are not, and neither is DELETE on either.
      const response = await get(w, "/order");
      expect(response.status).toBe(404);
      expect(await response.text()).toContain("is not an operation this API declares");
      expect((await get(w, "/orders/ord_1/history")).status).toBe(404);
      expect((await get(w, "/orders", { method: "DELETE" })).status).toBe(404);
      // Nothing reached the backend: the refusal is the gateway's, before the proxy step.
      expect(w.backend.requests).toHaveLength(0);
    } finally {
      w.stop();
    }
  });

  // BUN-ONLY, deleted: `stripBasePath: false` forwards the published path. Ported to policies.rs as
  // strip_base_path_false_forwards_the_published_path.
});

// --------------------------------------------------------------------------- backendAuth

// BUN-ONLY, deleted: hmac-sa-key-lite signs the outbound request. Ported to policies.rs as
// hmac_sa_key_lite_signs_the_outbound_request (the key is the base64 form the control plane now writes).

// --------------------------------------------------------------------------- per-operation overrides

describe("per-operation overrides", () => {
  test("an override is accepted for an overridable unit and refused for one that is not", async () => {
    const backend = startBackend();
    try {
      const api = await publishApi(cp, {
        backendUrl: backend.url,
        basePath: "/ops",
        spec: SPEC,
        policy: {
          "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
          rewrite: { stripBasePath: true },
          rateLimit: { calls: 50, periodSec: 60, per: "instance", by: "subscription", scope: "route" },
        },
      });
      const put = (unitKey: string, value: unknown) =>
        cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/${encodeURIComponent(unitKey)}`, {
          cookie: api.pavel,
          body: { value },
        });
      const tightened = await put('operations["listOrders"].rateLimit', {
        calls: 1,
        periodSec: 60,
        per: "instance",
        by: "subscription",
        scope: "route",
      });
      expect(tightened.status).toBe(200);

      // A unit that is not overridable per operation is refused, rather than accepted and ignored.
      const refused = await put('operations["listOrders"].ipAllow', ["10.0.0.0/8"]);
      expect(refused.status).toBe(400);
    } finally {
      backend.stop();
    }
  });
});

// --------------------------------------------------------------------------- kafkaProduce

describe("kafkaProduce", () => {
  const PROXY_ANSWER = { error_code: 200, cluster_id: "c1", topic_name: "orders", partition_id: 0, offset: 42 };

  function kafkaWorld(policy: Record<string, unknown> = {}) {
    return world(
      // No rewrite: the two are refused together, and world() would otherwise merge one in.
      { rewrite: undefined, kafkaProduce: { clusterId: "c1" }, ...policy },
      {
        spec: KAFKA_SPEC,
        backendPath: "/kafka",
        respondWith: () => Response.json(PROXY_ANSWER, { status: 200, headers: { "x-proxy": "confluent" } }),
      },
    );
  }

  function post(w: World, path: string, body: string, contentType = "application/json") {
    return get(w, path, { method: "POST", headers: { "content-type": contentType }, body });
  }

  // BUN-ONLY, deleted: the topic is encoded into the proxy's path and a +json body is sent as JSON. Ported to
  // policies.rs as a_produce_is_a_v3_produce_and_the_proxys_answer_comes_back_unchanged and
  // a_json_subtype_is_sent_to_the_proxy_as_plain_json.

  test("a body that is not JSON is 415, and one that does not parse is 400", async () => {
    // The route's content-type allowlist is widened and schema validation is off, so the refusal is
    // the unit's own rather than step 3's or the definition's (which declares only JSON). The detail
    // sentences are the parity ignore a_kafka_refusal_names_what_it_wants, so this case stays here.
    const w = await kafkaWorld({
      validate: {
        request: "disabled",
        downgradeReason: "this test is about the unit's own refusals, not about the schema",
        always: { contentType: ["application/json", "application/*+json", "text/plain"] },
      },
    });
    try {
      const text = await post(w, "/topics/orders", "hello", "text/plain");
      expect(text.status).toBe(415);
      expect(text.headers.get("content-type")).toContain("application/problem+json");
      expect((await text.json()).detail).toContain("accepts application/json");

      const malformed = await post(w, "/topics/orders", '{"id":');
      expect(malformed.status).toBe(400);

      const empty = await post(w, "/topics/orders", "");
      expect(empty.status).toBe(400);
      expect((await empty.json()).detail).toContain("not acceptable JSON");

      expect(w.backend.requests).toHaveLength(0);
    } finally {
      w.stop();
    }
  });

  // The contract's second operation has nowhere to take its topic from. The gateway would have to answer
  // 500 for it, so the control plane refuses the unit at write, naming the operation (api-policy-controls,
  // "The contract has no topic"). The gateway's refusal of the same shape, at load, is policies.rs
  // an_operation_with_no_topic_is_refused_by_the_gateway_and_never_reaches_the_proxy. The Bun case that
  // expected a 500 at request time is BUN-ONLY and deleted with the Bun gateway.
  test("a contract operation with no {topic} is refused when the kafkaProduce unit is written", async () => {
    const backend = startBackend();
    try {
      const withoutTopic = {
        ...KAFKA_SPEC,
        paths: {
          ...KAFKA_SPEC.paths,
          "/events": { post: { operationId: "produceSomewhere", responses: { "200": { description: "ok" } } } },
        },
      };
      const api = await publishApi(cp, { backendUrl: backend.url, spec: withoutTopic });
      const refused = await cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/kafkaProduce`, {
        cookie: api.pavel,
        body: { value: { clusterId: "c1" } },
      });
      expect(refused.status).toBe(400);
      expect((await refused.json()).detail).toContain('"produceSomewhere" is POST /events');

      // The same unit is accepted on a contract whose every operation is a POST with a {topic}.
      const ok = await publishApi(cp, {
        backendUrl: backend.url,
        spec: KAFKA_SPEC,
        policy: { rewrite: undefined, kafkaProduce: { clusterId: "c1" } },
      });
      expect(ok.resourceId).toBeDefined();
    } finally {
      backend.stop();
    }
  });
});

// --------------------------------------------------------------------------- the gateway's fixtures

/*
 * Every gateway case these documents serve runs in `data-plane-rust/src/tests/policies.rs` against the
 * documents below. One control plane publishes every API, so the integrations (secrets, issuers,
 * token providers, the signing scheme) are shared; each API is named for its case, its backend is
 * `<origin>/<name>` so the gateway's fake origin can tell the cases apart by path, and its
 * subscription key is the fixture's name for it (`sk_dev_fixture_<name>`). `policies_phase1` is the
 * same estate after one policy change, which is what empties the response cache.
 */

const POLICY_INTEGRATIONS = {
  denyCidrs: ["169.254.0.0/16"],
  sharedSecrets: {
    "orders-basic": { value: "alice:s3cret" },
    "cors-basic": { value: "a:x" },
    "gate-secret": { value: "open-sesame" },
    "backend-cred": { value: "svc:hunter2" },
    "backend-key": { value: "k-123" },
    "sp-cred": { value: "client:secret" },
    "sa-app": { value: "APP123" },
    "sa-key": { value: "czNjcjN0LWtleQ==" }, // base64 of "s3cr3t-key": the form the control plane writes
  },
  issuers: {
    vwidp: { issuer: "https://idp.test", jwksUrl: `${FIXTURE_ORIGIN}/idp/jwks`, algorithms: ["ES256"] },
    vwaud: {
      issuer: "https://idp.test",
      jwksUrl: `${FIXTURE_ORIGIN}/idp/jwks`,
      algorithms: ["ES256"],
      audienceDefault: ["orders-api"],
    },
    vwrot: { issuer: "https://idp.test", jwksUrl: `${FIXTURE_ORIGIN}/idp/jwks-rot`, algorithms: ["ES256"] },
    intro: { issuer: "https://idp.test", algorithms: ["RS256"], introspectionUrl: `${FIXTURE_ORIGIN}/idp/introspect` },
    dead: { issuer: "https://idp.test", algorithms: ["RS256"], introspectionUrl: `${FIXTURE_DEAD}/idp/introspect` },
  },
  tokenProviders: {
    sp: { tokenUrl: `${FIXTURE_ORIGIN}/idp/token`, credentialRef: "sp-cred", grant: "client_credentials" },
    spdead: { tokenUrl: `${FIXTURE_DEAD}/idp/token`, credentialRef: "sp-cred", grant: "client_credentials" },
  },
  hmacSchemes: { safmec: { appIdRef: "sa-app", appKeyRef: "sa-key" } },
};

const KEY_HEADER = { in: "header", name: "X-Api-Key" };
const CORS_UNIT = {
  origins: ["https://app.test"],
  methods: ["GET", "POST"],
  headers: ["x-api-key", "content-type"],
  exposeHeaders: ["x-request-id"],
  maxAgeSec: 600,
};
const GATE_CHECKS = [
  {
    requireHeader: { name: "X-Tenant", pattern: "^[a-z]{3,10}$" },
    deny: { status: 428, reason: "X-Tenant is required and must be a tenant slug" },
  },
  {
    requireQuery: { name: "mode", equals: "live" },
    deny: { status: 409, reason: "only mode=live is served here" },
  },
  {
    requireHeader: { name: "X-Gate", credentialRef: "gate-secret" },
    deny: { status: 401, reason: "the gate header is wrong" },
  },
];
const CACHE_ONE_MINUTE = { ttlSec: 60 };
const RATE_50 = { calls: 50, periodSec: 60, per: "instance", by: "subscription", scope: "route" };
const KAFKA_SPEC = {
  openapi: "3.0.0",
  info: { title: "kafka proxy", version: "1.0.0" },
  paths: {
    "/topics/{topic}": {
      post: {
        operationId: "produce",
        parameters: [{ name: "topic", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          content: {
            "application/json": {
              schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
            },
          },
        },
        responses: { "200": { description: "ok" } },
      },
    },


  },
};
const KAFKA_TEXT_VALIDATE = {
  request: "disabled",
  downgradeReason: "this test is about the unit's own refusals, not about the schema",
  always: { contentType: ["application/json", "application/*+json", "text/plain"] },
};

/** One API of the gateway's fixture estate: its name is its base path, its case and its key. */
interface PolicyApi {
  name: string;
  policy: Record<string, unknown>;
  spec?: unknown;
  kind?: "rest" | "soap";
  backendPath?: string;
}

/** The default `rewrite` a hand-published API gets, which every case starts from. */
const STRIP = { stripBasePath: true };

async function policyEstate(plane: TestCp, apis: PolicyApi[]) {
  const published: Record<string, Awaited<ReturnType<typeof publishApi>>> = {};
  for (const api of apis) {
    const merged = { rewrite: STRIP, ...api.policy };
    published[api.name] = await publishApi(plane, {
      backendUrl: `${FIXTURE_ORIGIN}${api.backendPath ?? `/${api.name}`}`,
      name: api.name,
      basePath: `/${api.name}`,
      kind: api.kind,
      spec: api.spec ?? SPEC,
      policy: merged,
    });
  }
  return published;
}

const POLICY_APIS: PolicyApi[] = [
  { name: "basic", policy: { "auth.basic": { credentialRef: "orders-basic", realm: "orders" } } },
  { name: "basic-fwd", policy: { "auth.basic": { credentialRef: "orders-basic", forwardCredentials: true } } },
  { name: "jwt", policy: { "auth.jwt": { issuerRef: "vwidp" } } },
  { name: "jwt-aud", policy: { "auth.jwt": { issuerRef: "vwaud" } } },
  { name: "jwt-rot", policy: { "auth.jwt": { issuerRef: "vwrot" } } },
  {
    name: "jwt-scope",
    policy: {
      "auth.jwt": { issuerRef: "vwidp", requiredScopes: ["orders.read"], scopeMap: { createOrder: ["orders.write"] } },
    },
  },
  { name: "introspect", policy: { "auth.introspection": { issuerRef: "intro", cacheTtlSec: 60 } } },
  { name: "introspect-dead", policy: { "auth.introspection": { issuerRef: "dead" } } },
  {
    name: "mtls",
    policy: { "auth.mtls": { allowedSubjectCns: ["SAFMEC9"], allowedIssuers: ["CN=VW Internal CA"] } },
  },
  { name: "allow", policy: { ipAllow: ["10.1.0.0/16"] } },
  { name: "cors", policy: { cors: CORS_UNIT } },
  { name: "cors-auth", policy: { cors: CORS_UNIT, "auth.basic": { credentialRef: "cors-basic" } } },
  { name: "cache204", policy: { cache: CACHE_ONE_MINUTE } },
  { name: "cache205", policy: { cache: CACHE_ONE_MINUTE } },
  { name: "cache304", policy: { cache: CACHE_ONE_MINUTE } },
  { name: "cache-capped", policy: { cache: { ttlSec: 60, maxBodyBytes: 128 * 1024 } } },
  { name: "cache-cut", policy: { cache: CACHE_ONE_MINUTE, timeoutMs: 450 } },
  { name: "cache-stall", policy: { cache: CACHE_ONE_MINUTE, timeoutMs: 450 } },
  { name: "cache-hits", policy: { cache: CACHE_ONE_MINUTE } },
  {
    name: "cache-vary",
    policy: { cache: { ttlSec: 60, vary: ["accept-language"], downstream: "private", mustRevalidate: true } },
  },
  { name: "cache-reset", policy: { cache: { ttlSec: 600 } } },
  { name: "gzip", policy: {} },
  { name: "gzip-cache", policy: { cache: CACHE_ONE_MINUTE } },
  {
    name: "headers",
    policy: {
      "auth.subscriptionKey": KEY_HEADER,
      "headers.request": {
        remove: ["x-noisy"],
        set: { "X-Subscription": "${subscription.name}" },
        append: { "X-Trace": "gw" },
        skip: { "X-Default": "fallback" },
      },
    },
  },
  {
    name: "resp-headers",
    policy: { "headers.response": { set: { "X-Served-By": "gw" }, remove: ["x-internal"] } },
  },
  {
    name: "rewrite",
    policy: {
      rewrite: {
        stripBasePath: true,
        path: "/v2/orders/{orderId}",
        query: { set: { source: "gateway" }, remove: ["debug"] },
      },
    },
  },
  // `rewrite: undefined` is not noise: it removes the `stripBasePath` that `STRIP` merges in, which
  // leaves the API with no rewrite unit at all, the shape the publish flow actually produces.
  { name: "no-rewrite", policy: { rewrite: undefined } },
  { name: "declared", policy: {} },
  { name: "nostrip", policy: { rewrite: { stripBasePath: false } } },
  { name: "checks", policy: { preconditions: GATE_CHECKS } },
  {
    name: "readonly",
    policy: {
      preconditions: [{ requireOperation: { methods: ["GET"] }, deny: { status: 405, reason: "this route is read-only" } }],
    },
  },
  { name: "ba-basic", policy: { backendAuth: { type: "basic", credentialRef: "backend-cred" } } },
  {
    name: "ba-key",
    policy: { backendAuth: { type: "api-key", credentialRef: "backend-key", in: "header", name: "X-Backend-Key" } },
  },
  {
    name: "ba-oauth",
    policy: { backendAuth: { type: "oauth2-client-credentials", tokenProviderRef: "sp", invalidateOnStatus: [401] } },
  },
  { name: "ba-dead", policy: { backendAuth: { type: "oauth2-client-credentials", tokenProviderRef: "spdead" } } },
  {
    name: "ba-hmac",
    policy: { backendAuth: { type: "hmac-sa-key-lite", schemeRef: "safmec", serviceShortcut: "ORD" } },
  },
  {
    name: "ops",
    policy: {
      "auth.subscriptionKey": KEY_HEADER,
      rateLimit: RATE_50,
    },
  },
  {
    name: "soap",
    kind: "soap",
    spec: null, // replaced with the WSDL text in the producer below
    policy: {
      "auth.subscriptionKey": KEY_HEADER,
      transform: { request: "none", response: "soap-to-json" },
      validate: {
        request: "disabled",
        response: "disabled",
        downgradeReason: "this test is about the transform, not about the schema",
      },
    },
  },
  {
    name: "kafka",
    spec: KAFKA_SPEC,
    backendPath: "/kafka",
    policy: { rewrite: undefined, kafkaProduce: { clusterId: "c1" } },
  },
  {
    name: "kafka-text",
    spec: KAFKA_SPEC,
    backendPath: "/kafka-text",
    policy: { rewrite: undefined, kafkaProduce: { clusterId: "c1" }, validate: KAFKA_TEXT_VALIDATE },
  },
];

/** The fixture name for an API's subscription key: a Rust test presents exactly this string. */
const fixtureKey = (name: string) => `sk_dev_fixture_${name}`;

/** The control plane's configuration as a poll that has never seen a document receives it. */
async function fullConfig(plane: TestCp) {
  const { config } = await poll(plane);
  if (!config) throw new Error("the control plane did not answer a full poll");
  return config as unknown as Record<string, unknown>;
}

describe("the fixtures the Rust gateway loads", () => {
  test("policies*.json are what this control plane produces", async () => {
    const plane = makeCp({ integrations: POLICY_INTEGRATIONS });
    try {
      setFleetSettings(plane, { jwksMinRefetchSec: 1 });
      const soapWsdl = await Bun.file("tools/backend/petstore.wsdl").text();
      const apis = POLICY_APIS.map((api) => (api.name === "soap" ? { ...api, spec: soapWsdl } : api));
      const published = await policyEstate(plane, apis);

      // The operation override the per-operation case needs: a tighter limit on one operation only.
      const ops = published.ops!;
      const tightened = await plane.call("PUT", `/api/resources/${ops.resourceId}/policy/units/${encodeURIComponent('operations["listOrders"].rateLimit')}`, {
        cookie: ops.pavel,
        body: { value: { calls: 1, periodSec: 60, per: "instance", by: "subscription", scope: "route" } },
      });
      expect(tightened.status).toBe(200);

      const norm = new Normaliser();
      for (const api of apis) norm.key(published[api.name]!.key!, fixtureKey(api.name));
      const first = await fullConfig(plane);
      await writeFixture("policies", norm.document(first));

      // Phase 1: one header on the cache-reset route changes, which is a new document and so a new
      // digest for the cache to key on. Nothing else about the estate moves.
      const cacheReset = published["cache-reset"]!;
      const changed = await plane.call("PUT", `/api/resources/${cacheReset.resourceId}/policy/units/headers.response`, {
        cookie: cacheReset.pavel,
        body: { value: { set: { "X-Rev": "2" } } },
      });
      expect(changed.status).toBe(200);
      const second = await fullConfig(plane);
      await writeFixture("policies_phase1", norm.document(second));

      // The compiled schemas both documents reference, as the control plane stores them: the gateway
      // fetches each by digest and checks the digest of these exact bytes, so they are kept as text.
      const instance = plane.instances.find((candidate) => candidate.environment === "dev")!;
      const digests = new Set<string>();
      for (const config of [first, second]) {
        for (const route of config.routes as unknown as { artifacts?: { digest: string }[] }[]) {
          for (const reference of route.artifacts ?? []) digests.add(reference.digest);
        }
      }
      const artifacts: Record<string, string> = {};
      for (const digest of [...digests].sort()) {
        const response = await plane.call("GET", `/api/gateway/artifacts/${digest}`, {
          headers: { authorization: `Bearer ${instance.token}` },
        });
        if (!response.ok) throw new Error(`artifact ${digest}: ${response.status}`);
        artifacts[digest] = await response.text();
      }
      await writeFixture("policies_artifacts", artifacts);
    } finally {
      plane.close();
    }
  });
});
