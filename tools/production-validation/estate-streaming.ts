import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { Control } from "./estate.ts";

const [output] = process.argv.slice(2);
assert(output, "usage: estate-streaming.ts OUTPUT");
const part = new Uint8Array(32 * 1024).fill(73);
const bytesExpected = 8 * part.byteLength;
const fixture = "?lab-trickle=1";

async function upload(base: string) {
  let chunks = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (chunks === 8) return controller.close();
      if (chunks > 0) await Bun.sleep(100);
      controller.enqueue(part);
      chunks++;
    },
  });
  const at = performance.now();
  const result = await fetch(base + "/write" + fixture, {
    method: "POST", body, headers: { "content-type": "application/octet-stream" }, signal: AbortSignal.timeout(8000),
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("x-lab-origin"), "estate");
  const receipt = await result.json() as { bytes: number; arrivalSpanMs: number };
  assert.equal(receipt.bytes, bytesExpected);
  return { ...receipt, durationMs: performance.now() - at };
}

async function download(base: string) {
  const at = performance.now();
  const result = await fetch(base + "/read" + fixture, { signal: AbortSignal.timeout(8000) });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("x-lab-origin"), "estate");
  assert(result.body);
  let bytes = 0;
  let firstBytesMs = 0;
  let lastBytesMs = 0;
  for await (const chunk of result.body) {
    if (bytes === 0) firstBytesMs = performance.now() - at;
    assert(chunk.every(byte => byte === 73));
    bytes += chunk.byteLength;
    lastBytesMs = performance.now() - at;
    await Bun.sleep(100);
  }
  assert.equal(bytes, bytesExpected);
  return { bytes, firstBytesMs, lastBytesMs };
}

const control = new Control();
await control.login("pavel");
const name = `binary-trickle-${crypto.randomUUID().slice(0, 8)}`;
const { id } = await (await control.request("POST", "/api/resources", {
  kind: "rest", name, applicationId: "application_platform", apiVersion: "v1", domain: "IT", subdomain: "Solution",
})).json() as { id: string };
const resource = `/api/resources/${id}`;
const path = `/it/solution/${name}`;
const responses = { "200": { description: "OK" } };
await control.request("POST", `${resource}/revisions`, { spec: {
  openapi: "3.0.0", info: { title: name, version: "1.0.0" },
  paths: { "/read": { get: { responses } }, "/write": { post: { responses } } },
} });
await control.request("PUT", `${resource}/routes`, { environment: "dev", host: "*", basePath: path });
await control.request("PUT", `${resource}/binding`, { environment: "dev", urls: ["http://127.0.0.2:19083/fast"] });
await control.request("PUT", `${resource}/policy/units/rewrite`, { value: { stripBasePath: true } });
await control.request("PUT", `${resource}/policy/units/validate`, { value: {
  request: "disabled", response: "disabled", downgradeReason: "Binary streaming workload",
  always: { maxBodyBytes: 2 * 1024 * 1024, contentType: ["application/octet-stream"] },
} });
await control.request("POST", `${resource}/releases`, { revision: 1, environment: "dev" });
let matrix;
try {
  const ports = (process.env.APIM_ESTATE_STREAM_PORTS ?? "19080,19181,19182").split(",").map(Number);
  assert(ports.every(port => Number.isInteger(port) && port > 0 && port <= 65535));
  const deadline = Date.now() + 30_000;
  await Promise.all(ports.map(async port => {
    while (Date.now() < deadline) {
      const response = await fetch(`http://127.0.0.1:${port}${path}/read`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
      if (response?.ok && response.headers.get("x-lab-origin") === "estate") return response.arrayBuffer();
      await response?.body?.cancel();
      await Bun.sleep(200);
    }
    throw new Error(`binary API did not activate on port ${port}`);
  }));
  matrix = await Promise.all(ports.map(async port => {
    const base = `http://127.0.0.1:${port}${path}`;
    const [sent, received] = await Promise.all([upload(base), download(base)]);
    return { port, upload: sent, download: received };
  }));
} finally {
  await control.request("DELETE", `${resource}/releases?environment=dev`);
}
writeFileSync(output, JSON.stringify(matrix, null, 2));
for (const result of matrix) {
  assert(result.upload.arrivalSpanMs >= 300, `origin received a buffered upload through ${result.port}`);
  assert(result.download.firstBytesMs < 650, `late streaming first bytes through ${result.port}`);
  assert(result.download.lastBytesMs - result.download.firstBytesMs >= 400, `unpaced download through ${result.port}`);
}
console.log(JSON.stringify(matrix));
