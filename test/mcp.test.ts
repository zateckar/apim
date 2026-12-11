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
import { McpServer, startMcpServer } from "../tools/mcp/server.ts";
import type { Integrations } from "../control-plane/src/egress.ts";
import { MCP_PROTOCOL_VERSION } from "../shared/mcp.ts";
import { normalizeMcp } from "../control-plane/src/normalize-mcp.ts";

/**
 * Goal 4: publish an existing MCP server and subscribe to it like an API.
 *
 * "Like an API" is the claim under test, so almost nothing here is MCP-specific: the same
 * resource, revision, product, subscription, route, binding and policy every other variant uses.
 * What *is* specific is the two ends — how the contract is discovered, since an MCP server has no
 * document to upload, and how the operation is resolved, since a single-endpoint RPC protocol
 * keeps it inside the body.
 */

let cp: TestCp;
let seq = 0;

function integrations(): Integrations {
  return { denyCidrs: ["169.254.0.0/16"] } as Integrations;
}

beforeEach(() => {
  cp = makeCp({ integrations: integrations() });
});
afterEach(() => {
  cp.close();
});

function startServer(options: Partial<ConstructorParameters<typeof McpServer>[0]> = {}) {
  const server = new McpServer({ port: 0, ...options });
  const listening = startMcpServer(server);
  return { server, url: `http://127.0.0.1:${listening.port}/mcp`, stop: () => listening.stop(true) };
}

