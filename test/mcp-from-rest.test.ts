import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FIXTURE_DOMAIN, FIXTURE_SUBDOMAIN, makeCp, type TestCp } from "./helpers.ts";

/**
 * mcp-from-rest: a published REST API becomes an MCP server whose tools are its operations. The
 * derivation rules live in `shared/mcp-rest.ts`, and they are tested here through the one place a
 * publisher meets them, the management API. A rule that only holds inside the function is not a rule
 * the publisher can rely on.
 */

let cp: TestCp;
let seq = 0;

beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

const OK = { "200": { description: "ok" } };

/** Three derivable operations and one the rules refuse: a cookie parameter has no place in a tool call. */
const SPEC = {
  openapi: "3.0.0",
  info: { title: "petstore", version: "1.0.0" },
  servers: [{ url: "https://example.test/v2" }],
  paths: {
    "/pet/{petId}": {
      get: {
        operationId: "getPet",
        parameters: [
          { name: "petId", in: "path", required: true, schema: { type: "integer" } },
          { name: "verbose", in: "query", schema: { type: "boolean" } },
          { name: "X-Trace", in: "header", schema: { type: "string" } },
        ],
        responses: OK,
      },
    },
    "/pet": {
      post: {
        operationId: "addPet",
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } },
        responses: OK,
      },
    },
    "/store/inventory": { get: { operationId: "getInventory", responses: OK } },
    "/session": {
      get: {
        operationId: "readCookie",
        parameters: [{ name: "sid", in: "cookie", schema: { type: "string" } }],
        responses: OK,
      },
    },
  },
  components: {
    schemas: {
      Pet: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" }, tag: { $ref: "#/components/schemas/Tag" } },
      },
      Tag: { type: "string" },
    },
  },
};

async function publishRest(spec: unknown = SPEC): Promise<{ restId: string; pavel: string }> {
  const pavel = await cp.login("pavel");
  const created = await (
    await cp.call("POST", "/api/resources", {
      cookie: pavel,
      body: {
        kind: "rest",
        name: `rest-${++seq}`,
        applicationId: "application_platform",
        apiVersion: "v1",
        domain: FIXTURE_DOMAIN,
        subdomain: FIXTURE_SUBDOMAIN,
      },
    })
  ).json();
  await cp.call("POST", `/api/resources/${created.id}/revisions`, { cookie: pavel, body: { spec } });
  return { restId: created.id as string, pavel };
}

function generate(restId: string, pavel: string, body: Record<string, unknown> = {}) {
  return cp.call("POST", `/api/resources/${restId}/mcp-servers`, {
    cookie: pavel,
    body: { name: `mcp-${++seq}`, ...body },
  });
}

/** Creation answers with the server, its revision and the per-operation reports. */
function toolsOfCreated(json: { revision: { model: { mcp: { tools: { name: string }[] } } } }): string[] {
  return json.revision.model.mcp.tools.map((tool) => tool.name).sort();
}

/** Regeneration answers with the new revision at the top level. */
function toolsOfRevision(json: { model: { mcp: { tools: { name: string }[] } } }): string[] {
  return json.model.mcp.tools.map((tool) => tool.name).sort();
}

function withoutPaths(spec: typeof SPEC, keep: string[]): typeof SPEC {
  return { ...spec, paths: Object.fromEntries(keep.map((path) => [path, spec.paths[path as keyof typeof spec.paths]])) as typeof SPEC.paths };
}

// --------------------------------------------------------------------------- derivation

