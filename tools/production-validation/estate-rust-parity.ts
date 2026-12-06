import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Estate, EstateApi } from "./estate.ts";

const [manifest, fixtures, port] = process.argv.slice(2);
assert(manifest && fixtures && port, "usage: estate-rust-parity.ts MANIFEST SOAP_FIXTURES PORT");
const estate: Estate = await Bun.file(manifest).json();
const base = `http://127.0.0.1:${port}`;
const resources = ["projects", "issues", "spaces", "pages", "attachments", "permissions", "audit"];
const basic = "Basic " + Buffer.from("synthetic-user:synthetic-password").toString("base64");
const jwtResponse = await fetch("http://127.0.0.2:19083/lab-jwt");
assert.equal(jwtResponse.status, 200);
const jwt = "Bearer " + await jwtResponse.text();
const introspection = "Bearer synthetic-introspection-token";
const certificate = { "x-client-cert-subject-dn": "CN=synthetic", "x-client-cert-issuer-dn": "CN=synthetic CA", "x-client-cert-verify": "SUCCESS" };
const action = (name: string) => `"urn:lab:enterprise:${name}"`;
const soap = (name: string, value = "<m:value>item</m:value>") =>
  `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="urn:lab:enterprise"><s:Body><m:${name}Request>${value}</m:${name}Request></s:Body></s:Envelope>`;
const json = JSON.stringify({ id: 1, title: "test", rows: [] });
const send = (path: string, init?: RequestInit) => fetch(base + path, { signal: AbortSignal.timeout(10_000), ...init });
const expect = async (path: string, status: number, init?: RequestInit) => {
  const result = await send(path, init);
  const body = await result.text();
  assert.equal(result.status, status, `${path}: ${body.slice(0, 180)}`);
  return { headers: result.headers, body };
};
const api = (profile: EstateApi["profile"], kind: EstateApi["kind"] = "rest") => {
  const result = estate.apis.find(api => api.profile === profile && api.kind === kind);
  assert(result, `manifest lacks ${kind}/${profile}`);
  return result.path;
};
async function websocket(path: string, verifyIdle = false) {
  const ws = new WebSocket(base.replace(/^http/, "ws") + path);
  const done = Promise.withResolvers<void>();
  const marker = `parity-${crypto.randomUUID()}`;
  let echo = false;
  ws.addEventListener("open", () => ws.send(marker));
  ws.addEventListener("message", event => {
    if (event.data !== marker || echo) done.reject(new Error("Wrong or duplicate WebSocket echo"));
    echo = true;
    if (!verifyIdle) ws.close(1000);
  });
  ws.addEventListener("error", () => done.reject(new Error("WebSocket failed")));
  ws.addEventListener("close", event => {
    if (!echo || event.code !== 1000 || (verifyIdle && event.reason !== "idle")) {
      done.reject(new Error(`Unexpected WebSocket close ${event.code} ${event.reason}`));
    } else done.resolve();
  });
  const timer = setTimeout(() => done.reject(new Error("WebSocket probe timed out")), 8000);
  try { await done.promise; }
  finally { clearTimeout(timer); ws.close(); }
}

const failover = api("failover");
const write = { method: "POST", body: json, headers: { "content-type": "application/json" } };
await expect(failover + "/write", 503, write);
for (let attempt = 0; attempt < 4; attempt++) {
  assert.equal((await expect(failover + "/read", 200)).headers.get("x-lab-origin"), "estate");
}
assert.equal((await expect(failover + "/write", 200, write)).headers.get("x-lab-origin"), "estate");

const cases = estate.apis.flatMap(api => Array.from({ length: api.operations }, (_, op) => ({ api, op })));
const counts = { rest: 0, soap: 0 };
const errors: string[] = [];
let failures = 0;
let next = 0;
const startedAt = performance.now();
await Promise.all(Array.from({ length: 64 }, async () => {
  while (next < cases.length) {
    const { api, op } = cases[next++]!;
    const name = op === 0 ? "Read" : `Action${op}`;
    const headers: Record<string, string> = {
      "x-fixture": "client",
      ...(api.profile === "basic" ? { authorization: basic } : {}),
      ...(api.profile === "jwt" ? { authorization: jwt } : {}),
      ...(api.profile === "introspection" ? { authorization: introspection } : {}),
      ...(api.profile === "mtls" ? certificate : {}),
    };
    let path: string;
    let body: string | undefined;
    if (api.kind === "soap") {
      path = api.path;
      body = soap(name);
      Object.assign(headers, { "content-type": "text/xml", soapaction: action(name) });
    } else {
      path = api.path + (op === 0 ? "/read" : op === 1 ? "/write" : `/${resources[op % resources.length]}/1/action-${op}`);
      if (api.profile === "stream" && op >= 2) path = api.path + (op === 2 ? "/events" : "/socket");
      if (api.profile === "slow") path += "?rehearsal=1";
      if (api.profile === "kafka") path = api.path + "/topics/demo";
      if (op === 1 || api.profile === "kafka") {
        headers["content-type"] = "application/json";
        body = json;
      }
    }
    try {
      if (api.profile === "stream" && op === 3) {
        await websocket(path);
        counts.rest++;
        continue;
      }
      const status = ({ denied: 403, bad: 503, unavailable: 502, timeout: 504, subscriber: 401 } as Record<string, number>)[api.profile] ?? 200;
      const result = await expect(path, status, { body, method: body === undefined ? "GET" : "POST", headers });
      if (status === 200) {
          assert.equal(result.headers.get("x-lab-origin"), "estate");
          if (api.kind === "soap") {
            if (api.profile === "transform") assert.deepEqual(JSON.parse(result.body), { value: "result" });
            else assert.ok(result.body.includes(`${name}Response`));
          } else if (api.profile === "stream" && op === 2) {
            assert.equal(result.body, "data: first\n\ndata: last\n\n");
            assert.equal(result.headers.get("x-accel-buffering"), "no");
          } else {
            assert.deepEqual(JSON.parse(result.body), { id: 1, title: "issue", rows: [] });
            if (api.profile === "kafka") assert.equal(result.headers.get("x-lab-kafka-topic"), "demo");
          }
      }
      counts[api.kind]++;
    } catch (error) {
      if (failures++ < 15) errors.push(`${api.path} operation ${op} ${api.profile}: ${String(error)}`);
    }
  }
}));
console.log(JSON.stringify({ attempts: cases.length, elapsedSec: (performance.now() - startedAt) / 1000, counts, failures, errors }));
assert.equal(failures, 0);

