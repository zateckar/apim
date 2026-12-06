import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { Control } from "./estate.ts";

const [fixtures, output] = process.argv.slice(2);
assert(fixtures && output, "usage: estate-reference.ts FIXTURE_DIR OUTPUT");
const control = new Control();
await control.login("pavel");
const suffix = crypto.randomUUID().slice(0, 8);
const references = [
  { name: "jira", path: "/rest/api/3/issue/LAB-1", validQuery: "?updateHistory=false", invalidQuery: "?updateHistory=bad" },
  { name: "confluence", path: "/pages", validQuery: "?limit=20", invalidQuery: "?limit=0" },
] as const;
const peers = [19181, 19182];
const releases: string[] = [];

async function probe(port: number, path: string, query: string) {
  const res = await fetch(`http://127.0.0.1:${port}${path}${query}`, { signal: AbortSignal.timeout(3000) });
  const text = await res.text();
  return { status: res.status, origin: res.headers.get("x-lab-origin"), detail: res.ok ? undefined : text.slice(0, 400) };
}

async function awaitStatus(port: number, path: string, query: string, status: number, from: number) {
  while (Date.now() - from < 45_000) {
    const result = await probe(port, path, query).catch(() => undefined);
    if (result?.status === status) return { port, activationMs: Date.now() - from, ...result };
    await Bun.sleep(200);
  }
  throw new Error(`${port}${path} did not return ${status}`);
}

const published = [];
try {
  for (const reference of references) {
    const name = `reference-${reference.name}-${suffix}`;
    const { id } = await (await control.request("POST", "/api/resources", {
      kind: "rest", name, applicationId: "application_platform", apiVersion: "v1", domain: "IT", subdomain: "Solution",
    })).json() as { id: string };
    const resource = `/api/resources/${id}`;
    const basePath = `/it/solution/${name}`;
    const spec = await Bun.file(`${fixtures}/estate-reference-${reference.name}.json`).json();
    const importAt = performance.now();
    await control.request("POST", `${resource}/revisions`, { spec });
    const importMs = Math.round(performance.now() - importAt);
    await control.request("PUT", `${resource}/routes`, { environment: "dev", host: "*", basePath });
    await control.request("PUT", `${resource}/binding`, { environment: "dev", urls: ["http://127.0.0.2:19083/fast"] });
    await control.request("PUT", `${resource}/policy/units/rewrite`, { value: { stripBasePath: true } });
    const publishAt = Date.now();
    await control.request("POST", `${resource}/releases`, { revision: 1, environment: "dev" });
    releases.push(resource);
    const path = basePath + reference.path;
    const checks = await Promise.all(peers.map(async port => {
      const valid = await awaitStatus(port, path, reference.validQuery, 200, publishAt);
      assert.equal(valid.origin, "estate");
      const invalid = await probe(port, path, reference.invalidQuery);
      assert.equal(invalid.status, 400, invalid.detail ?? "invalid query reached the origin");
      assert.equal(invalid.origin, null);
      return { valid, invalid };
    }));
    published.push({ name: reference.name, importMs, checks });
  }
} finally {
  for (const resource of releases) await control.request("DELETE", `${resource}/releases?environment=dev`);
}

const restoredAt = Date.now();
await Promise.all(peers.map(async port => {
  while (Date.now() - restoredAt < 45_000) {
    const state = await (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3000) })).json();
    if (state.ok && state.routes === 1000) return;
    await Bun.sleep(200);
  }
  throw new Error(`replica ${port} did not return to 1,000 routes`);
}));
writeFileSync(output, JSON.stringify(published, null, 2));
console.log(JSON.stringify(published));
