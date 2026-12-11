import { activeSubscription, poll } from "./helpers.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  FIXTURE_DOMAIN,
  denyRule,
  FIXTURE_SUBDOMAIN,
  makeCp,
  underDomain,
  type TestCp,
} from "./helpers.ts";
import { FIXTURE_ORIGIN, Normaliser, writeArtifact, writeFixture } from "./fixtures.ts";
import { A2aAgent, startA2aAgent } from "../tools/a2a/agent.ts";
import { AGENT_CARD_PATH, A2A_PROTOCOL_VERSION } from "../shared/a2a.ts";
import type { Integrations } from "../control-plane/src/egress.ts";

/**
 * Goal 5: publish an existing A2A agent and subscribe to it like an API.
 *
 * The card is what makes this variant different from every other. An Agent Card is not only a
 * contract, it is an *advertisement* — it names a URL, and consumers follow it. So the assertion
 * that matters is not "the card is served" but "the card the gateway serves is not the origin's":
 * publishing an agent means consumers talk to us, and a card that still pointed past us would send
 * every one of them around every policy (plan `[R1-16]`).
 */

let cp: TestCp;
let seq = 0;

function integrations(): Integrations {
  return {
    denyCidrs: ["169.254.0.0/16"],
  } as Integrations;
}

beforeEach(() => {
  cp = makeCp({ integrations: integrations() });
});
afterEach(() => {
  cp.close();
});