const sse = await send(api("stream") + "/events?parity=first-byte");
assert.equal(sse.status, 200);
const reader = sse.body!.getReader();
const first = await reader.read();
assert.equal(new TextDecoder().decode(first.value), "data: first\n\n");
const last = await reader.read();
assert.equal(new TextDecoder().decode(last.value), "data: last\n\n");
assert.equal((await reader.read()).done, true);
await websocket(api("stream") + "/socket", true);

const headerRoute = api("headers") + "/read";
const cors = await expect(headerRoute, 204, { method: "OPTIONS", headers: { origin: "https://client.test", "access-control-request-method": "GET" } });
assert.equal(cors.headers.get("access-control-allow-origin"), "https://client.test");
assert.equal((await expect(headerRoute, 200)).headers.get("x-lab-policy"), "estate");
await expect(api("rules") + "/read", 403);
await expect(api("basic") + "/read", 401);
await expect(api("jwt") + "/read", 401, { headers: { authorization: jwt.slice(0, -6) + "abcdef" } });
await expect(api("introspection") + "/read", 401, { headers: { authorization: "Bearer inactive" } });
const mtls = api("mtls") + "/read";
await expect(mtls, 401);
await expect(mtls, 401, { headers: { ...certificate, "x-client-cert-verify": "FAILED" } });
await expect(mtls, 403, { headers: { ...certificate, "x-client-cert-issuer-dn": "CN=wrong CA" } });
const typed = estate.apis.find(api => api.kind === "rest" && api.profile === "both" && api.operations > 2)!;
await expect(typed.path + "/spaces/not-an-integer/action-2", 400);

const cache = api("cache") + "/read?parity-probe=1";
assert.equal((await expect(cache, 200)).headers.get("x-cache"), "miss");
const hit = await expect(cache, 200);
assert.equal(hit.headers.get("x-cache"), "hit");
assert.equal(hit.headers.get("cache-control"), "private, max-age=20");
assert.match(hit.headers.get("age") ?? "", /^\d+$/);
assert.equal((await expect(cache, 200, { headers: { cookie: "parity=private" } })).headers.get("x-cache"), null);

const concurrent = await Promise.all(Array.from({ length: 20 }, async () => {
  const result = await send(api("slow") + "/read?rehearsal=1");
  await result.arrayBuffer();
  if (result.status === 503) assert.equal(result.headers.get("retry-after"), "1");
  assert.ok(result.status === 200 || result.status === 503);
  return result.status;
}));
assert.ok(concurrent.includes(200) && concurrent.includes(503));

const warningPath = api("warning") + "/write?result=invalid";
const health = async () => (await (await send("/healthz")).json()).validationWarnings.observed as number;
const before = await health();
await expect(warningPath, 200, { method: "POST", body: '{"unexpected":true}', headers: { "content-type": "application/json" } });
await expect(warningPath, 400, { method: "POST", body: '{"invalid":', headers: { "content-type": "application/json" } });
const warningDeadline = performance.now() + 3000;
while ((await health()) < before + 2 && performance.now() < warningDeadline) await Bun.sleep(20);
assert.ok((await health()) >= before + 2);
await expect(api("disabled", "soap"), 400, { method: "POST", body: soap("Read"), headers: { "content-type": "text/xml", soapaction: action("Action1") } });

const hash = (bytes: ArrayBuffer) => createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
const fixtureIndex = await Bun.file(`${fixtures}/index.json`).json();
let largeBodiesVerified = 0;
for (const fixture of ["soap-upload-40", "soap-gzip-20"]) {
  const index = fixtureIndex[fixture];
  const firstWideRoute = estate.apis.find(api => api.kind === "soap" && api.profile === "both")!;
  const result = await send(`${firstWideRoute.path}?result=${fixture}`, {
    method: "POST", body: Bun.file(`${fixtures}/${fixture}.request.xml`),
    headers: { "content-type": "text/xml", soapaction: action("Read") },
  });
  assert.equal(result.status, 200, await (result.ok ? Promise.resolve("") : result.text()));
  assert.equal(result.headers.get("x-lab-request-sha256"), index.requestSha256);
  const response = await result.arrayBuffer();
  assert.equal(response.byteLength, index.responseBytes);
  assert.equal(hash(response), index.responseSha256);
  largeBodiesVerified++;
}
console.log(JSON.stringify({ cors: 204, cache: "miss, hit, credential bypass", warning: "two observed schema failures", streams: "SSE incremental body and WebSocket echo and idle closure", largeBodiesVerified, admitted: concurrent.filter(status => status === 200).length, shed: concurrent.filter(status => status === 503).length }));
