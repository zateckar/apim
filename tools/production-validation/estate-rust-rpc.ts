import assert from "node:assert/strict";
import { constants, generateKeyPairSync, sign } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { Integrations } from "../../control-plane/src/egress.ts";
import { AGENT_CARD_PATH } from "../../shared/a2a.ts";
import { MCP_PROTOCOL_VERSION, MCP_SESSION_HEADER } from "../../shared/mcp.ts";
import { FIXTURE_DOMAIN, FIXTURE_SUBDOMAIN, activeSubscription, makeCp, makeDp, serveCp, underDomain } from "../../test/helpers.ts";
import { A2aAgent, startA2aAgent } from "../a2a/agent.ts";
import { McpServer } from "../mcp/server.ts";

const [binary, report] = process.argv.slice(2);
assert(binary, "usage: bun estate-rust-rpc.ts <Rust gateway binary> [report.json]");
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "secp521r1" });
const issuer = "urn:exercise-issuer";
const keySet = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ keys: [
  { ...rsa.publicKey.export({ format: "jwk" }), kid: "rsa", use: "sig" },
  { ...ec.publicKey.export({ format: "jwk" }), kid: "ec", use: "sig", alg: "ES512" },
] }) });
const cp = makeCp({ integrations: { denyCidrs: ["169.254.0.0/16"], issuers: { test: {
  issuer, jwksUrl: `http://127.0.0.1:${keySet.port}`, algorithms: ["PS256", "PS384", "PS512", "ES512"],
  audienceDefault: ["rust-rpc"],
} } } as Integrations });
const plane = serveCp(cp);
const mcpOrigin = new McpServer({ port: 0 });
const expectedRpcReply = (variant: string) => {
  const padding = "a".repeat(90 * 1024);
  if (variant === "invalid") return `{"padding":"${padding}","error":null} trailing`;
  if (variant === "nested") return JSON.stringify({ result: { padding, error: null } });
  return JSON.stringify({ padding, error: variant === "null" ? null : { code: -32000, message: "origin" } });
};
const mcpServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
  const variant = new URL(req.url).searchParams.get("rpc-reply");
  if (!variant) return mcpOrigin.fetch(req);
  if (variant === "gzip") {
    return new Response(new Uint8Array(gzipSync(expectedRpcReply(variant))), {
      headers: { "content-type": "application/vnd.fixture+json", "content-encoding": "gzip" },
    });
  }
  return new Response(expectedRpcReply(variant), { headers: { "content-type": "application/vnd.fixture+json" } });
} });
const agent = new A2aAgent({ port: 0 });
const agentServer = startA2aAgent(agent);
let gateway: ReturnType<typeof Bun.spawn> | undefined;
const rustLog = `${cp.dir}/rpc-rust.ndjson`;
const bunLog = `${cp.dir}/rpc-bun.ndjson`;
const bunGateway = makeDp(plane.url, cp.token, cp.dir, { name: "rpc-reference", quiet: false, accessLogPath: bunLog });
const freePort = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
const port = freePort.port;
freePort.stop(true);
const base = `http://127.0.0.1:${port}`;

async function expectStatus(response: Response, expected: number, label: string) {
  if (response.status !== expected) throw new Error(`${label}: expected ${expected}, got ${response.status}: ${await response.text()}`);
  return response;
}