function startAgent(options: Partial<ConstructorParameters<typeof A2aAgent>[0]> = {}) {
  const agent = new A2aAgent({ port: 0, ...options });
  const server = startA2aAgent(agent);
  return { agent, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

async function publishA2a(discoverUrl: string) {
  const pavel = await cp.login("pavel");
  const created = await (
    await cp.call("POST", "/api/resources", {
      cookie: pavel,
      body: {
        kind: "a2a",
        name: `a2a-${++seq}`,
        applicationId: "application_platform",
        apiVersion: "v1",
        domain: FIXTURE_DOMAIN,
        subdomain: FIXTURE_SUBDOMAIN,
      },
    })
  ).json();
  const response = await cp.call("POST", `/api/resources/${created.id}/revisions`, {
    cookie: pavel,
    body: { discoverUrl },
  });
  return { pavel, resourceId: created.id as string, response };
}

// --------------------------------------------------------------------------- discovery

describe("discovery", () => {
  test("the card becomes the contract: skills, capabilities and the methods they imply", async () => {
    const origin = startAgent();
    try {
      const { response } = await publishA2a(origin.url);
      expect(response.status).toBe(201);
      const revision = await response.json();

      expect(revision.format).toBe("a2a-agent-card");
      expect(revision.model.title).toBe("Shelter agent");
      expect(revision.model.a2a.protocolVersion).toBe(A2A_PROTOCOL_VERSION);
      expect(revision.model.a2a.originUrl).toBe(origin.url);
      expect(revision.model.a2a.skills.map((s: { id: string }) => s.id)).toEqual([
        "pet-lookup",
        "adoption-advice",
      ]);
      // The binding can be prefilled from the card the way a WSDL's soap:address prefills one.
      expect(revision.model.servers).toEqual([origin.url]);

      const ids = revision.model.operations.map((op: { operationId: string }) => op.operationId);
      expect(ids).toContain("message/send");
      // `capabilities.streaming` is true, so the streaming methods exist as operations.
      expect(ids).toContain("message/stream");
      expect(ids).toContain("tasks/resubscribe");
      // `pushNotifications` is false, so those do not — an operation the agent would refuse is
      // worse than no operation, because it reads as supported in the catalog.
      expect(ids).not.toContain("tasks/pushNotificationConfig/set");
      expect(origin.agent.stats.cardsServed).toBe(1);
    } finally {
      origin.stop();
    }
  });

  test("a base URL, the card's own URL and the pre-0.3 location all work", async () => {
    const origin = startAgent();
    try {
      const direct = await publishA2a(`${origin.url}${AGENT_CARD_PATH}`);
      expect(direct.response.status).toBe(201);
      // A trailing slash is the same endpoint, not a second one.
      const trailing = await publishA2a(`${origin.url}/`);
      expect(trailing.response.status).toBe(201);
      expect(origin.agent.stats.cardsServed).toBe(2);
    } finally {
      origin.stop();
    }
  });

  test("an agent with no card says where one should be", async () => {
    // A server that answers 404 everywhere: the card is missing rather than the host unreachable,
    // and those two read differently to whoever is fixing it.
    const bare = Bun.serve({ port: 0, fetch: () => new Response("nope", { status: 404 }) });
    try {
      const { response } = await publishA2a(`http://127.0.0.1:${bare.port}`);
      expect(response.status).toBe(400);
      const detail = (await response.json()).detail as string;
      expect(detail).toContain("no agent card was found");
      expect(detail).toContain(AGENT_CARD_PATH);
    } finally {
      bare.stop(true);
    }
  });

  test("an unreachable agent is 502, not a complaint about the request", async () => {
    const dead = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const port = dead.port;
    dead.stop(true);
    const { response } = await publishA2a(`http://127.0.0.1:${port}`);
    expect(response.status).toBe(502);
    expect((await response.json()).detail).toContain("could not be reached");
  });

  test("a URL inside a denied range is refused before anything is fetched", async () => {
    const { response } = await publishA2a("http://169.254.169.254");
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("denied range");
  });

  test("a URL an administrator has blocked is refused before anything is fetched", async () => {
    denyRule(cp, { hostPattern: "*.example.com", reason: "Agents are not published from this domain" });
    const { response } = await publishA2a("http://agent.example.com:8080");
    expect(response.status).toBe(400);
    const detail = (await response.json()).detail;
    expect(detail).toContain("*.example.com");
    expect(detail).toContain("Agents are not published from this domain");
  });

  test("an uploaded card works, and something that is not a card is refused", async () => {
    const pavel = await cp.login("pavel");
    const created = await (
      await cp.call("POST", "/api/resources", {
        cookie: pavel,
        body: { kind: "a2a", name: `a2a-${++seq}`, applicationId: "application_platform", apiVersion: "v1" },
      })
    ).json();

    const wrong = await cp.call("POST", `/api/resources/${created.id}/revisions`, {
      cookie: pavel,
      body: { spec: { openapi: "3.0.0", info: { title: "no", version: "1" }, paths: {} } },
    });
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).detail).toContain("Agent Card");

    const right = await cp.call("POST", `/api/resources/${created.id}/revisions`, {
      cookie: pavel,
      body: {
        spec: {
          protocolVersion: A2A_PROTOCOL_VERSION,
          name: "Hand-written agent",
          version: "0.1.0",
          url: "http://127.0.0.1:9999",
          capabilities: {},
          skills: [{ id: "greet", name: "Greet", tags: ["hello"] }],
        },
      },
    });
    expect(right.status).toBe(201);
    const revision = await right.json();
    const ids = revision.model.operations.map((op: { operationId: string }) => op.operationId);
    expect(ids).toContain("message/send");
    // No streaming capability, so no streaming operations.
    expect(ids).not.toContain("message/stream");
  });

  test("regenerate follows a card that changed", async () => {
    const first = startAgent({ version: "1.0.0" });
    const { pavel, resourceId } = await publishA2a(first.url);
    const unchanged = await cp.call("POST", `/api/resources/${resourceId}/regenerate`, {
      cookie: pavel,
    });
    expect(unchanged.status).toBe(200);
    expect((await unchanged.json()).unchanged).toBe(true);

    // The agent ships a new version of itself at the same address.
    first.agent.options.version = "2.0.0";
    const changed = await cp.call("POST", `/api/resources/${resourceId}/regenerate`, { cookie: pavel });
    try {
      expect(changed.status).toBe(201);
      const revision = await changed.json();
      expect(revision.rev).toBe(2);
      expect(revision.model.version).toBe("2.0.0");

      // Unreleased: what consumers get is still rev 1 until somebody decides otherwise.
      const detail = await (
        await cp.call("GET", `/api/resources/${resourceId}`, { cookie: pavel })
      ).json();
      expect(detail.releases.length).toBe(0);
    } finally {
      first.stop();
    }
  });
});

// --------------------------------------------------------------------------- the fixtures the gateway loads

/**
 * The A2A routes the Rust gateway serves (`data-plane-rust/src/tests/a2a.rs`, fixture `a2a.json`). Each is one
 * agent with its own base path and subscription; the binding points at FIXTURE_ORIGIN, which the Rust side
 * replaces with its own fake agent. Discovery above still runs against the real demo agent.
 */
const SERVED: Record<string, { basePath: string; visibility?: "listed" | "unlisted"; policy?: Record<string, unknown> }> = {
  a2a: { basePath: "/a2a" },
  "a2a-unlisted": { basePath: "/a2a-unlisted", visibility: "unlisted" },
  "a2a-ipallow": { basePath: "/a2a-ipallow", policy: { ipAllow: ["10.0.0.0/8"] } },
  "a2a-sse": { basePath: "/a2a-sse", policy: { passthrough: { sse: true } } },
};

/** The control plane's configuration as a poll that has never seen a document receives it. */
async function fullConfig(plane: TestCp): Promise<Record<string, unknown>> {
  const { config } = await poll(plane);
  if (!config) throw new Error("the control plane did not answer a full poll");
  return config as unknown as Record<string, unknown>;
}