describe("deriving tools", () => {
  test("each operation becomes a tool, and its arguments are one object", async () => {
    const { restId, pavel } = await publishRest();
    const response = await generate(restId, pavel);
    expect(response.status).toBe(201);
    const body = await response.json();

    expect(body.kind).toBe("mcp");
    expect(body.generated_from ?? body.generatedFrom).toBeDefined();
    expect(body.revision.format).toBe("mcp-manifest");
    expect(toolsOfCreated(body)).toEqual(["addPet", "getInventory", "getPet"]);

    // The protocol operations the gateway answers itself are operations of the server, so the
    // routing and the per-operation policy see them the same way they see a discovered server's.
    const operationIds = body.revision.model.operations.map((op: { operationId: string }) => op.operationId);
    expect(operationIds).toContain("tools/list");
    expect(operationIds).toContain("tools/call:getPet");

    const tools = body.revision.model.mcp.tools as { name: string; inputSchema: any }[];
    const getPet = tools.find((tool) => tool.name === "getPet")!;
    expect(getPet.inputSchema.required).toContain("petId");
    expect(Object.keys(getPet.inputSchema.properties)).toEqual(expect.arrayContaining(["petId", "verbose", "headers"]));
    expect(getPet.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(getPet.inputSchema.properties.headers.properties).some((key) => key.toLowerCase() === "x-trace")).toBe(true);

    const addPet = tools.find((tool) => tool.name === "addPet")!;
    expect(addPet.inputSchema.properties.body).toBeDefined();
  });

  test("an operation that cannot be a tool is reported with its reason and left out", async () => {
    const { restId, pavel } = await publishRest();
    const body = await (await generate(restId, pavel)).json();

    expect(toolsOfCreated(body)).not.toContain("readCookie");
    const report = body.reports.find((entry: { operationId: string }) => entry.operationId === "readCookie");
    expect(report.reason).toMatch(/cookie/i);
  });

  test("a selection names the tools, and an unknown operation is refused by name", async () => {
    const { restId, pavel } = await publishRest();

    const selected = await generate(restId, pavel, { operationIds: ["getPet"] });
    expect(selected.status).toBe(201);
    expect(toolsOfCreated(await selected.json())).toEqual(["getPet"]);

    const unknown = await generate(restId, pavel, { operationIds: ["getPet", "deletePet"] });
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain("deletePet");

    const empty = await generate(restId, pavel, { operationIds: [] });
    expect(empty.status).toBe(400);
  });

  test("an API with nothing derivable is refused, operation by operation", async () => {
    const { restId, pavel } = await publishRest(withoutPaths(SPEC, ["/session"]));
    const response = await generate(restId, pavel);
    expect(response.status).toBe(400);
  });

  test("only a REST API can be the source", async () => {
    const pavel = await cp.login("pavel");
    const created = await (
      await cp.call("POST", "/api/resources", {
        cookie: pavel,
        body: {
          kind: "mcp",
          name: `mcp-source-${++seq}`,
          applicationId: "application_platform",
          apiVersion: "v1",
          domain: FIXTURE_DOMAIN,
          subdomain: FIXTURE_SUBDOMAIN,
        },
      })
    ).json();
    const response = await generate(created.id, pavel);
    expect(response.status).toBe(400);
  });

  test("a REST API with no revision yet cannot be the source", async () => {
    const pavel = await cp.login("pavel");
    const created = await (
      await cp.call("POST", "/api/resources", {
        cookie: pavel,
        body: {
          kind: "rest",
          name: `rest-empty-${++seq}`,
          applicationId: "application_platform",
          apiVersion: "v1",
          domain: FIXTURE_DOMAIN,
          subdomain: FIXTURE_SUBDOMAIN,
        },
      })
    ).json();
    const response = await generate(created.id, pavel);
    expect(response.status).toBe(409);
  });
});

// --------------------------------------------------------------------------- authorization and immutability

describe("authorization and immutability", () => {
  test("a consumer who does not own the REST API cannot generate from it", async () => {
    const { restId } = await publishRest();
    const clara = await cp.login("clara");
    const response = await generate(restId, clara);
    expect(response.status).toBe(403);
  });

  test("a generated server refuses an uploaded definition, because its definition is derived", async () => {
    const { restId, pavel } = await publishRest();
    const server = await (await generate(restId, pavel)).json();
    const response = await cp.call("POST", `/api/resources/${server.id}/revisions`, {
      cookie: pavel,
      body: { spec: SPEC },
    });
    expect(response.status).toBe(409);
  });
});

// --------------------------------------------------------------------------- regeneration

describe("regeneration", () => {
  test("a new REST revision becomes a new unreleased revision of the server", async () => {
    const { restId, pavel } = await publishRest();
    const server = await (await generate(restId, pavel)).json();

    const grown = {
      ...SPEC,
      paths: {
        ...SPEC.paths,
        "/pet/findByStatus": { get: { operationId: "findByStatus", responses: OK } },
      },
    };
    await cp.call("POST", `/api/resources/${restId}/revisions`, { cookie: pavel, body: { spec: grown } });

    const regenerated = await cp.call("POST", `/api/resources/${server.id}/regenerate`, { cookie: pavel });
    expect(regenerated.status).toBe(201);
    const body = await regenerated.json();
    expect(toolsOfRevision(body)).toContain("findByStatus");
    expect(body.removed).toEqual([]);

    // Nothing changed since, so the same revision comes back rather than a copy of it.
    const again = await cp.call("POST", `/api/resources/${server.id}/regenerate`, { cookie: pavel });
    expect(again.status).toBe(200);
  });

  test("an operation the REST API dropped is reported and leaves the server", async () => {
    const { restId, pavel } = await publishRest();
    const server = await (await generate(restId, pavel, { operationIds: ["getPet", "addPet"] })).json();

    await cp.call("POST", `/api/resources/${restId}/revisions`, {
      cookie: pavel,
      body: { spec: withoutPaths(SPEC, ["/pet/{petId}", "/store/inventory"]) },
    });

    const regenerated = await cp.call("POST", `/api/resources/${server.id}/regenerate`, { cookie: pavel });
    expect(regenerated.status).toBe(201);
    const body = await regenerated.json();
    expect(body.removed).toEqual(["addPet"]);
    expect(toolsOfRevision(body)).toEqual(["getPet"]);
  });

  test("an API left with nothing the server exposes refuses the regeneration", async () => {
    const { restId, pavel } = await publishRest();
    const server = await (await generate(restId, pavel, { operationIds: ["addPet"] })).json();

    await cp.call("POST", `/api/resources/${restId}/revisions`, {
      cookie: pavel,
      body: { spec: withoutPaths(SPEC, ["/session"]) },
    });

    const regenerated = await cp.call("POST", `/api/resources/${server.id}/regenerate`, { cookie: pavel });
    expect(regenerated.status).toBe(409);
    expect(await regenerated.text()).toContain("addPet");
  });
});