async function mintRoute(kind: "mcp" | "a2a", name: string, url: string, owner: string, consumer: string, privateCard = false) {
  const created = await (await expectStatus(await cp.call("POST", "/api/resources", { cookie: owner, body: {
    kind, name, applicationId: "application_platform", apiVersion: "v1", domain: FIXTURE_DOMAIN, subdomain: FIXTURE_SUBDOMAIN,
  } }), 201, "resource create")).json();
  const resource = `/api/resources/${created.id}`;
  await expectStatus(await cp.call("POST", `${resource}/revisions`, { cookie: owner, body: { discoverUrl: url } }), 201, "revision import");
  if (privateCard) {
    const current = await cp.call("GET", resource, { cookie: owner });
    const updated = await cp.call("PATCH", resource, { cookie: owner, headers: { "if-match": current.headers.get("etag")! }, body: { visibility: "unlisted" } });
    assert(updated.ok, await updated.text());
  }
  const path = underDomain(`/${name}`, FIXTURE_DOMAIN, FIXTURE_SUBDOMAIN);
  for (const [section, body] of [
    ["routes", { environment: "dev", host: "*", basePath: path }],
    ["binding", { environment: "dev", urls: [new URL(url).origin] }],
  ] as const) {
    const applied = await cp.call("PUT", `${resource}/${section}`, { cookie: owner, body });
    assert(applied.ok, await applied.text());
  }
  async function policy(unit: string, value: unknown) {
    const applied = await cp.call(value === undefined ? "DELETE" : "PUT", `${resource}/policy/units/${encodeURIComponent(unit)}`, {
      cookie: owner, ...(value === undefined ? {} : { body: { value } }),
    });
    assert(applied.ok, await applied.text());
  }
  await policy("rewrite", kind === "mcp" ? { stripBasePath: true, path: "/mcp" } : { stripBasePath: true });
  await policy("auth.subscriptionKey", { in: "header", name: "x-api-key" });
  await policy("passthrough", { sse: true });
  if (privateCard) await policy("auth.jwt", { issuerRef: "test" });
  const product = await (await expectStatus(await cp.call("POST", "/api/products", { cookie: owner, body: {
    name: `${name}-product`, applicationId: "application_platform", resourceIds: [created.id],
  } }), 201, "product")).json();
  const release = await cp.call("POST", `${resource}/releases`, { cookie: owner, body: { revision: 1, environment: "dev" } });
  assert(release.ok, await release.text());
  const subscription = await activeSubscription(cp, consumer, product.id);
  return { path, key: subscription.primaryKey as string, policy };
}