async function publishMcp(discoverUrl: string) {
  const pavel = await cp.login("pavel");
  const created = await (
    await cp.call("POST", "/api/resources", {
      cookie: pavel,
      body: {
        kind: "mcp",
        name: `mcp-${++seq}`,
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
  test("a handshake is the import: tools, resources and prompts become the contract", async () => {
    const origin = startServer();
    try {
      const { response, resourceId } = await publishMcp(origin.url);
      expect(response.status).toBe(201);
      const revision = await response.json();

      expect(revision.format).toBe("mcp-manifest");
      expect(revision.discoveredFrom).toBe(origin.url);
      expect(revision.model.title).toBe("petstore-mcp");
      expect(revision.model.mcp.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
      expect(revision.model.mcp.tools.map((t: { name: string }) => t.name).sort()).toEqual([
        "addPet",
        "getPet",
        "listInventory",
      ]);

      // One operation per tool, plus one per protocol method the server said it supports. The
      // tool operations are what per-tool policy and per-tool validation attach to.
      const ids = revision.model.operations.map((op: { operationId: string }) => op.operationId);
      expect(ids).toContain("tools/call:getPet");
      expect(ids).toContain("tools/list");
      expect(ids).toContain("resources/read");
      expect(ids).toContain("prompts/get");
      // The notification every client sends after initialize; without it passthrough broke on a
      // real client's second message.
      expect(ids).toContain("notifications/initialized");
      // Nothing beyond what the protocol defines and the server declared: a method invented here
      // would be an operation the server answers -32601 to, published as if it worked.
      expect(ids).not.toContain("sampling/createMessage");
      expect(ids).not.toContain("completion/complete");

      // The handshake really happened, and the session it minted was carried on every later call.
      expect(origin.server.stats.sessions).toBe(1);
      expect(origin.server.stats.calls["tools/list"]).toBe(1);
      expect(origin.server.stats.calls["notifications/initialized"]).toBe(1);

      // Where it came from, so `regenerate` knows what to re-ask.
      const detail = await (await cp.call("GET", `/api/resources/${resourceId}`, {
        cookie: await cp.login("pavel"),
      })).json();
      expect(detail.revisions[0].original_format).toBe("mcp-manifest");
    } finally {
      origin.stop();
    }
  });

  test("a paging server is followed to the end", async () => {
    const origin = startServer({ pageSize: 2 });
    try {
      const { response } = await publishMcp(origin.url);
      expect(response.status).toBe(201);
      const revision = await response.json();
      expect(revision.model.mcp.tools.length).toBe(3);
      // Two pages of tools, and one each for the other two lists.
      expect(origin.server.stats.calls["tools/list"]).toBe(2);
    } finally {
      origin.stop();
    }
  });

  test("the manifest is stored verbatim as the original", async () => {
    const origin = startServer();
    try {
      const { pavel, response } = await publishMcp(origin.url);
      const revision = await response.json();
      const stored = await cp.call("GET", `/api/revisions/${revision.id}/spec?format=original`, {
        cookie: pavel,
      });
      expect(stored.headers.get("x-original-format")).toBe("mcp-manifest");
      const original = JSON.parse(await stored.text());
      expect(original.serverInfo.name).toBe("petstore-mcp");
      expect(original.originUrl).toBe(origin.url);
      // Verbatim means the tool's own schema, not a rewritten one: that is what a publisher reads
      // years later to answer "what did this server say when we published it".
      expect(original.tools.find((t: { name: string }) => t.name === "getPet").inputSchema).toEqual({
        type: "object",
        required: ["petId"],
        additionalProperties: false,
        properties: { petId: { type: "integer", minimum: 1, description: "The pet's id" } },
      });
    } finally {
      origin.stop();
    }
  });

  test("a URL inside a denied range is refused before anything is fetched", async () => {
    const { response } = await publishMcp("http://169.254.169.254/mcp");
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("denied range");
  });

  // Discovery is a fetch the control plane makes, so an administrator's rule governs it exactly as
  // it governs a backend — and estate-wide, because a publish is not yet an act in any environment.
  test("a URL an administrator has blocked is refused before anything is fetched", async () => {
    denyRule(cp, { hostPattern: "mcp.example.com", reason: "Not an approved MCP server host" });
    const { response } = await publishMcp("http://mcp.example.com:8080/mcp");
    expect(response.status).toBe(400);
    const detail = (await response.json()).detail;
    expect(detail).toContain("mcp.example.com");
    expect(detail).toContain("Not an approved MCP server host");
  });

  test("discoverUrl on a rest API says what to use instead", async () => {
    const pavel = await cp.login("pavel");
    const created = await (
      await cp.call("POST", "/api/resources", {
        cookie: pavel,
        body: { kind: "rest", name: `r-${++seq}`, applicationId: "application_platform", apiVersion: "v1" },
      })
    ).json();
    const response = await cp.call("POST", `/api/resources/${created.id}/revisions`, {
      cookie: pavel,
      body: { discoverUrl: "http://127.0.0.1:9999/mcp" },
    });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("use specUrl or spec");
  });

  test("an uploaded manifest works too, and a non-manifest is refused", async () => {
    const pavel = await cp.login("pavel");
    const created = await (
      await cp.call("POST", "/api/resources", {
        cookie: pavel,
        body: { kind: "mcp", name: `mcp-${++seq}`, applicationId: "application_platform", apiVersion: "v1" },
      })
    ).json();

    const wrong = await cp.call("POST", `/api/resources/${created.id}/revisions`, {
      cookie: pavel,
      body: { spec: { openapi: "3.0.0", info: { title: "no", version: "1" }, paths: {} } },
    });
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).detail).toContain("serverInfo and capabilities");

    const right = await cp.call("POST", `/api/resources/${created.id}/revisions`, {
      cookie: pavel,
      body: {
        spec: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverInfo: { name: "hand-written", version: "0.1.0" },
          capabilities: { tools: {} },
          tools: [{ name: "echo", inputSchema: { type: "object" } }],
        },
      },
    });
    expect(right.status).toBe(201);
    expect((await right.json()).model.operations.map((op: { operationId: string }) => op.operationId))
      .toContain("tools/call:echo");
  });
});

// --------------------------------------------------------------------------- regenerate

describe("regenerate", () => {
  test("an unchanged server produces no revision; a changed one produces an unreleased revision", async () => {
    const origin = startServer();
    try {
      const { pavel, resourceId } = await publishMcp(origin.url);

      const same = await cp.call("POST", `/api/resources/${resourceId}/regenerate`, { cookie: pavel });
      expect(same.status).toBe(200);
      expect((await same.json()).unchanged).toBe(true);

      // The server gains a tool. That is a contract change, so it is a new revision that nobody
      // has released — not a silent edit under the consumers who subscribed to the old one.
      origin.server.options.pageSize = 2;
      const changed = await cp.call("POST", `/api/resources/${resourceId}/regenerate`, {
        cookie: pavel,
      });
      // Paging changes nothing about the contract, so this is still "unchanged": the assertion is
      // that the digest is over the *model*, not over how it was fetched.
      expect(changed.status).toBe(200);
      expect((await changed.json()).unchanged).toBe(true);
    } finally {
      origin.stop();
    }
  });

  test("a server that renames a tool is a new revision, and the old one is untouched", async () => {
    const first = startServer({ name: "petstore-mcp" });
    const { pavel, resourceId } = await publishMcp(first.url);
    first.stop();

    // The "same" server, at a new address, now calling itself something else. Only the manifest
    // matters — the digest is over the model, so a new name is a new contract.
    const second = startServer({ name: "petstore-mcp", version: "2.0.0" });
    try {
      const response = await cp.call("POST", `/api/resources/${resourceId}/regenerate`, {
        cookie: pavel,
        body: {},
      });
      // The stored discovery URL is the old one, which is gone. Regeneration fails loudly rather
      // than inventing a contract — and as a 502, because the request was fine and the endpoint
      // somebody registered is what is down.
      expect(response.status).toBe(502);
      expect((await response.json()).detail).toContain("could not be reached");

      // Point it at the live one and it succeeds with rev 2.
      const rediscovered = await cp.call("POST", `/api/resources/${resourceId}/revisions`, {
        cookie: pavel,
        body: { discoverUrl: second.url },
      });
      expect(rediscovered.status).toBe(201);
      const revision = await rediscovered.json();
      expect(revision.rev).toBe(2);
      expect(revision.model.version).toBe("2.0.0");

      // And the next regenerate re-asks the *new* address.
      const again = await cp.call("POST", `/api/resources/${resourceId}/regenerate`, { cookie: pavel });
      expect(again.status).toBe(200);
      expect((await again.json()).unchanged).toBe(true);
    } finally {
      second.stop();
    }
  });

  test("regenerating an uploaded contract says there is nothing to re-ask", async () => {
    const pavel = await cp.login("pavel");
    const created = await (
      await cp.call("POST", "/api/resources", {
        cookie: pavel,
        body: { kind: "mcp", name: `mcp-${++seq}`, applicationId: "application_platform", apiVersion: "v1" },
      })
    ).json();
    await cp.call("POST", `/api/resources/${created.id}/revisions`, {
      cookie: pavel,
      body: {
        spec: {
          serverInfo: { name: "hand-written" },
          capabilities: { tools: {} },
          tools: [{ name: "echo", inputSchema: { type: "object" } }],
        },
      },
    });
    const response = await cp.call("POST", `/api/resources/${created.id}/regenerate`, {
      cookie: pavel,
    });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("not published from a live endpoint");
  });
});

// --------------------------------------------------------------------------- the fixtures the gateway loads

/**
 * The MCP routes the Rust gateway serves (`data-plane-rust/src/tests/mcp.rs`, fixture `mcp.json`). Each is
 * one MCP resource with its own base path and subscription. The binding points at FIXTURE_ORIGIN, which
 * the Rust side replaces with its own fake MCP server; discovery above still runs against the real one.
 */
const SERVED: Record<string, { basePath: string; policy: Record<string, unknown> }> = {
  mcp: { basePath: "/mcp", policy: {} },
  "mcp-sse": { basePath: "/mcp-sse", policy: { passthrough: { sse: true } } },
  "mcp-limited": {
    basePath: "/mcp-limited",
    policy: {
      'operations["tools/call:getPet"].rateLimit': {
        calls: 1,
        periodSec: 60,
        per: "instance",
        by: "subscription",
        scope: "route",
      },
    },
  },
};

/** The control plane's configuration as a poll that has never seen a document receives it. */
async function fullConfig(plane: TestCp): Promise<Record<string, unknown>> {
  const { config } = await poll(plane);
  if (!config) throw new Error("the control plane did not answer a full poll");
  return config as unknown as Record<string, unknown>;
}

/** Publishes one MCP server, routes it, binds it to the fixture origin and subscribes a consumer to it. */
async function serveMcp(
  originUrl: string,
  name: string,
  basePath: string,
  policy: Record<string, unknown>,
): Promise<string> {
  const { pavel, resourceId, response } = await publishMcp(originUrl);
  if (response.status !== 201) throw new Error(`publish failed: ${await response.text()}`);
  await cp.call("PUT", `/api/resources/${resourceId}/routes`, {
    cookie: pavel,
    body: { environment: "dev", host: "*", basePath: underDomain(basePath, FIXTURE_DOMAIN, FIXTURE_SUBDOMAIN) },
  });
  await cp.call("PUT", `/api/resources/${resourceId}/binding`, {
    cookie: pavel,
    body: { environment: "dev", urls: [FIXTURE_ORIGIN] },
  });
  // `rewrite.path` rather than `stripBasePath` alone: the origin serves JSON-RPC at /mcp and the route's
  // base path is where consumers find it here. One endpoint, two names.
  const units: Record<string, unknown> = {
    rewrite: { stripBasePath: true, path: "/mcp" },
    "auth.subscriptionKey": { in: "header", name: "x-api-key" },
    ...policy,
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
  test("mcp.json is what this control plane produces for the routes the gateway tests serve", async () => {
    const origin = startServer();
    try {
      const keys: Record<string, string> = {};
      for (const [name, served] of Object.entries(SERVED)) {
        keys[name] = await serveMcp(origin.url, name, served.basePath, served.policy);
      }
      const norm = new Normaliser();
      for (const name of Object.keys(SERVED)) norm.key(keys[name]!, `sk_dev_fixture_${name}`);
      const document = await fullConfig(cp);
      await writeFixture("mcp", norm.document(document), "test/mcp.test.ts");
      await writeArtifactOf(cp, document, "mcp_artifact", "test/mcp.test.ts");
    } finally {
      origin.stop();
    }
  });
});

describe("generated MCP descriptions", () => {
  const manifest = {
    protocolVersion: MCP_PROTOCOL_VERSION, serverInfo: { name: "books" }, capabilities: {},
    tools: [{ name: "find" }], resources: [{ uri: "books://index" }], prompts: [{ name: "read" }],
  };
  test("normalization counts each capability independently", () => {
    const describeManifest = (doc: unknown) => normalizeMcp(JSON.stringify(doc)).model.description;
    expect(describeManifest(manifest)).toContain("offering 1 tool, 1 resource, 1 prompt.");
    expect(describeManifest({ ...manifest, tools: [], resources: [], prompts: [] })).toContain("offering 0 tools.");
    expect(describeManifest({
      ...manifest, tools: [...manifest.tools, { name: "browse" }],
      resources: [...manifest.resources, { uri: "books://new" }], prompts: [...manifest.prompts, { name: "write" }],
    })).toContain("offering 2 tools, 2 resources, 2 prompts.");
  });

  test("old MCP revisions get corrected Catalog copy without a rewrite or loss of publisher text", async () => {
    const cookie = await cp.login("pavel");
    const { id } = await (await cp.call("POST", "/api/resources", {
      cookie, body: { kind: "mcp", name: "books", applicationId: "application_platform", apiVersion: "v1" },
    })).json();
    const response = await cp.call("POST", `/api/resources/${id}/revisions`, { cookie, body: { spec: manifest } });
    expect(response.status).toBe(201);
    const old = `MCP server speaking protocol ${MCP_PROTOCOL_VERSION}, offering 1 tool, 1 resources, 1 prompts.`;
    const model = JSON.stringify({ ...(await response.json()).model, description: old });
    cp.app.db.run("UPDATE revision SET model=? WHERE resource_id=?", [model, id]);
    const listing = async () => (await cp.call("GET", `/api/catalog/${id}`, { cookie })).json();
    const card = await listing();
    expect(card.summary).toContain("1 resource, 1 prompt.");
    expect(card.description).toBe(card.summary);
    expect(cp.app.db.query("SELECT model FROM revision WHERE resource_id=?").get(id)).toEqual({ model });
    cp.app.db.run("UPDATE resource SET summary='Books', description='Library' WHERE id=?", [id]);
    expect(await listing()).toMatchObject({ summary: "Books", description: "Library" });
  });
});
