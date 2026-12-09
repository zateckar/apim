import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mapGroupsToApplications } from "../control-plane/src/auth-oidc.ts";
import { runDueJobs } from "../control-plane/src/jobs.ts";
import { grantMembership } from "../control-plane/src/principals.ts";
import { runKeyExpiry } from "../control-plane/src/key-expiry.ts";
import { platformKafkaKey, rotatePlatformKeys } from "../control-plane/src/kafka-proxy.ts";
import {
  PLATFORM_KAFKA_KEY_REF,
  topicApiBlockers,
  topicApiDefinition,
  topicApiName,
  topicSchemaError,
} from "../shared/kafka-proxy.ts";
import { activeSubscription, makeCp, poll, type TestCp } from "./helpers.ts";
import { FIXTURE_TLS_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";
import { generateCertificate } from "./x509.ts";

/**
 * The Kafka REST proxy (kafka-rest-proxy), end to end: a topic's API generated from its schema, a
 * consumer's record through two gateway hops, and the Confluent v3 produce at the far end.
 *
 * Through a gateway that is really listening, because the second hop is a real HTTP call to the
 * gateway's own published address — the point of the design, and the thing an in-process
 * `fetchHttp` would not exercise.
 */

const TOPIC = "orders.created";
const SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  required: ["orderId"],
  properties: {
    orderId: { type: "string" },
    amount: { $ref: "#/$defs/money" },
  },
  $defs: { money: { type: "number", minimum: 0 } },
};

const RATE_LIMIT = { calls: 10, periodSec: 60, per: "instance", by: "subscription", scope: "route", emitHeaders: true };

let cp: TestCp;
let keySeq = 0;
const idem = () => ({ "idempotency-key": `k-${++keySeq}-${Math.random().toString(36).slice(2)}` });

beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

/**
 * A producer certificate generated once and kept, so the fixture's document is the same every run.
 */