function jwt(algorithm: "PS256" | "PS384" | "PS512" | "ES512", invalid = false,
  claims: Record<string, unknown> = { aud: "rust-rpc", exp: Date.now() / 1000 + 300 }) {
  const extended = algorithm === "ES512";
  const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encoded({ alg: algorithm, kid: extended ? "ec" : "rsa" })}.${encoded({ iss: issuer, ...claims })}`;
  const signature = sign(`sha${algorithm.slice(2)}`, Buffer.from(input), extended
    ? { key: ec.privateKey, dsaEncoding: "ieee-p1363" }
    : { key: rsa.privateKey, padding: invalid ? constants.RSA_PKCS1_PADDING : constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST });
  if (invalid && extended) signature[0] = signature[0]! ^ 1;
  return `Bearer ${input}.${signature.toString("base64url")}`;
}

async function ready(previous?: string) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const probe = await fetch(`${base}/readyz`).catch(() => undefined);
    if (probe) {
      const state = await probe.json();
      if (probe.ok && state.routes === 3 && state.fullySupportedRoutes === 3 && state.configDigest !== previous) return state;
    }
    await Bun.sleep(200);
  }
  throw new Error(`Strict readiness did not reach three routes: ${await (await fetch(`${base}/healthz`)).text()}`);
}

try {
  const owner = await cp.login("pavel");
  const consumer = await cp.login("clara");
  const mcp = await mintRoute("mcp", "rust-mcp", `http://127.0.0.1:${mcpServer.port}/mcp`, owner, consumer);
  const a2a = await mintRoute("a2a", "rust-a2a", `http://127.0.0.1:${agentServer.port}`, owner, consumer);
  const privateAgent = await mintRoute("a2a", "rust-private-a2a", `http://127.0.0.1:${agentServer.port}`, owner, consumer, true);
  gateway = Bun.spawn([binary], { env: { ...process.env, DP_PORT: `${port}`, DP_NAME: "rust-rpc-test", GATEWAY_CP_URL: plane.url,
    GATEWAY_TOKEN: cp.token, TOKIO_WORKER_THREADS: "1", POLL_INTERVAL_SEC: "1", TRUSTED_PROXY_CIDRS: "127.0.0.1/32",
    DP_ACCESS_LOG_PATH: rustLog }, stderr: "inherit", stdout: "inherit" });
  const before = await ready();
  await bunGateway.start();
  const rpc = (path: string, body: unknown, key?: string, headers: Record<string, string> = {}) => fetch(base + path, {
    method: "POST", headers: { "content-type": "application/json", ...(key ? { "x-api-key": key } : {}), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body), signal: AbortSignal.timeout(6000),
  });
  let probes = 0;
  const refused = async (result: Promise<Response>, status: number, code: number, id: unknown) => {
    const response = await expectStatus(await result, status, "RPC rejection");
    const value = await response.json();
    assert.equal(value.jsonrpc, "2.0");
    assert.equal(value.error.code, code);
    assert.equal(value.id, id);
    assert.equal(value.error.data.status, status);
    assert.equal(value.error.data.requestId, response.headers.get("x-request-id"));
    probes++;
  };
  const cards = await expectStatus(await fetch(base + a2a.path + AGENT_CARD_PATH), 200, "public agent card");
  const card = await cards.json();
  assert.equal(card.url, base + a2a.path);
  assert.equal(card.securitySchemes.subscriptionKey.name, "x-api-key");
  assert.equal(cards.headers.get("cache-control"), "public, max-age=60");
  probes++;
  const httpsCard = await expectStatus(await fetch(base + a2a.path + AGENT_CARD_PATH, {
    headers: { "x-forwarded-proto": "https" },
  }), 200, "public agent card behind TLS ingress");
  assert.equal((await httpsCard.json()).url, base.replace("http:", "https:") + a2a.path);
  probes++;
  await expectStatus(await fetch(base + privateAgent.path + AGENT_CARD_PATH), 401, "private agent card without credentials");
  probes++;
  for (const algorithm of ["PS256", "PS384", "PS512", "ES512"] as const) {
    const credentials = { "x-api-key": privateAgent.key, authorization: jwt(algorithm) };
    const allowed = await expectStatus(await fetch(base + privateAgent.path + AGENT_CARD_PATH, { headers: credentials }), 200, algorithm);
    assert.equal(allowed.headers.get("cache-control"), "no-store");
    await allowed.arrayBuffer();
    await expectStatus(await fetch(base + privateAgent.path + AGENT_CARD_PATH, { headers: { ...credentials, authorization: jwt(algorithm, true) } }), 401, `${algorithm} invalid signature`);
    probes += 2;
  }
  const privateCardUrl = base + privateAgent.path + AGENT_CARD_PATH;
  const accessCard = (claims: Record<string, unknown>) => fetch(privateCardUrl, {
    headers: { "x-api-key": privateAgent.key, authorization: jwt("PS256", false, claims) },
  });
  await expectStatus(await accessCard({ aud: "rust-rpc" }), 200, "optional expiry with a valid audience");
  await expectStatus(await accessCard({}), 401, "missing required audience");
  await expectStatus(await accessCard({ aud: "rust-rpc", exp: Date.now() / 1000 - 120 }), 401, "expired token");
  await privateAgent.policy("auth.jwt", { issuerRef: "test", audience: [] });
  const audienceRelaxed = await ready(before.configDigest);
  await expectStatus(await accessCard({}), 200, "explicit issuer-only audience policy");
  probes += 4;
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {} } };
  const initialized = await expectStatus(await rpc(mcp.path, init, mcp.key), 200, "initialize");
  const sessionId = initialized.headers.get(MCP_SESSION_HEADER);
  assert(sessionId);
  assert.equal((await initialized.json()).result.protocolVersion, MCP_PROTOCOL_VERSION);
  probes++;
  const session = { [MCP_SESSION_HEADER]: sessionId };
  const getPet = { jsonrpc: "2.0", id: "pet-7", method: "tools/call", params: { name: "getPet", arguments: { petId: 1 } } };
  const called = await expectStatus(await rpc(mcp.path, getPet, mcp.key, session), 200, "getPet");
  assert.equal(JSON.parse((await called.json()).result.content[0].text).id, 1);
  probes++;
  const reached = mcpOrigin.stats.calls["tools/call"];
  await refused(rpc(mcp.path, getPet), 401, -32001, null);
  await refused(rpc(mcp.path, "{", mcp.key), 400, -32700, null);
  await refused(rpc(mcp.path, [getPet], mcp.key), 400, -32600, null);
  await refused(rpc(mcp.path, { ...getPet, params: { name: "unpublished" } }, mcp.key), 404, -32601, "pet-7");
  await refused(rpc(mcp.path, { ...getPet, params: { name: "getPet", arguments: { petId: "wrong" } } }, mcp.key), 400, -32602, "pet-7");
  assert.equal(mcpOrigin.stats.calls["tools/call"], reached);
  await mcp.policy('operations["tools/call:getPet"].rateLimit', { calls: 1, periodSec: 60, per: "instance", by: "subscription", scope: "route" });
  const withLimit = await ready(audienceRelaxed.configDigest);
  await (await expectStatus(await rpc(mcp.path, getPet, mcp.key, session), 200, "MCP tool before rate limit")).arrayBuffer();
  probes++;
  await refused(rpc(mcp.path, getPet, mcp.key, session), 429, -32003, "pet-7");
  const otherTool = { ...getPet, params: { name: "listInventory", arguments: {} } };
  await (await expectStatus(await rpc(mcp.path, otherTool, mcp.key, session), 200, "MCP tool outside rate limit")).arrayBuffer();
  probes++;
  const expectedLogs: { log: string; id: string; outcome: string }[] = [];
  const outcomeCases = [["object", "rpc-error"], ["null", "rpc-error"], ["gzip", "rpc-error"],
    ["nested", "ok"], ["invalid", "ok"]] as const;
  for (const [variant, outcome] of outcomeCases) {
    for (const [root, log] of [[base, rustLog], ["http://bun.test", bunLog]]) {
      const req = new Request(`${root}${mcp.path}?rpc-reply=${variant}`, {
        method: "POST", headers: { "content-type": "application/json", "x-api-key": mcp.key }, body: JSON.stringify(otherTool),
      });
      const response = await (root === base ? fetch(req) : bunGateway.fetchHttp(req, "127.0.0.1"));
      assert.equal(response.status, 200);
      assert.equal(await response.text(), expectedRpcReply(variant));
      const id = response.headers.get("x-request-id");
      assert(id);
      expectedLogs.push({ log: log!, id, outcome });
      probes++;
    }
  }
  for (const item of expectedLogs) {
    let record: { requestId: string; outcome: string } | undefined;
    for (let attempt = 0; attempt < 30 && !record; attempt++) {
      const contents = await Bun.file(item.log).text().catch(() => "");
      record = contents.split("\n").filter((line) => line.endsWith("}")).map((line) => JSON.parse(line))
        .find((line) => line.requestId === item.id && line.outcome);
      if (!record) await Bun.sleep(100);
    }
    assert.equal(record?.outcome, item.outcome, item.id);
  }
  const mcpSession = { ...session, "x-api-key": mcp.key, accept: "text/event-stream" };
  const mcpStream = await expectStatus(await fetch(base + mcp.path, { headers: mcpSession, signal: AbortSignal.timeout(6000) }), 200, "MCP session GET");
  const reader = mcpStream.body!.getReader();
  try {
    const decoder = new TextDecoder();
    let received = "";
    while (!received.includes("notifications/message")) {
      const { done, value } = await reader.read();
      assert(!done, "MCP stream ended before sending the notification");
      received += decoder.decode(value, { stream: true });
    }
    assert.match(received, /: open\r?\n\r?\ndata: /);
  } finally {
    await reader.cancel();
  }
  await expectStatus(await fetch(base + mcp.path, { method: "DELETE", headers: mcpSession }), 204, "MCP session DELETE");
  probes += 2;
  const message = { role: "user", kind: "message", messageId: "m1", parts: [{ kind: "text", text: "is doggie available?" }] };
  const unary = { jsonrpc: "2.0", id: 9, method: "message/send", params: { message } };
  const sent = await expectStatus(await rpc(a2a.path, unary, a2a.key), 200, "A2A message/send");
  assert((await sent.json()).result);
  probes++;
  await refused(rpc(a2a.path, { ...unary, params: { message: { ...message, role: "invalid" } } }, a2a.key), 400, -32602, 9);
  const streaming = { ...unary, method: "message/stream" };
  const streamed = await expectStatus(await rpc(a2a.path, streaming, a2a.key), 200, "A2A message/stream");
  assert.match(streamed.headers.get("content-type")!, /text\/event-stream/);
  assert.match(await streamed.text(), /data:/);
  probes++;
  await a2a.policy("passthrough", undefined);
  const after = await ready(withLimit.configDigest);
  assert.equal(withLimit.runId, before.runId);
  assert.equal(after.runId, before.runId);
  await refused(rpc(a2a.path, streaming, a2a.key), 503, -32004, 9);
  const result = { probes, rpcOutcomeComparisons: expectedLogs.length, routes: after.routes,
    fullySupportedRoutes: after.fullySupportedRoutes, liveUpdates: 2, outcomes: Object.fromEntries(outcomeCases) };
  if (report) await Bun.write(report, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result));
} finally {
  gateway?.kill();
  if (gateway) await gateway.exited;
  bunGateway.stop();
  agentServer.stop(true);
  mcpServer.stop(true);
  keySet.stop(true);
  plane.stop();
  cp.close();
}
