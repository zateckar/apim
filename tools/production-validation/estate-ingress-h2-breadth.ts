import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import type { Estate } from "./estate.ts";
import { connectH2 } from "./estate-http2.ts";

/** Exercise one operation per assigned API through the TLS ingress at low concurrency. */
const [catalog, report, ingress, ca] = process.argv.slice(2);
assert(catalog && report && ingress && ca);
const { apis }: Estate = JSON.parse(await readFile(catalog, "utf8"));
assert.equal(apis.length, 1000);
const h2 = await connectH2(ingress, await readFile(ca, "utf8"), 4);
const token = await fetch("http://127.0.0.2:19083/lab-jwt");
assert(token.ok);
const jwt = "Bearer " + await token.text();
const basic = "Basic " + Buffer.from("synthetic-user:synthetic-password").toString("base64");
const rest = '{"id":1,"title":"test","rows":[]}';
const soap = '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="urn:lab:enterprise"><s:Body><m:ReadRequest><m:value>item</m:value></m:ReadRequest></s:Body></s:Envelope>';
const expected = new Map([
  ["denied", 403], ["bad", 503], ["unavailable", 502], ["timeout", 504], ["subscriber", 401], ["mtls", 401],
]);
const results: Record<string, { attempted: number; matched: number }> = {};
let next = 0;
const started = performance.now();
const unexpected: { path: string; reason: string }[] = [];
try {
  await Promise.all(Array.from({ length: 20 }, async () => {
    while (next < apis.length) {
      const api = apis[next++]!;
      const stat = results[api.profile] ??= { attempted: 0, matched: 0 };
      stat.attempted++;
      const headers: Record<string, string> = { "x-fixture": "client" };
      if (api.profile === "basic") headers.authorization = basic;
      if (api.profile === "jwt") headers.authorization = jwt;
      if (api.profile === "introspection") headers.authorization = "Bearer synthetic-introspection-token";
      let body: string | undefined;
      let path = api.path;
      if (api.kind === "soap") {
        Object.assign(headers, { "content-type": "text/xml", soapaction: '"urn:lab:enterprise:Read"' });
        body = soap;
      } else if (api.profile === "kafka") {
        path += "/topics/demo";
        headers["content-type"] = "application/json";
        body = rest;
      } else {
        path += api.profile === "slow" ? "/read?rehearsal=1" : "/read";
      }
      const id = crypto.randomUUID();
      headers["x-request-id"] = id;
      try {
        const response = await h2.request(`${ingress}${path}`, { method: body === undefined ? "GET" : "POST", body,
          headers, signal: AbortSignal.timeout(10_000) });
        const content = await response.text();
        assert.equal(response.status, expected.get(api.profile) ?? 200);
        assert.equal(response.headers.get("x-request-id"), id);
        if (response.ok) {
          assert.equal(response.headers.get("x-lab-origin"), "estate");
          if (api.kind === "soap" && api.profile !== "transform") assert(content.includes("ReadResponse"));
          else {
            const json = JSON.parse(content);
            if (api.profile === "transform") assert.equal(json.value, "result");
            else assert.deepEqual(json, { id: 1, title: "issue", rows: [] });
          }
        }
        stat.matched++;
      } catch (error) {
        unexpected.push({ path, reason: String(error) });
      }
    }
  }));
  const evidence = { assigned: apis.length, matched: apis.length - unexpected.length, elapsedMs: performance.now() - started,
    profiles: results, unexpected };
  await writeFile(report, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ assigned: evidence.assigned, matched: evidence.matched, elapsedMs: evidence.elapsedMs }));
} finally {
  h2.close();
}
