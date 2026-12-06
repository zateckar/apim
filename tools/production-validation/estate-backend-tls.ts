import assert from "node:assert/strict";
import { Control, type Estate } from "./estate.ts";

const [action, manifest, directory, stateFile] = process.argv.slice(2);
assert(action && manifest && directory && stateFile, "usage: estate-backend-tls.ts ACTION MANIFEST PKI_DIR STATE");
const estate = await Bun.file(manifest).json() as Estate;
const routes = estate.apis.filter(api => api.kind === "rest" && api.profile === "both");
assert.equal(estate.apis.length, 1000);
assert.equal(routes.length, 99);
const ports = [19181, 19182, 19184, 19185, 19186, 19187, 19188, 19189];
const allPorts = [...ports, 19084];
const endpoints = { http: "http://127.0.0.2:19083/fast", tls: "https://127.0.0.2:19085/fast",
  mtls: "https://127.0.0.2:19086/fast", wrongName: "https://127.0.0.2:19087/fast",
  unknownCa: "https://127.0.0.2:19088/fast" };

const control = new Control();
await control.login("alice");
const state: { anchor?: string; client?: string; wrong?: string; chain?: string } = await Bun.file(stateFile).exists()
  ? await Bun.file(stateFile).json() : {};
const save = () => Bun.write(stateFile, JSON.stringify(state));

async function bind(route: typeof routes[number], url: string, clientCertRef?: string) {
  await control.request("PUT", `/api/resources/${route.id}/binding`, { environment: "dev", urls: [url], clientCertRef });
}

async function expectation(port: number, route: typeof routes[number], status: number, transport?: string) {
  const requestId = crypto.randomUUID();
  const response = await fetch(`http://127.0.0.1:${port}${route.path}/read?lab-tls-socket=1`,
    { headers: { "x-request-id": requestId }, signal: AbortSignal.timeout(3_000) });
  const observed = { port, status: response.status, transport: response.headers.get("x-lab-backend-transport"),
    upstreamPeerPort: Number(response.headers.get("x-lab-backend-peer-port")) || null };
  await response.arrayBuffer();
  assert.equal(response.headers.get("x-request-id"), requestId, `response did not come from gateway on port ${port}`);
  assert.equal(observed.status, status, JSON.stringify(observed));
  assert.equal(observed.transport, transport ?? null, JSON.stringify(observed));
  return observed;
}

function checkFleet(routesToCheck: typeof routes, status: number, transport?: string) {
  return Promise.all(allPorts.map(async (port, index) =>
    expectation(port, routesToCheck[index % routesToCheck.length]!, status, transport)));
}

async function converge(routesToCheck: typeof routes, status: number, transport?: string) {
  const deadline = Date.now() + 40_000;
  for (;;) {
    try {
      return await checkFleet(routesToCheck, status, transport);
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(200);
    }
  }
}

async function health() {
  const peers = await Promise.all(ports.map(async port => {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2_000) });
    const { ok, routes: size, configDigest, runId } = await response.json();
    assert(ok && size === 1000);
    return { port, configDigest, runId, routes: size };
  }));
  assert.equal(new Set(peers.map(peer => peer.configDigest)).size, 1);
  assert.equal(new Set(peers.map(peer => peer.runId)).size, ports.length);
  return peers;
}

async function settledHealth(previousDigest?: string) {
  const deadline = Date.now() + 40_000;
  for (;;) {
    try {
      const peers = await health();
      assert.notEqual(peers[0]!.configDigest, previousDigest, "configuration has not activated");
      return peers;
    }
    catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(200);
    }
  }
}

async function bindEstate(transport: "http" | "tls" | "mtls") {
  if (transport === "mtls") assert(state.client);
  for (let i = 0; i < routes.length; i += 6) {
    await Promise.all(routes.slice(i, i + 6).map(route => bind(route, endpoints[transport],
      transport === "mtls" ? state.client : undefined)));
  }
  // Every binding uses the public control-plane API. Check the last batch across the fleet before
  // starting load so the driver won't mistake a partially activated snapshot for the new mode.
  const outcomes = await converge(routes.slice(-6), 200, transport);
  const peers = await settledHealth();
  const upstreamSockets = transport === "http" ? undefined : await Promise.all(ports.map(async port => {
    const samples = [];
    for (let i = 0; i < 10; i++) samples.push((await expectation(port, routes[0]!, 200, transport)).upstreamPeerPort);
    assert(samples.every(sample => sample !== null), "the origin did not report its peer port");
    return { port, exchanges: samples.length, uniquePeerPorts: new Set(samples).size };
  }));
  console.log(JSON.stringify({ transport, routesChanged: routes.length, outcomes, peers, upstreamSockets }));
}

async function identity(name: string) {
  return { certPem: await Bun.file(`${directory}/${name}.pem`).text(),
    keyPem: await Bun.file(`${directory}/${name}.key`).text() };
}

async function uploadIdentity(name: string, chain?: string) {
  const result = await control.request("POST", "/api/certificates", {
    environment: "dev", applicationId: "application_platform", name: `wsl-upstream-${name}-${crypto.randomUUID().slice(0, 8)}`,
    ...await identity(name),
    chainPem: chain ? await Bun.file(`${directory}/${chain}.pem`).text() : undefined,
  });
  return (await result.json()).id as string;
}

