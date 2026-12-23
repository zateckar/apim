/**
 * SOAP, SSE, LLM-style streaming and MCP passthrough, each published through the management API and
 * called through NGINX `http` and the Rust gateway.
 *
 * The streaming tests measure *when* bytes arrive, not only that they do: a front or a gateway that
 * buffers a token stream until it ends delivers every byte and still breaks every agent behind it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { freePort, Proc, REPO, upstream, waitFor } from "./harness.ts";
import {
  applied,
  DOMAIN,
  type Key,
  op,
  PREFIX,
  PUBLISHER_APP,
  publish,
  release,
  type RestApi,
  SAMPLE_OPENAPI,
  setUnit,
  startWorld,
  subscribe,
  SUBDOMAIN,
  until,
  type World,
} from "./api.ts";

let world: World;
let petstore: { url: string; proc: Proc };
let mcp: { url: string; proc: Proc };

async function tool(name: string, script: string, args: string[] = []) {
  const port = freePort();
  const proc = Proc.spawn(name, ["bun", "run", script, `--port=${port}`, ...args], {});
  const url = `http://127.0.0.1:${port}`;
  await waitFor(`${name} to listen`, async () => {
    if (proc.exited) throw new Error(`${name} exited:\n${proc.output()}`);
    return (await fetch(`${url}/healthz`)).ok;
  });
  return { url, proc };
}

/** Read a streamed body, noting when each chunk arrived relative to the response headers. */
async function timedRead(response: Response) {
  const start = performance.now();
  const chunks: Array<{ at: number; text: string }> = [];
  const decoder = new TextDecoder();
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    chunks.push({ at: performance.now() - start, text: decoder.decode(chunk) });
  }
  return { chunks, text: chunks.map((c) => c.text).join(""), total: performance.now() - start };
}

/** When the first chunk containing `marker` arrived. */
const firstAt = (chunks: Array<{ at: number; text: string }>, marker: string) => {
  let seen = "";
  for (const chunk of chunks) {
    seen += chunk.text;
    if (seen.includes(marker)) return chunk.at;
  }
  return Number.POSITIVE_INFINITY;
};

beforeAll(async () => {
  [world, petstore, mcp] = await Promise.all([
    startWorld({ replicas: { dev: 1 } }),
    tool("petstore", "tools/backend/server.ts"),
    tool("mcp", "tools/mcp/server.ts"),
  ]);
});

afterAll(async () => {
  await world?.stop();
  await petstore?.proc.stop();
  await mcp?.proc.stop();
});

const ENTRIES = () => [
  ["nginx", world.entry("dev")],
  ["gateway", world.gateways.dev![0]!.url],
] as const;

describe("SOAP", () => {
  let api: RestApi;
  let key: Key;
  const envelope = (inner: string) =>
    `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" ` +
    `xmlns:p="urn:apim:petstore"><soap:Body>${inner}</soap:Body></soap:Envelope>`;
  const soap = (action: string, inner: string, base = world.entry("dev")) =>
    fetch(`${base}${api.basePath}`, {
      method: "POST",
      headers: { "content-type": "text/xml; charset=utf-8", soapaction: `"${action}"`, "x-api-key": key.primaryKey },
      body: envelope(inner),
    });

  test("a WSDL publishes as a SOAP API with XSD validation both ways", async () => {
    api = await publish(world, {
      name: "petstore-soap",
      kind: "soap",
      spec: readFileSync(join(REPO, "tools/backend/petstore.wsdl"), "utf8"),
      binding: { urls: [`${petstore.url}/soap/petstore`] },
      policy: {
        "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
        validate: { request: "blocking", response: "blocking" },
        errorFormat: { shape: "soap-fault" },
      },
    });
    key = await subscribe(world, api.productId);
    await applied(world);
    const health = await world.gateways.dev![0]!.health();
    expect(health.unsupportedRoutes).toBe(0);
  });

  test("each operation routes on SOAPAction and Body, through NGINX and directly", async () => {
    for (const [via, base] of ENTRIES()) {
      const response = await soap("urn:apim:petstore:GetPet", "<p:GetPetRequest><p:petId>1</p:petId></p:GetPetRequest>", base);
      const body = await response.text();
      expect(`${via} ${response.status}`).toBe(`${via} 200`);
      expect(body).toContain("GetPetResponse");
    }
    const added = await soap("urn:apim:petstore:AddPet", "<p:AddPetRequest><p:name>Rex</p:name><p:status>available</p:status></p:AddPetRequest>");
    expect(added.status).toBe(200);
    expect(await added.text()).toContain("AddPetResponse");
  });

  test("a SOAPAction that does not match the Body is a fault, not a forwarded call", async () => {
    const response = await soap("urn:apim:petstore:AddPet", "<p:GetPetRequest><p:petId>1</p:petId></p:GetPetRequest>");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Fault");
  });

  test("a body that violates the XSD is refused as a SOAP fault", async () => {
    const response = await soap("urn:apim:petstore:GetPet", "<p:GetPetRequest><p:petId>not-a-number</p:petId></p:GetPetRequest>");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Fault");
  });
});

