import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Control, type Estate } from "./estate.ts";

const [manifest, output, nestedRoute] = process.argv.slice(2);
assert(manifest && output, "usage: estate-live.ts MANIFEST OUTPUT");
const estate = JSON.parse(readFileSync(manifest, "utf8")) as Estate;
const api = estate.apis.find(route => route.profile === "headers" && route.operations === 2);
assert(api);
const owner = new Control();
await owner.login("pavel");
const base = `/api/resources/${api.id}`;
const ports = [19181, 19182];

async function snapshots() {
  return Promise.all(ports.map(async port => {
    const sample = await (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })).json();
    return { port, runId: sample.runId, digest: sample.configDigest, routes: sample.routes };
  }));
}

async function probe(port: number, path: string, header?: string, basePath = api!.path) {
  const res = await fetch(`http://127.0.0.1:${port}${basePath}${path}`, { signal: AbortSignal.timeout(2000) });
  await res.arrayBuffer();
  return { status: res.status, header: header ? res.headers.get(header) : null };
}

async function converge(from: number, predicate: (port: number) => Promise<boolean>) {
  return Promise.all(ports.map(async port => {
    while (Date.now() - from < 120_000) {
      if (await predicate(port).catch(() => false)) return { port, ms: Date.now() - from };
      await Bun.sleep(200);
    }
    throw new Error(`gateway ${port} did not converge`);
  }));
}

const before = await snapshots();
const beganAt = new Date().toISOString();
const changeId = crypto.randomUUID().slice(0, 8);
const marker = `x-lab-live-policy-${changeId}`;
const operation = `/live-${changeId}`;
for (const port of ports) {
  assert.deepEqual(await probe(port, "/read", marker), { status: 200, header: null });
  assert.equal((await probe(port, operation)).status, 404);
}

const policyAt = Date.now();
await owner.request("PUT", `${base}/policy/units/headers.response`, {
  value: { set: { "x-lab-policy": "estate", [marker]: "reloaded" } },
});
const policy = await converge(policyAt, async port => {
  const reply = await probe(port, "/read", marker);
  return reply.status === 200 && reply.header === "reloaded";
});

const history = await (await owner.request("GET", `${base}/revisions`)).json() as { items: { id: string }[] };
const revision = history.items[0];
assert(revision);
const spec = await (await owner.request("GET", `/api/revisions/${revision.id}/spec?format=original`)).json() as { paths: Record<string, unknown> };
assert(spec.paths["/read"]);
spec.paths[operation] = { get: { operationId: `liveCheck-${changeId}`, responses: { "200": { description: "Canary" } } } };
const created = await (await owner.request("POST", `${base}/revisions`, { spec })).json() as { rev: number };
assert(Number.isInteger(created.rev));
const apiAt = Date.now();
await owner.request("POST", `${base}/releases`, { revision: created.rev, environment: "dev" });
const release = await converge(apiAt, async port => {
  const reply = await probe(port, operation, marker);
  return reply.status === 200 && reply.header === "reloaded";
});
let nested;
if (nestedRoute === "nested") {
  const name = `live-canary-${changeId}`;
  const { id } = await (await owner.request("POST", "/api/resources", {
    kind: "rest", name, applicationId: "application_platform", apiVersion: "v1", domain: "IT", subdomain: "Solution",
  })).json() as { id: string };
  const resource = `/api/resources/${id}`;
  const initialPath = `${api.path}/${name}`;
  const movedPath = `${initialPath}-moved`;
  await owner.request("POST", `${resource}/revisions`, { spec: {
    openapi: "3.0.0", info: { title: name, version: "1" }, paths: { "/read": { get: { responses: { "200": { description: "Canary" } } } } },
  } });
  const bind = (basePath: string) => owner.request("PUT", `${resource}/routes`, { environment: "dev", host: "*", basePath });
  await bind(initialPath);
  await owner.request("PUT", `${resource}/binding`, { environment: "dev", urls: ["http://127.0.0.2:19083/fast"] });
  await owner.request("PUT", `${resource}/policy/units/rewrite`, { value: { stripBasePath: true } });
  const addAt = Date.now();
  await owner.request("POST", `${resource}/releases`, { revision: 1, environment: "dev" });
  const added = await converge(addAt, async port => (await probe(port, "/read", undefined, initialPath)).status === 200);
  const moveAt = Date.now();
  await bind(movedPath);
  const moved = await converge(moveAt, async port => (await probe(port, "/read", undefined, initialPath)).status === 404 &&
    (await probe(port, "/read", undefined, movedPath)).status === 200 && (await probe(port, "/read", marker)).header === "reloaded");
  const withdrawAt = Date.now();
  await owner.request("DELETE", `${resource}/releases?environment=dev`);
  const withdrawn = await converge(withdrawAt, async port => (await probe(port, "/read", undefined, movedPath)).status === 404);
  nested = { initialPath, movedPath, added, moved, withdrawn };
}
const after = await snapshots();
for (const [index, sample] of after.entries()) {
  assert.equal(sample.runId, before[index]!.runId);
  assert.equal(sample.routes, before[index]!.routes);
  assert.notEqual(sample.digest, before[index]!.digest);
}
assert.equal(after[0]!.digest, after[1]!.digest);
const result = { beganAt, finishedAt: new Date().toISOString(), apiPath: api.path, operation, before, policy, release, nested, after };
writeFileSync(output, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