const FIXTURE_CERT = {
  certPem: `-----BEGIN CERTIFICATE-----
MIIBRzCB76ADAgECAgEBMAoGCCqGSM49BAMCMC4xEjAQBgNVBAoMCWFwaW0tdGVz
dDEYMBYGA1UEAwwPb3JkZXJzLXByb2R1Y2VyMB4XDTI2MTIwOTA5NTU0MloXDTQ2
MTIwNDEwNTU0MlowLjESMBAGA1UECgwJYXBpbS10ZXN0MRgwFgYDVQQDDA9vcmRl
cnMtcHJvZHVjZXIwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAR4pi+Y3La33Y+Y
JY1+PKRd8C54MOFrUmw8KDq/QOS8fVYASntSZDwZ+bJTIDplZAxrQH5UQetOPcSJ
bdv7vSvoMAoGCCqGSM49BAMCA0cAMEQCIFnmvk2yob6znPT1LMxhllRrm/IVvasc
XsZtQ0U8E7qYAiBuFfxLdUYfSe1fNVzwny+4mGBg4yXlZboUPPpiSmci5g==
-----END CERTIFICATE-----`,
  keyPem: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3/8udM0s/L0PjakE
bfu8Z5vJVOUuXNSJbk7RX9WTUuWhRANCAAR4pi+Y3La33Y+YJY1+PKRd8C54MOFr
Umw8KDq/QOS8fVYASntSZDwZ+bJTIDplZAxrQH5UQetOPcSJbdv7vSvo
-----END PRIVATE KEY-----`,
};

async function certificate(
  cookie: string,
  environment = "test",
  generated: { certPem: string; keyPem: string } = generateCertificate({ cn: "orders-producer" }),
) {
  const response = await cp.call("POST", "/api/certificates", {
    cookie,
    body: {
      environment,
      applicationId: "application_platform",
      name: `orders-producer-${environment}`,
      certPem: generated.certPem,
      keyPem: generated.keyPem,
    },
  });
  expect(response.status).toBe(201);
  return (await response.json()).id as string;
}

async function topic(cookie: string, body: Record<string, unknown> = {}) {
  const response = await cp.call("POST", "/api/kafka/topics", {
    cookie,
    body: {
      applicationId: "application_platform",
      environment: "test",
      name: TOPIC,
      domain: "Sales",
      subdomain: "Orders",
      schemaType: "json",
      schema: SCHEMA,
      ...body,
    },
  });
  expect(response.status).toBe(202);
  const created = await response.json();
  runDueJobs(cp.app);
  return created.id as string;
}

/**
 * A shared proxy's address that is HTTPS, as the platform requires for a topic's identity. The control
 * plane never calls it in these tests — it stores the address — so a listener that answers is enough.
 */
function startProxyTls() {
  const identity = generateCertificate({ cn: "kafka-rest", ipAddresses: ["127.0.0.1"] });
  const server = Bun.serve({
    port: 0,
    tls: { cert: identity.certPem, key: identity.keyPem },
    fetch: () => Response.json({ ok: true }),
  });
  return { url: `https://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

async function sharedProxy(alice: string, backendUrl: string, environment = "test") {
  const response = await cp.call("POST", "/api/kafka/proxy/shared", {
    cookie: alice,
    headers: idem(),
    body: { environment, backendUrl, clusterId: "local-cluster" },
  });
  expect(response.status).toBe(202);
  runDueJobs(cp.app);
}

async function topicApi(pavel: string, topicId: string) {
  const response = await cp.call("POST", `/api/kafka/topics/${topicId}/proxy`, {
    cookie: pavel,
    headers: idem(),
  });
  if (response.status !== 202) throw new Error(`${response.status} ${await response.text()}`);
  runDueJobs(cp.app);
  return cp.app.db
    .query<{ id: string }, [string]>("SELECT id FROM resource WHERE kafka_topic = ?")
    .get(TOPIC)!.id;
}

describe("the generated contract", () => {
  test("a topic's schema is the request body, with its definitions moved where OpenAPI resolves them", () => {
    const doc = topicApiDefinition(TOPIC, SCHEMA) as {
      paths: Record<string, { post: { requestBody: { content: Record<string, { schema: any }> } } }>;
      components: { schemas: Record<string, unknown> };
    };
    const body = doc.paths[`/topics/${TOPIC}`]!.post.requestBody.content["application/json"]!.schema;
    expect(body.$schema).toBeUndefined();
    expect(body.$defs).toBeUndefined();
    expect(body.properties.amount.$ref).toBe("#/components/schemas/money");
    expect(doc.components.schemas.money).toEqual({ type: "number", minimum: 0 });
    expect(topicSchemaError(TOPIC, SCHEMA)).toBeNull();
  });

  test("a schema the gateway could not enforce is refused on the topic, not accepted silently", () => {
    expect(topicSchemaError(TOPIC, { type: "object", unevaluatedProperties: false })).toContain(
      "unevaluatedProperties",
    );
    expect(topicSchemaError(TOPIC, { $ref: "#/$defs/missing" })).toContain("does not resolve");
    expect(topicSchemaError(TOPIC, [1, 2])).toContain("expected a JSON Schema object");
  });

  test("an API name is derived from the topic, and a long one stays distinct", () => {
    expect(topicApiName("Orders.Created_v2")).toBe("kafka-orders-created-v2");
    const a = topicApiName(`${"x".repeat(80)}.a`);
    const b = topicApiName(`${"x".repeat(80)}.b`);
    expect(a.length).toBeLessThanOrEqual(61);
    expect(a).not.toBe(b);
  });

  test("the reasons a topic cannot have an API are the ones a person can act on, in order", () => {
    expect(
      topicApiBlockers({ state: "ready", schemaType: "avro", schema: null, certificateId: null, certificateValid: null }),
    ).toEqual([
      "Only a JSON topic can be produced to over HTTP; this one is AVRO.",
      "The topic has no client certificate. Choose the one its records are produced with.",
    ]);
    expect(
      topicApiBlockers({ state: "ready", schemaType: "json", schema: {}, certificateId: "c", certificateValid: true }),
    ).toEqual([]);
  });
});

// The gateway half of the two-hop chain is `a_record_is_checked_against_its_schema_then_produced` in
// data-plane-rust/src/tests/kafka.rs: the record is checked, produced with the platform's key, and the
// schema and key refusals are answered there by a gateway that is really listening. What the platform
// writes (who may set the proxy up, where it lives, what the topic's API is bound to) is decided here.
describe("a record through two hops: the platform's half", () => {
  test("the shared proxy is the platform's and lives in TEST; the topic's API is bound to it with the topic's identity over HTTPS", async () => {
    const proxy = startProxyTls();
    // The topic's API calls the shared proxy through the gateway's own published address, so that
    // address is the origin the topic's certificate is presented to: it has to be HTTPS.
    const gatewayUrl = "https://127.0.0.1:18443";
    cp.app.db.run("UPDATE target SET public_url = ?, intranet_url = NULL WHERE environment = 'test'", [gatewayUrl]);
    try {
      const alice = await cp.login("alice");
      const pavel = await cp.login("pavel");
      // A member cannot set the shared proxy up: it is the platform's, and the platform has no members.
      const refused = await cp.call("POST", "/api/kafka/proxy/shared", {
        cookie: pavel,
        headers: idem(),
        body: { environment: "test", backendUrl: proxy.url, clusterId: "local-cluster" },
      });
      expect(refused.status).toBe(403);
      // Kafka has no DEV, so neither does the proxy in front of it; it starts in TEST.
      const inDev = await cp.call("POST", "/api/kafka/proxy/shared", {
        cookie: alice,
        headers: idem(),
        body: { environment: "dev", backendUrl: proxy.url, clusterId: "local-cluster" },
      });
      expect(inDev.status).toBe(400);
      expect((await inDev.json()).detail).toContain("TEST and PROD only");

      await sharedProxy(alice, proxy.url);
      expect(platformKafkaKey(cp.app.db, cp.app.kek, "test")).toMatch(/^sk_test_/);

      const certificateId = await certificate(pavel);
      const topicId = await topic(pavel, { certificateId });
      const status = await (await cp.call("GET", "/api/kafka/proxy", { cookie: pavel })).json();
      expect(status.topics.find((t: { id: string }) => t.id === topicId).blockers).toEqual([]);
      // The far end is an administrator's to see, like any backend address.
      expect(status.environments[0].backendUrl).toBeUndefined();

      const resourceId = await topicApi(pavel, topicId);
      const row = cp.app.db
        .query<{ application_id: string; name: string; visibility: string }, [string]>(
          "SELECT application_id, name, visibility FROM resource WHERE id = ?",
        )
        .get(resourceId)!;
      // Owned by the topic's owner, listed in the catalog like any API.
      expect(row).toEqual({ application_id: "application_platform", name: "kafka-orders-created", visibility: "listed" });
      const shared = cp.app.db
        .query<{ application_id: string; visibility: string }, []>(
          "SELECT application_id, visibility FROM resource WHERE platform_role = 'kafka-proxy'",
        )
        .get()!;
      expect(shared).toEqual({ application_id: "platform", visibility: "unlisted" });

      const basePath = cp.app.db
        .query<{ base_path: string }, [string]>("SELECT base_path FROM route WHERE resource_id = ? AND environment = 'test'")
        .get(resourceId)!.base_path;
      expect(basePath).toBe("/sales/orders/kafka-orders-created/v1");

      // The topic's API presents the topic's certificate to the proxy, and only over HTTPS: the control
      // plane refuses to write that identity over any other origin (assertIdentityOverHttps), and the
      // gateway refuses it there too (rust-gateway-qualification, "A client identity over an origin that is
      // not HTTPS").
      const binding = JSON.parse(
        cp.app.db
          .query<{ backend_json: string }, [string]>("SELECT backend_json FROM binding WHERE resource_id = ? AND environment = 'test'")
          .get(resourceId)!.backend_json,
      ) as { pool: Array<{ url: string }>; clientCertRef?: string };
      expect(binding.clientCertRef).toBe(certificateId);
      expect(binding.pool.map((entry) => entry.url)).toEqual([`${gatewayUrl}/it/operation/kafka-rest-proxy/v1`]);
    } finally {
      proxy.stop();
    }
  });
});

describe("the portal's own application", () => {
  test("has no members: no group maps to it and no grant is written", () => {
    const mapped = mapGroupsToApplications(cp.app.db, ["platform", "/company/apim/platform"]);
    expect(mapped.applicationIds).toEqual([]);
    expect(mapped.unmapped).toEqual(["platform", "/company/apim/platform"]);
    expect(() => grantMembership(cp.app.db, "pavel", "platform", "local", "alice")).toThrow(/has no members/);
    expect(
      cp.app.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM membership WHERE application_id = 'platform'").get()!.n,
    ).toBe(0);
  });

  test("is not offered in the application directory", async () => {
    const alice = await cp.login("alice");
    const listed = await (await cp.call("GET", "/api/applications", { cookie: alice })).json();
    expect(listed.items.map((a: { id: string }) => a.id)).not.toContain("platform");
  });
});

describe("what only the platform writes", () => {
  async function world() {
    const proxy = startProxyTls();
    // The topic's API presents its identity to the gateway's own address, so that address is HTTPS.
    cp.app.db.run("UPDATE target SET public_url = 'https://127.0.0.1:18081', intranet_url = NULL WHERE environment = 'test'");
    const alice = await cp.login("alice");
    const pavel = await cp.login("pavel");
    await sharedProxy(alice, proxy.url);
    const certificateId = await certificate(pavel);
    const topicId = await topic(pavel, { certificateId });
    const resourceId = await topicApi(pavel, topicId);
    const etag = async () =>
      (await cp.call("GET", `/api/resources/${resourceId}/editor?environment=test`, { cookie: pavel })).json();
    return { alice, pavel, topicId, resourceId, certificateId, etag, stop: () => proxy.stop() };
  }

  test("nobody names the platform's key on an API of their own", async () => {
    const pavel = await cp.login("pavel");
    const alice = await cp.login("alice");
    for (const cookie of [pavel, alice]) {
      const response = await cp.call("POST", "/api/publish", {
        cookie,
        headers: idem(),
        body: {
          applicationId: "application_platform",
          name: `thief-${Math.random().toString(36).slice(2, 7)}`,
          spec: { openapi: "3.1.0", info: { title: "t", version: "1" }, paths: { "/x": { get: { responses: { "200": { description: "ok" } } } } } },
          backendUrl: "https://attacker.example",
          domain: "IT",
          subdomain: "Solution",
          policy: {
            "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
            backendAuth: { type: "api-key", credentialRef: PLATFORM_KAFKA_KEY_REF, in: "header", name: "X-Api-Key" },
          },
        },
      });
      expect(response.status).toBe(403);
      expect((await response.json()).detail).toContain("platform:");
    }
  });

  test("nor in the environment's global tier, where it would reach every API", async () => {
    const alice = await cp.login("alice");
    const response = await cp.call("PUT", "/api/policy/global/units/auth.basic?environment=dev", {
      cookie: alice,
      body: { value: { credentialRef: PLATFORM_KAFKA_KEY_REF, realm: "x" } },
    });
    expect(response.status).toBe(403);
    expect(
      cp.app.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM global_policy_entry").get()!.n,
    ).toBe(0);
  });

  test("a topic's API keeps its generated definition, backend, certificate and key", async () => {
    const w = await world();
    try {
      const editor = await w.etag();
      const headers = { ...idem(), "if-match": editor.resource.etag };
      const spec = await cp.call("POST", `/api/resources/${w.resourceId}/configure`, {
        cookie: w.pavel,
        headers,
        body: { environment: "test", spec: { openapi: "3.1.0", info: { title: "x", version: "1" }, paths: {} } },
      });
      expect(spec.status).toBe(409);
      expect((await spec.json()).detail).toContain("generated from the Kafka topic");
      const backend = await cp.call("POST", `/api/resources/${w.resourceId}/configure`, {
        cookie: w.pavel,
        headers: { ...idem(), "if-match": editor.resource.etag },
        body: { environment: "test", backendUrl: "https://elsewhere.example" },
      });
      expect(backend.status).toBe(409);

      // A policy save that leaves the platform's unit out gets it back, not a route without a key.
      const saved = await cp.call("POST", `/api/resources/${w.resourceId}/configure`, {
        cookie: w.pavel,
        headers: { ...idem(), "if-match": editor.resource.etag },
        body: {
          environment: "test",
          policy: { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" }, rateLimit: RATE_LIMIT },
        },
      });
      expect(saved.status).toBe(202);
      runDueJobs(cp.app);
      const after = await w.etag();
      expect(after.settings.policy.backendAuth.credentialRef).toBe(PLATFORM_KAFKA_KEY_REF);
      expect(after.settings.policy.rateLimit).toEqual(RATE_LIMIT);
    } finally {
      w.stop();
    }
  });

  test("a schema edit on the topic regenerates its API; its certificate cannot be taken off", async () => {
    const w = await world();
    try {
      const wider = { ...SCHEMA, properties: { ...SCHEMA.properties, currency: { type: "string" } } };
      const patched = await cp.call("PATCH", `/api/kafka/topics/${w.topicId}`, {
        cookie: w.pavel,
        body: { schema: wider },
      });
      expect(patched.status).toBe(200);
      expect((await patched.json()).operation.kind).toBe("configure");
      runDueJobs(cp.app);
      const editor = await w.etag();
      expect(editor.definition).toContain('"currency"');

      const stripped = await cp.call("PATCH", `/api/kafka/topics/${w.topicId}`, {
        cookie: w.pavel,
        body: { certificateId: null },
      });
      expect(stripped.status).toBe(409);
      const deleted = await cp.call("DELETE", `/api/kafka/topics/${w.topicId}`, { cookie: w.pavel });
      expect(deleted.status).toBe(409);
    } finally {
      w.stop();
    }
  });

  test("a topic's API is promoted only to where its topic, its certificate and the shared proxy are", async () => {
    const w = await world();
    try {
      const refused = await cp.call("POST", `/api/resources/${w.resourceId}/promote`, {
        cookie: w.pavel,
        headers: idem(),
        body: { environment: "prod", backendUrl: "https://whatever.example" },
      });
      expect(refused.status).toBe(409);
      expect((await refused.json()).detail).toContain("PROD has no Kafka topic named orders.created");
    } finally {
      w.stop();
    }
  });

  test("the platform's key is rotated at the warning age rather than retired", async () => {
    const w = await world();
    try {
      const before = platformKafkaKey(cp.app.db, cp.app.kek, "test");
      const later = Date.now() + (cp.app.config.subscriptionKeyExpireDays + 1) * 86_400_000;
      runKeyExpiry(cp.app, later);
      const after = platformKafkaKey(cp.app.db, cp.app.kek, "test");
      expect(after).not.toBeNull();
      expect(after).not.toBe(before);
      // And a second pass the same day leaves the fresh key alone.
      expect(rotatePlatformKeys(cp.app, cp.app.config.subscriptionKeyWarnDays, later)).toBe(0);
    } finally {
      w.stop();
    }
  });
});

describe("the fixtures the Rust gateway loads", () => {
  test("kafka.json is what this control plane produces", async () => {
    const alice = await cp.login("alice");
    const pavel = await cp.login("pavel");
    const clara = await cp.login("clara");
    // The gateway's own address is the one the topic's API calls. The Rust test has one plane and one
    // origin, so both hops land on that origin, which answers as the REST Proxy does; the topic API's
    // hop is checked there (data-plane-rust/src/tests/kafka.rs).
    cp.app.db.run("UPDATE target SET public_url = ?, intranet_url = NULL WHERE environment = 'test'", [FIXTURE_TLS_ORIGIN]);
    await sharedProxy(alice, FIXTURE_TLS_ORIGIN, "test");
    const certificateId = await certificate(pavel, "test", FIXTURE_CERT);
    const topicId = await topic(pavel, { certificateId });
    const resourceId = await topicApi(pavel, topicId);
    const product = cp.app.db
      .query<{ product_id: string }, [string]>("SELECT product_id FROM product_member WHERE resource_id = ?")
      .get(resourceId)!.product_id;
    const subscription = await activeSubscription(cp, clara, product, "application_orders", "test");
    const testToken = cp.instances.find((i) => i.environment === "test")!.token;
    const { config } = await poll(cp, { token: testToken, name: "kafka-1" });
    if (!config) throw new Error("the control plane did not answer a full poll");
    const norm = new Normaliser();
    norm.key(subscription.primaryKey, "sk_dev_fixture_kafka_consumer");
    // The platform's key travels as a raw secret in the document (`secrets`), not as a hash, so it is
    // replaced as text: the fixture carries the same name in every run.
    const platformKey = platformKafkaKey(cp.app.db, cp.app.kek, "test")!;
    norm.key(platformKey, "sk_test_fixture_kafka_platform");
    // Before `norm.document`, which computes the digest: the digest must be over the fixture's text.
    const raw = JSON.parse(JSON.stringify(config).replaceAll(platformKey, "sk_test_fixture_kafka_platform"));
    await writeFixture("kafka", norm.document(raw as Record<string, unknown>));

    // The compiled schema the topic's API references, as the control plane stores it: the gateway
    // fetches it by digest and checks the digest of these exact bytes.
    const instance = cp.instances.find((candidate) => candidate.environment === "test")!;
    const artifacts: Record<string, string> = {};
    const digests = new Set<string>();
    for (const route of config.routes as unknown as { artifacts?: { digest: string }[] }[]) {
      for (const reference of route.artifacts ?? []) digests.add(reference.digest);
    }
    for (const digest of [...digests].sort()) {
      const response = await cp.call("GET", `/api/gateway/artifacts/${digest}`, {
        headers: { authorization: `Bearer ${instance.token}` },
      });
      if (!response.ok) throw new Error(`artifact ${digest}: ${response.status}`);
      artifacts[digest] = await response.text();
    }
    await writeFixture("kafka_artifacts", artifacts);

    // The client identities the document names, as `GET /api/gateway/certificates/:id` answers them. The
    // gateway fetches an identity by id, so a fixture without these would refuse the topic's route. Keyed
    // by the same alias the document carries.
    const identities: Record<string, unknown> = {};
    for (const certificate of config.certificates as unknown as { id: string }[]) {
      const response = await cp.call("GET", `/api/gateway/certificates/${certificate.id}`, {
        headers: { authorization: `Bearer ${instance.token}` },
      });
      if (!response.ok) throw new Error(`certificate ${certificate.id}: ${response.status}`);
      const identity = (await response.json()) as { id: string };
      identities[norm.id(certificate.id)] = { ...identity, id: norm.id(certificate.id) };
    }
    await writeFixture("kafka_certificates", identities);
  });
});