describe("Server-sent events", () => {
  let api: RestApi;
  let key: Key;

  test("an SSE idle policy longer than the NGINX read timeout is refused before publication", async () => {
    if (!world.fronts.dev) return;
    const reply = await world.publisher.request("POST", "/api/publish", {
      name: "idle-events", kind: "rest", applicationId: PUBLISHER_APP, apiVersion: "v1",
      domain: DOMAIN, subdomain: SUBDOMAIN, environment: "dev", backendUrl: petstore.url,
      spec: SAMPLE_OPENAPI("idle-events", { "/events": { get: op("events") } }),
      policy: { passthrough: { sse: true, streamIdleTimeoutSec: 600 } },
    }, { "idempotency-key": "idle-events" });
    expect(reply.status).toBe(400);
    expect(reply.body.detail).toContain("proxy_read_timeout (250 s)");
  });

  test("an SSE operation streams each event as it is produced", async () => {
    api = await publish(world, {
      name: "events",
      spec: SAMPLE_OPENAPI("events", {
        "/events": { get: op("events", { parameters: [
          { name: "intervalMs", in: "query", schema: { type: "integer" } },
          { name: "count", in: "query", schema: { type: "integer" } },
        ] }) },
      }),
      binding: { urls: [`${petstore.url}/v2`] },
      policy: {
        "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
        rewrite: { stripBasePath: true },
        passthrough: { sse: true, streamIdleTimeoutSec: 30, maxConnectionSec: 120 },
      },
    });
    key = await subscribe(world, api.productId);
    await applied(world);
    for (const [via, base] of ENTRIES()) {
      const response = await fetch(`${base}${api.basePath}/events?intervalMs=300&count=5`, {
        headers: { "x-api-key": key.primaryKey, accept: "text/event-stream" },
      });
      expect(`${via} ${response.status}`).toBe(`${via} 200`);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      const read = await timedRead(response);
      expect((read.text.match(/^data:/gm) ?? []).length).toBeGreaterThanOrEqual(5);
      // Five events 300 ms apart: the first must arrive long before the last is produced.
      expect(firstAt(read.chunks, "data:")).toBeLessThan(700);
      expect(read.total).toBeGreaterThan(1_000);
    }
  });
});