async function probe() {
  assert(!state.anchor && !state.client);
  const route = routes[0]!;
  const other = routes[1]!;
  const before = await settledHealth();
  const results: Record<string, unknown> = {};
  try {
    await bind(route, endpoints.tls);
    results.unregisteredCa = await converge([route], 502);
    const created = await control.request("POST", "/api/trust/anchors", {
      environment: "dev", name: `wsl-upstream-${crypto.randomUUID().slice(0, 8)}`,
      pem: await Bun.file(`${directory}/server-ca.pem`).text(),
    });
    state.anchor = (await created.json()).id;
    await save();
    results.trustedTls = await converge([route], 200, "tls");
    await bind(route, endpoints.wrongName);
    results.wrongServerName = await converge([route], 502);
    await bind(route, endpoints.unknownCa);
    results.otherServerCa = await converge([route], 502);

    state.client = await uploadIdentity("client");
    await save();
    state.wrong = await uploadIdentity("wrong-client");
    await save();
    await bind(route, endpoints.mtls);
    results.noClientIdentity = await converge([route], 502);
    await bind(route, endpoints.mtls, state.client);
    results.validMtls = await converge([route], 200, "mtls");
    // Warm authorized sockets at exactly the same origin before the peer route dials it without
    // an identity. Its outcome must still reflect the peer's own TLS context.
    const warmDigest = (await settledHealth())[0]!.configDigest;
    await bind(other, endpoints.mtls);
    await settledHealth(warmDigest);
    for (let pass = 0; pass < 3; pass++) {
      await checkFleet([route], 200, "mtls");
      results.noIdentityAfterWarmMtls = await checkFleet([other], 502);
    }
    const noIdentityDigest = (await settledHealth())[0]!.configDigest;
    await bind(other, endpoints.mtls, state.wrong);
    await settledHealth(noIdentityDigest);
    await checkFleet([route], 200, "mtls");
    results.otherClientCaAfterWarmMtls = await checkFleet([other], 502);

    // Keep the binding and certificate ID fixed while changing the thumbprint and signer.
    const beforeRenewal = (await settledHealth())[0]!.configDigest;
    await control.request("POST", `/api/certificates/${state.client}/renew`, await identity("wrong-renewal"));
    const wrongSigner = await settledHealth(beforeRenewal);
    results.renewedWithUntrustedSigner = await checkFleet([route], 502);
    await control.request("POST", `/api/certificates/${state.client}/renew`, await identity("rotated-client"));
    await settledHealth(wrongSigner[0]!.configDigest);
    results.rotatedIdentity = await checkFleet([route], 200, "mtls");
    const after = await settledHealth();
    assert.deepEqual(after.map(peer => peer.runId), before.map(peer => peer.runId));
    console.log(JSON.stringify({ results, unchangedRunIds: true, routes: 1000 }));
  } finally {
    await Promise.all([bind(route, endpoints.http), bind(other, endpoints.http)]);
    await converge([route, other], 200, "http");
  }
}

async function streamingProbe() {
  const route = estate.apis.find(api => api.kind === "rest" && api.profile === "stream");
  assert(route && state.client && state.anchor);
  const before = await settledHealth();
  state.chain = await uploadIdentity("client-with-chain", "client-intermediate");
  await save();
  const message = "verified upstream echo";

  function websocket(port: number) {
    return new Promise<{ echo?: string; close?: number; reason?: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${route!.path}/socket`);
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error(`WebSocket timed out through port ${port}`));
      }, 5000);
      ws.addEventListener("open", () => ws.send(message));
      ws.addEventListener("message", event => {
        clearTimeout(timeout);
        resolve({ echo: String(event.data) });
        ws.close();
      });
      ws.addEventListener("close", event => {
        clearTimeout(timeout);
        resolve({ close: event.code, reason: event.reason });
      });
    });
  }

  async function check(backend: string, client: string | undefined, transport?: string) {
    const digest = (await settledHealth())[0]!.configDigest;
    await bind(route!, backend, client);
    await settledHealth(digest);
    return Promise.all(allPorts.map(async port => {
      const result = await fetch(`http://127.0.0.1:${port}${route!.path}/events`, { signal: AbortSignal.timeout(5000) });
      assert.equal(result.status, transport ? 200 : 502);
      assert.equal(result.headers.get("x-lab-backend-transport"), transport ?? null);
      const text = await result.text();
      if (transport) assert.equal(text, "data: first\n\ndata: last\n\n");
      const socket = await websocket(port);
      if (transport) assert.equal(socket.echo, message, JSON.stringify({ port, socket }));
      else assert.equal(socket.reason, "backend", JSON.stringify({ port, socket }));
      return { port, sse: result.status, websocket: socket };
    }));
  }

  try {
    const tls = await check(endpoints.tls, undefined, "tls");
    const mtls = await check(endpoints.mtls, state.chain, "mtls");
    const noIdentity = await check(endpoints.mtls, undefined);
    const wrongIdentity = await check(endpoints.mtls, state.wrong);
    const wrongServerName = await check(endpoints.wrongName, undefined);
    const after = await settledHealth();
    assert.deepEqual(after.map(peer => peer.runId), before.map(peer => peer.runId));
    console.log(JSON.stringify({ tls, mtls, noIdentity, wrongIdentity, wrongServerName, unchangedRunIds: true }));
  } finally {
    await bind(route, endpoints.http);
  }
}

if (action === "probe") await probe();
else if (action === "streams") await streamingProbe();
else if (action === "tls" || action === "mtls") await bindEstate(action);
else if (action === "restore" || action === "reset-probe") {
  if (action === "restore") await bindEstate("http");
  if (state.anchor) await control.request("DELETE", `/api/trust/anchors/${state.anchor}`);
  for (const id of [state.client, state.wrong, state.chain]) {
    if (id) await control.request("DELETE", `/api/certificates/${id}`);
  }
  await Bun.write(stateFile, "{}");
} else throw new Error(`Unknown action ${action}`);
