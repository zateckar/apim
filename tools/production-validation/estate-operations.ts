import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import type { Estate } from "./estate.ts";

const [manifest, output] = process.argv.slice(2);
assert(manifest && output, "usage: estate-operations.ts MANIFEST OUTPUT");
const { apis } = JSON.parse(readFileSync(manifest, "utf8")) as Estate;
const resources = ["projects", "issues", "spaces", "pages", "attachments", "permissions", "audit"];
const endpoints = apis.flatMap(api => {
  if (api.profile === "stream" || api.profile === "kafka") return [];
  const first = api.kind === "rest" ? 2 : 1;
  return Array.from({ length: api.operations - first }, (_, index) => ({ api, op: first + index }));
});
const startedAt = new Date().toISOString();
const counts = { rest: 0, soap: 0 };
const errors: string[] = [];
let failures = 0;
let next = 0;
await Promise.all(Array.from({ length: 64 }, async () => {
  while (next < endpoints.length) {
    const { api, op } = endpoints[next++]!;
    try {
      const soap = api.kind === "soap";
      const operation = `Action${op}`;
      const path = api.path + (soap ? "" : `/${resources[op % resources.length]}/1/action-${op}`);
      const body = soap ? `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="urn:lab:enterprise"><s:Body><m:${operation}Request><m:value>item</m:value></m:${operation}Request></s:Body></s:Envelope>` : undefined;
      const response = await fetch(`http://127.0.0.1:19080${path}`, {
        method: soap ? "POST" : "GET", body, signal: AbortSignal.timeout(10_000), headers: {
          "x-fixture": "client", ...(soap ? { "content-type": "text/xml", soapaction: `"urn:lab:enterprise:${operation}"` } : {}),
        },
      });
      const text = await response.text();
      assert.equal(response.status, 200);
      assert(soap && api.profile !== "transform" ? text.includes(`${operation}Response`) : text.length > 0);
      counts[api.kind]++;
    } catch (error) {
      if (failures++ < 10) errors.push(`${api.path} operation ${op}: ${String(error)}`);
    }
  }
}));

const slow = apis.find(api => api.profile === "slow");
const cors = apis.find(api => api.profile === "headers");
assert(slow && cors);
const pressure = await Promise.all(Array.from({ length: 20 }, async () => {
  const response = await fetch(`http://127.0.0.1:19181${slow.path}/read?rehearsal=1`, { signal: AbortSignal.timeout(6000) });
  await response.arrayBuffer();
  if (response.status === 503) assert.equal(response.headers.get("retry-after"), "1");
  return response.status;
}));
const concurrency = { admitted: pressure.filter(status => status === 200).length, shed: pressure.filter(status => status === 503).length };
assert(concurrency.admitted > 0 && concurrency.shed > 0 && concurrency.admitted + concurrency.shed === pressure.length);
const preflight = await fetch(`http://127.0.0.1:19080${cors.path}/read`, {
  method: "OPTIONS", signal: AbortSignal.timeout(6000),
  headers: { origin: "https://client.test", "access-control-request-method": "GET" },
});
await preflight.arrayBuffer();
assert.equal(preflight.status, 204);
assert.equal(preflight.headers.get("access-control-allow-origin"), "https://client.test");
const data = { startedAt, finishedAt: new Date().toISOString(), attempts: endpoints.length, counts, failures, errors, concurrency, corsStatus: preflight.status };
writeFileSync(output, JSON.stringify(data, null, 2));
console.log(JSON.stringify(data));
assert.equal(failures, 0);