describe("LLM-style streaming", () => {
  /** An inference upstream: a POSTed prompt, then tokens on a clock. */
  const inference = upstream(async (request, recorded) => {
    const url = new URL(request.url);
    const sse = url.pathname.endsWith("/chat/completions");
    const tokens = Number(url.searchParams.get("tokens") ?? 8);
    const everyMs = Number(url.searchParams.get("everyMs") ?? 250);
    const prompt = recorded.body ? JSON.parse(recorded.body) : {};
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let i = 0; i < tokens; i++) {
          const piece = { index: i, token: `t${i}`, echo: i === 0 ? prompt.model : undefined };
          controller.enqueue(encoder.encode(sse ? `data: ${JSON.stringify(piece)}\n\n` : `${JSON.stringify(piece)}\n`));
          await Bun.sleep(everyMs);
        }
        if (sse) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(stream, {
      headers: { "content-type": sse ? "text/event-stream" : "application/x-ndjson" },
    });
  });
  afterAll(() => inference.stop());

  let api: RestApi;
  let key: Key;
  const PROMPT = { type: "object", required: ["model"], properties: { model: { type: "string" }, stream: { type: "boolean" } } };
  const jsonBody = { requestBody: { required: true, content: { "application/json": { schema: PROMPT } } } };
  const STREAM_PARAMS = { parameters: [
    { name: "tokens", in: "query", schema: { type: "integer" } },
    { name: "everyMs", in: "query", schema: { type: "integer" } },
  ] };

  test("an inference API publishes with a validated prompt and a streamed answer", async () => {
    api = await publish(world, {
      name: "inference",
      spec: SAMPLE_OPENAPI("inference", {
        "/v1/chat/completions": { post: op("chat", { ...jsonBody, ...STREAM_PARAMS }) },
        "/v1/generate": { post: op("generate", { ...jsonBody, ...STREAM_PARAMS }) },
      }),
      binding: { urls: [inference.url] },
      policy: {
        "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
        rewrite: { stripBasePath: true },
        validate: { request: "blocking", response: "disabled" },
        passthrough: { sse: true, streamIdleTimeoutSec: 30, maxConnectionSec: 600 },
        // Shorter than either stream below: the deadline that bounds an ordinary exchange must not
        // cut a stream that is still producing.
        timeoutMs: 1_500,
      },
    });
    key = await subscribe(world, api.productId);
    await applied(world);
    expect((await world.gateways.dev![0]!.health()).unsupportedRoutes).toBe(0);
  });

  const post = (base: string, path: string, body: unknown) =>
    fetch(`${base}${api.basePath}${path}`, {
      method: "POST",
      headers: { "x-api-key": key.primaryKey, "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(body),
    });

  test("a prompt that fails validation never reaches the model", async () => {
    const before = inference.requests.length;
    const response = await post(world.entry("dev"), "/v1/chat/completions", { stream: true });
    expect(response.status).toBe(400);
    expect(inference.requests.length).toBe(before);
  });

  test("an SSE completion longer than timeoutMs streams token by token to [DONE]", async () => {
    for (const [via, base] of ENTRIES()) {
      const response = await post(base, "/v1/chat/completions?tokens=10&everyMs=250", { model: "m1", stream: true });
      expect(`${via} ${response.status}`).toBe(`${via} 200`);
      const read = await timedRead(response);
      expect(read.text).toContain('"echo":"m1"');
      expect(`${via} ${read.text.includes("[DONE]")}`).toBe(`${via} true`);
      expect(firstAt(read.chunks, "data:")).toBeLessThan(800);
    }
  });

  test("an NDJSON token stream longer than timeoutMs keeps flowing while tokens arrive", async () => {
    for (const [via, base] of ENTRIES()) {
      const response = await post(base, "/v1/generate?tokens=10&everyMs=300", { model: "m2" });
      expect(`${via} ${response.status}`).toBe(`${via} 200`);
      let read: Awaited<ReturnType<typeof timedRead>> | undefined;
      let error = "";
      try {
        read = await timedRead(response);
      } catch (err) {
        error = String(err);
      }
      const lines = (read?.text ?? "").split("\n").filter(Boolean).length;
      expect(`${via}: ${lines} of 10 lines ${error}`.trim()).toBe(`${via}: 10 of 10 lines`);
      expect(firstAt(read!.chunks, "token")).toBeLessThan(800);
    }
  });
});