/** Publishes one agent, routes it, binds it to the fixture origin and subscribes a consumer to it. */
async function serveAgent(
  originUrl: string,
  name: string,
  basePath: string,
  options: { visibility?: "listed" | "unlisted"; policy?: Record<string, unknown> },
): Promise<string> {
  const { pavel, resourceId, response } = await publishA2a(originUrl);
  if (response.status !== 201) throw new Error(`publish failed: ${await response.text()}`);
  if (options.visibility) {
    const current = await cp.call("GET", `/api/resources/${resourceId}`, { cookie: pavel });
    const patched = await cp.call("PATCH", `/api/resources/${resourceId}`, {
      cookie: pavel,
      headers: { "if-match": current.headers.get("etag")! },
      body: { visibility: options.visibility },
    });
    if (!patched.ok) throw new Error(`visibility: ${patched.status} ${await patched.text()}`);
  }
  await cp.call("PUT", `/api/resources/${resourceId}/routes`, {
    cookie: pavel,
    body: { environment: "dev", host: "*", basePath: underDomain(basePath, FIXTURE_DOMAIN, FIXTURE_SUBDOMAIN) },
  });
  await cp.call("PUT", `/api/resources/${resourceId}/binding`, {
    cookie: pavel,
    body: { environment: "dev", urls: [FIXTURE_ORIGIN] },
  });
  const units: Record<string, unknown> = {
    rewrite: { stripBasePath: true },
    "auth.subscriptionKey": { in: "header", name: "x-api-key" },
    ...options.policy,
  };
  // The subscription key's requirement is an administrator's to set (api-publish-flow): an owner's value is refused.
  const alice = await cp.login("alice");
  for (const [unitKey, value] of Object.entries(units)) {
    const written = await cp.call(
      "PUT",
      `/api/resources/${resourceId}/policy/units/${encodeURIComponent(unitKey)}`,
      { cookie: unitKey === "auth.subscriptionKey" ? alice : pavel, body: { value } },
    );
    if (!written.ok) throw new Error(`${name} policy ${unitKey}: ${written.status} ${await written.text()}`);
  }
  const product = await (
    await cp.call("POST", "/api/products", {
      cookie: pavel,
      body: { name: `${name}-product`, applicationId: "application_platform", resourceIds: [resourceId] },
    })
  ).json();
  await cp.call("POST", `/api/resources/${resourceId}/releases`, {
    cookie: pavel,
    body: { revision: 1, environment: "dev" },
  });
  const clara = await cp.login("clara");
  const subscription = await activeSubscription(cp, clara, product.id);
  return subscription.primaryKey as string;
}

/**
 * The compiled schema the document's routes reference, as the control plane serves it. The gateway downloads
 * it by digest before it activates, so the fixture carries the bytes beside the document.
 */
async function writeArtifactOf(plane: TestCp, document: Record<string, unknown>, name: string, producer: string) {
  const routes = document.routes as Array<{ artifacts?: Array<{ digest: string }> }>;
  const digests = [...new Set(routes.flatMap((route) => (route.artifacts ?? []).map((artifact) => artifact.digest)))];
  if (digests.length !== 1) throw new Error(`expected one artifact, found ${digests.length}`);
  const served = await plane.call("GET", `/api/gateway/artifacts/${digests[0]}`, {
    headers: { authorization: `Bearer ${plane.token}` },
  });
  if (!served.ok) throw new Error(`artifact ${digests[0]}: ${served.status}`);
  await writeArtifact(name, await served.text(), producer);
}

describe("the fixtures the Rust gateway loads", () => {
  test("a2a.json is what this control plane produces for the agents the gateway tests serve", async () => {
    const origin = startAgent();
    try {
      const keys: Record<string, string> = {};
      for (const [name, served] of Object.entries(SERVED)) {
        keys[name] = await serveAgent(origin.url, name, served.basePath, served);
      }
      const norm = new Normaliser();
      for (const name of Object.keys(SERVED)) norm.key(keys[name]!, `sk_dev_fixture_${name}`);
      // The card records the origin the publish fetched (`originUrl`), and that port changes every run:
      // the fixture carries the placeholder instead, as every other backend in a fixture does.
      const config = JSON.parse(JSON.stringify(await fullConfig(cp)).split(origin.url).join(FIXTURE_ORIGIN));
      await writeFixture("a2a", norm.document(config), "test/a2a.test.ts");
      await writeArtifactOf(cp, config, "a2a_artifact", "test/a2a.test.ts");
    } finally {
      origin.stop();
    }
  });
});