describe("MCP passthrough", () => {
  let api: RestApi;
  let key: Key;
  let session = "";
  let nextId = 1;
  const rpc = (method: string, params?: unknown, notification = false, base = world.entry("dev")) =>
    fetch(`${base}${api.basePath}`, {
      method: "POST",
      headers: {
        "x-api-key": key.primaryKey,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id: nextId++ }), method, ...(params ? { params } : {}) }),
    });

  test("an MCP server publishes from discovery, one operation per tool", async () => {
    const { publisher } = world;
    const resource = await publisher.post<{ id: string }>("/api/resources", {
      kind: "mcp", name: "pets-mcp", applicationId: "application_platform", apiVersion: "v1", domain: "IT", subdomain: "Solution",
    });
    const revision = await publisher.post<{ rev: number; operations: number }>(`/api/resources/${resource.id}/revisions`, {
      discoverUrl: mcp.url,
    });
    // initialize, ping, the list/read methods the server declared, and one per tool.
    expect(revision.operations).toBeGreaterThanOrEqual(3 + 3);
    const basePath = "/it/solution/pets-mcp";
    await publisher.put(`/api/resources/${resource.id}/routes`, { environment: "dev", host: "*", basePath });
    await publisher.put(`/api/resources/${resource.id}/binding`, { environment: "dev", urls: [mcp.url] });
    for (const [unit, value] of Object.entries({
      "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
      passthrough: { sse: true, streamIdleTimeoutSec: 30 },
      errorFormat: { shape: "jsonrpc" },
    })) {
      await setUnit(world, resource.id, unit, value);
    }
    const product = await publisher.post<{ id: string }>("/api/products", {
      name: "pets-mcp-product", applicationId: "application_platform", resourceIds: [resource.id],
    });
    await publisher.post(`/api/resources/${resource.id}/releases`, { revision: revision.rev, environment: "dev" });
    api = { resourceId: resource.id, name: "pets-mcp", basePath, productId: product.id };
    key = await subscribe(world, product.id);
    await applied(world);
    expect((await world.gateways.dev![0]!.health()).unsupportedRoutes).toBe(0);
  });

  test("initialize opens a session the server names", async () => {
    const response = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "lifecycle", version: "1" },
    });
    expect(response.status).toBe(200);
    session = response.headers.get("mcp-session-id") ?? "";
    expect(session).not.toBe("");
    expect((await response.json()).result.serverInfo).toBeTruthy();
  });

  test("the initialized notification every client sends next is passed through", async () => {
    const response = await rpc("notifications/initialized", undefined, true);
    expect(`${response.status} ${response.status === 202 ? "" : await response.text()}`.trim()).toBe("202");
  });

  test("tools/list and tools/call pass through, and arguments are checked against the tool schema", async () => {
    const list = await (await rpc("tools/list")).json();
    expect(list.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(["addPet", "getPet", "listInventory"]);

    const called = await (await rpc("tools/call", { name: "getPet", arguments: { petId: 1 } })).json();
    expect(called.result.content[0].text).toContain('"id":1');

    const invalid = await rpc("tools/call", { name: "getPet", arguments: { petId: "one" } });
    const invalidBody = await invalid.json();
    expect(invalidBody.error).toBeTruthy();

    const unknown = await (await rpc("tools/call", { name: "dropTables", arguments: {} })).json();
    expect(unknown.error.code).toBe(-32601);
  });

  test("the server's SSE stream opens on GET with the session", async () => {
    const response = await fetch(`${world.entry("dev")}${api.basePath}`, {
      headers: { "x-api-key": key.primaryKey, accept: "text/event-stream", "mcp-session-id": session },
      signal: AbortSignal.timeout(3_000),
    });
    expect(response.status).toBe(200);
    // The server opens with an SSE comment, then sends a notification every 200 ms.
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("notifications/message")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value);
    }
    expect(seen).toContain("notifications/message");
    await reader.cancel();
  });

  test("DELETE ends the session at the server", async () => {
    const response = await fetch(`${world.entry("dev")}${api.basePath}`, {
      method: "DELETE",
      headers: { "x-api-key": key.primaryKey, "mcp-session-id": session },
    });
    expect([200, 202, 204]).toContain(response.status);
    const after = await until(
      "the ended session to be refused by the server",
      () => rpc("tools/list"),
      (r) => r.status !== 200,
      5_000,
    );
    expect(after.response.status).toBe(404);
  });
});

/**
 * mcp-from-rest on the production gateway: a REST API is published with its real backend, an MCP
 * server is generated from it, and that server is routed, released and subscribed like any other.
 * The gateway answers the protocol itself; every tool call becomes exactly one request to the
 * backend, and an argument that cannot become that request never reaches the backend at all.
 */
describe("MCP generated from a REST API", () => {
  const PET = { type: "object", required: ["name"], properties: { name: { type: "string" }, status: { type: "string" } } };
  const basePath = `${PREFIX}/pets-tools`;
  let key: Key;
  let nextId = 1;

  const rpc = (method: string, params?: unknown, notification = false) =>
    fetch(`${world.entry("dev")}${basePath}`, {
      method: "POST",
      headers: {
        "x-api-key": key.primaryKey,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id: nextId++ }), method, ...(params ? { params } : {}) }),
    });
  const callTool = async (name: string, args: unknown) => (await (await rpc("tools/call", { name, arguments: args })).json());

  test("a generated server publishes, routes and releases like any MCP server", async () => {
    const rest = await publish(world, {
      name: "pets-rest",
      spec: SAMPLE_OPENAPI("pets", {
        "/pet/{petId}": {
          get: op("getPet", { parameters: [{ name: "petId", in: "path", required: true, schema: { type: "integer" } }] }),
        },
        "/pet": {
          post: op("addPet", { requestBody: { required: true, content: { "application/json": { schema: PET } } } }),
        },
        "/pet/findByStatus": {
          get: op("findByStatus", { parameters: [{ name: "status", in: "query", required: true, schema: { type: "string" } }] }),
        },
      }),
      binding: { urls: [`${petstore.url}/v2`] },
    });

    const { publisher } = world;
    // Only the three operations the server should expose; `publish` above already gave the REST API its own route.
    const server = await publisher.post<{ id: string; revision: { rev: number } }>(
      `/api/resources/${rest.resourceId}/mcp-servers`,
      { name: "pets-tools", domain: DOMAIN, subdomain: SUBDOMAIN, operationIds: ["getPet", "addPet", "findByStatus"] },
    );
    await publisher.put(`/api/resources/${server.id}/routes`, { environment: "dev", host: "*", basePath });
    await publisher.put(`/api/resources/${server.id}/binding`, { environment: "dev", urls: [`${petstore.url}/v2`] });
    await setUnit(world, server.id, "auth.subscriptionKey", { in: "header", name: "X-Api-Key" });
    await setUnit(world, server.id, "errorFormat", { shape: "jsonrpc" });
    const product = await publisher.post<{ id: string }>("/api/products", {
      name: "pets-tools-product",
      applicationId: PUBLISHER_APP,
      resourceIds: [server.id],
    });
    await release(world, server.id, server.revision.rev, "dev");
    key = await subscribe(world, product.id);
    await applied(world);
    expect((await world.gateways.dev![0]!.health()).unsupportedRoutes).toBe(0);
  });

  test("the gateway answers initialize, the notification and tools/list itself", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "lifecycle", version: "1" } });
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-session-id")).toBeNull();
    expect((await init.json()).result.serverInfo).toBeTruthy();

    expect((await rpc("notifications/initialized", undefined, true)).status).toBe(202);

    const list = await (await rpc("tools/list")).json();
    expect(list.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(["addPet", "findByStatus", "getPet"]);

    // Stateless: there is no stream to open and no session to end, and the gateway says so.
    const get = await fetch(`${world.entry("dev")}${basePath}`, {
      headers: { "x-api-key": key.primaryKey, accept: "text/event-stream" },
    });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
  });

  test("a tool call is one REST request, and its answer is the tool's result", async () => {
    const got = await callTool("getPet", { petId: 1 });
    expect(got.result.isError).toBe(false);
    expect(got.result.structuredContent.id).toBe(1);

    // A 404 from the backend is a tool error the model can read, not a JSON-RPC failure.
    const missing = await callTool("getPet", { petId: 999 });
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content[0].text).toContain("Pet not found");

    const added = await callTool("addPet", { body: { name: "Rex", status: "available" } });
    expect(added.result.isError).toBe(false);
    expect(added.result.structuredContent.name).toBe("Rex");

    // An array answer has no object to carry as structuredContent, so it is carried as text.
    const sold = await callTool("findByStatus", { status: "sold" });
    expect(sold.result.isError).toBe(false);
    expect(sold.result.content[0].text).toContain("birdie");
  });

  test("an argument that cannot become the request is refused before the backend is called", async () => {
    const before = (await (await fetch(`${petstore.url}/__stats`)).json()).requests ?? 0;

    const wrongType = await (await rpc("tools/call", { name: "getPet", arguments: { petId: "one" } })).json();
    expect(wrongType.error).toBeTruthy();

    const extra = await (await rpc("tools/call", { name: "getPet", arguments: { petId: 1, extra: true } })).json();
    expect(extra.error).toBeTruthy();

    const unknown = await (await rpc("tools/call", { name: "dropTables", arguments: {} })).json();
    expect(unknown.error.code).toBe(-32601);

    // The stats endpoint counts itself, so one request — the probe — is the whole difference.
    const after = (await (await fetch(`${petstore.url}/__stats`)).json()).requests ?? 0;
    expect(after - before).toBe(1);
  });

  test("a query argument cannot add a parameter the operation does not declare", async () => {
    // The value is one encoded parameter: it matches no pet, and nothing is added to the request.
    const sneaky = await callTool("findByStatus", { status: "sold&id=1" });
    expect(sneaky.result.isError).toBe(false);
    expect(sneaky.result.content[0].text).toBe("[]");
  });
});
