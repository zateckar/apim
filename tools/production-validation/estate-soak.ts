import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { type Estate, type EstateApi } from "./estate.ts";

const ingress = "http://127.0.0.1:19080";
const origin = "http://127.0.0.2:19083";
const profiles = ["disabled", "warning", "request", "both"] as const;
const smallJson = JSON.stringify({ id: 1, title: "issue", rows: [] });
const largeJson = JSON.stringify({ id: 1, title: "issue", rows: Array.from({ length: 2048 }, (_, id) => ({ id, message: "x".repeat(224) })) });
const soap = (value: string, field = "value") => `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><m:ReadRequest xmlns:m="urn:lab:enterprise"><m:${field}>${value}</m:${field}></m:ReadRequest></s:Body></s:Envelope>`;
const smallSoap = soap("item");
const largeSoap = soap("x".repeat(256 * 1024));
const largeSoapResponseBytes = Buffer.byteLength(largeSoap.replaceAll("ReadRequest", "ReadResponse"));
const largeJsonResponseBytes = Buffer.byteLength(largeJson);
const verifyBulkIntegrity = process.env.APIM_ESTATE_VERIFY_BULK_INTEGRITY === "1";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const largeSoapHash = verifyBulkIntegrity ? sha256(largeSoap.replaceAll("ReadRequest", "ReadResponse")) : undefined;
const largeJsonHash = verifyBulkIntegrity ? sha256(largeJson) : undefined;
const badSoap = soap("item", "wrongField");
const clientBasic = "Basic " + Buffer.from("synthetic-user:synthetic-password").toString("base64");
const expectedBackendTransport = process.env.APIM_ESTATE_EXPECT_BACKEND_TRANSPORT;

export interface Case {
  api: EstateApi;
  label: string;
  expected: number;
  suffix: string;
  method?: string;
  body?: string;
  timeout?: number;
  headers?: Record<string, string>;
}

interface Stats { count: number; errors: number; limited: number; failures: Record<string, number>; histogram: Record<number, number>; ttfb: Record<number, number>; statuses: Record<string, number>; firstErrors: string[]; bytes: number }
type Metrics = Record<string, Stats>;
export const blank = (): Stats => ({ count: 0, errors: 0, limited: 0, failures: {}, histogram: {}, ttfb: {}, statuses: {}, firstErrors: [], bytes: 0 });
export const add = (record: Record<string | number, number>, key: string | number, increment = 1) => { record[key] = (record[key] ?? 0) + increment; };
export const histogramBucket = (ms: number) => Math.round(Math.log2(Math.max(.001, ms)) * 20);

export function baseCase(estate: Estate, api: EstateApi, jwt: string): Case {
  const c: Case = { api, label: `${api.kind}:${api.profile}`, expected: 200, suffix: "/read" };
  if (api.kind === "soap") return { ...c, suffix: "", method: "POST", body: smallSoap };
  switch (api.profile) {
    case "basic": c.headers = { authorization: clientBasic }; break;
    case "jwt": c.headers = { authorization: `Bearer ${jwt}` }; break;
    case "introspection": c.headers = { authorization: "Bearer synthetic-introspection-token" }; break;
    case "subscriber":
      if (estate.key) c.headers = { "x-api-key": estate.key };
      else c.expected = 401;
      break;
    case "mtls": c.expected = 401; break;
    case "denied": c.expected = 403; break;
    case "bad": c.expected = 503; break;
    case "unavailable": c.expected = 502; break;
    case "timeout": c.expected = 504; c.timeout = 7500; break;
    case "slow": c.timeout = 155_000; break;
    case "rules": c.headers = { "x-fixture": "client" }; break;
    case "kafka": c.method = "POST"; c.suffix = "/topics/synthetic"; c.body = smallJson; break;
  }
  return c;
}

export function validationCase(api: EstateApi, large: boolean, probe: "valid" | "invalid-request" | "invalid-response"): Case {
  const label = `${api.kind}:${api.profile}:${large ? "large" : "small"}:${probe}`;
  const reject = probe === "invalid-request" && (api.profile === "request" || api.profile === "both");
  const rejectResponse = probe === "invalid-response" && api.profile === "both";
  const expected = reject ? 400 : rejectResponse ? 502 : 200;
  const response = probe === "invalid-response" ? "?result=invalid" : large ? "?result=bulk" : "";
  return api.kind === "soap" ? {
    api, label, expected, method: "POST", suffix: response,
    body: probe === "invalid-request" ? badSoap : large ? largeSoap : smallSoap,
  } : {
    api, label, expected, method: "POST", suffix: "/write" + response,
    body: probe === "invalid-request" ? '{"id":"wrong type","title":"invalid","rows":[]}' : large ? largeJson : smallJson,
  };
}

export async function exercise(base: string, c: Case, stats: Stats) {
  const at = performance.now();
  stats.count++;
  let phase = "headers";
  try {
    const soapRequest = c.api.kind === "soap";
    const bulk = c.expected === 200 && c.suffix.includes("result=bulk");
    const expectedHash = bulk ? (soapRequest ? largeSoapHash : largeJsonHash) : undefined;
    const requestId = expectedHash ? randomUUID() : undefined;
    const response = await fetch(base + c.api.path + c.suffix, { method: c.method ?? "GET", body: c.body,
      signal: AbortSignal.timeout(c.timeout ?? 15_000), headers: {
        ...(c.body ? { "content-type": soapRequest ? "text/xml" : "application/json" } : {}),
        ...(soapRequest ? { soapaction: '"urn:lab:enterprise:Read"' } : {}), ...c.headers,
        ...(requestId ? { "x-request-id": requestId } : {}),
      },
    });
    add(stats.ttfb, histogramBucket(performance.now() - at));
    add(stats.statuses, response.status);
    if (response.status === 429 && response.headers.get("x-lab-admission") === "limited") {
      phase = "admission-response";
      assert.equal(response.headers.get("retry-after"), "1");
      assert((await response.text()).length > 0);
      stats.limited++;
      return "limited" as const;
    }
    phase = "status";
    if (response.status !== c.expected) throw new Error(`expected ${c.expected}, status ${response.status}: ${(await response.text()).slice(0, 170)}`);
    // Drain every body, checking full stream completion. Read a short prefix only when the
    // expected response can be distinguished from an identically numbered local rejection.
    phase = "body";
    const sawOrigin = response.headers.get("x-lab-origin") === "estate";
    if (c.api.profile === "denied" && c.expected === 403) assert.equal(await response.text(), "origin forbidden");
    else if (c.expected === 502 && c.label.endsWith("invalid-response")) {
      assert((await response.text()).includes("response does not match"));
    } else if (c.expected === 400 && c.label.endsWith("invalid-request")) {
      const fault = await response.text();
      assert(soapRequest ? fault.includes("Fault") : /expected (?:JSON )?(?:integer|number)|invalid JSON number/.test(fault));
    } else {
      let total = 0;
      const digest = expectedHash ? createHash("sha256") : undefined;
      if (response.body) for await (const chunk of response.body) {
        total += chunk.byteLength;
        digest?.update(chunk);
      }
      stats.bytes += total;
      phase = "integrity";
      if (c.expected === 200) {
        assert(total > 0);
        if (bulk) assert.equal(total, soapRequest ? largeSoapResponseBytes : largeJsonResponseBytes);
        if (digest) {
          assert.equal(response.headers.get("x-request-id"), requestId);
          assert.equal(digest.digest("hex"), expectedHash);
        }
        if (expectedBackendTransport) assert.equal(response.headers.get("x-lab-backend-transport"), expectedBackendTransport);
        if (c.api.profile !== "transform") assert(sawOrigin, "response origin marker absent");
        if (c.api.profile === "headers") assert.equal(response.headers.get("x-lab-policy"), "estate");
      }
    }
    return true;
  } catch (error) {
    stats.errors++;
    add(stats.failures, phase);
    if (stats.firstErrors.length < 5) stats.firstErrors.push(
      `${new Date().toISOString()} ${phase} ${c.method ?? "GET"} ${c.api.path}${c.suffix} ${String(error).slice(0, 260)}`,
    );
    return false;
  } finally {
    add(stats.histogram, histogramBucket(performance.now() - at));
  }
}

export async function stream(api: EstateApi, kind: "sse" | "websocket", stats: Stats, base = ingress) {
  const at = performance.now();
  stats.count++;
  try {
    if (kind === "sse") {
      const r = await fetch(base + api.path + "/events", { signal: AbortSignal.timeout(6000) });
      assert.equal(r.status, 200);
      assert.equal(await r.text(), "data: first\n\ndata: last\n\n");
    } else {
      const ws = new WebSocket(base.replace(/^http/, "ws") + api.path + "/socket");
      const complete = Promise.withResolvers<string>();
      const timer = setTimeout(() => complete.reject(new Error("upgrade timed out")), 4000);
      ws.addEventListener("open", () => ws.send("fixture"));
      ws.addEventListener("message", (msg) => complete.resolve(String(msg.data)));
      ws.addEventListener("error", () => complete.reject(new Error("upgrade failed")));
      try { assert.equal(await complete.promise, "fixture"); }
      finally { clearTimeout(timer); ws.close(); }
    }
  } catch (error) {
    stats.errors++;
    if (stats.firstErrors.length < 5) stats.firstErrors.push(String(error));
  } finally { add(stats.histogram, histogramBucket(performance.now() - at)); }
}

function merge(into: Metrics, from: Metrics) {
  for (const [label, part] of Object.entries(from)) {
    const total = into[label] ??= blank();
    total.count += part.count;
    total.errors += part.errors;
    total.limited += part.limited;
    total.bytes += part.bytes;
    for (const key of ["statuses", "ttfb", "histogram", "failures"] as const) for (const [bucket, count] of Object.entries(part[key])) add(total[key], bucket, count);
    total.firstErrors = [...total.firstErrors, ...part.firstErrors].slice(0, 5);
  }
}

export function percentiles(hist: Stats["histogram"]) {
  const buckets = Object.entries(hist).map(([k, v]) => [Number(k), v] as const).sort((a, b) => a[0] - b[0]);
  const total = buckets.reduce((sum, [, count]) => sum + count, 0);
  return [0.5, 0.95, 0.99].map((p) => {
    let remaining = Math.ceil(p * total);
    for (const [bucket, count] of buckets) if ((remaining -= count) <= 0) return +(2 ** (bucket / 20)).toFixed(3);
    return null;
  });
}

async function runWorker(estate: Estate, out: string, start: number, duration: number, workers: number, index: number, concurrent: number) {
  const jwt = await (await fetch(origin + "/lab-jwt")).text();
  const pick = (predicate: (a: EstateApi) => boolean) => estate.apis.filter(predicate);
  const delayed = new Set(["slow", "timeout"]);
  const special = new Set(["denied", "bad", "unavailable", "failover", "basic", "jwt", "introspection", "mtls", "credentials", "subscriber", "kafka", "stream"]);
  const normal = pick((api) => !special.has(api.profile) && !delayed.has(api.profile));
  const alternate = pick((api) => special.has(api.profile));
  const validation = pick((api) => profiles.some((mode) => api.profile === mode));
  const slow = estate.apis.find(a => a.profile === "slow")!;
  const timedOut = estate.apis.find(a => a.profile === "timeout")!;
  const streams = estate.apis.find(a => a.profile === "stream")!;
  const metrics: Metrics = {};
  const get = (kind: string) => metrics[kind] ??= blank();
  const coverage = new Set<string>();
  const wait = start - Date.now();
  if (wait > 0) await Bun.sleep(wait);
  const end = performance.now() + duration;
  const probe = (c: Case) => { coverage.add(c.api.id); return exercise(ingress, c, get(c.label)); };
  const slowCase = baseCase(estate, slow, jwt);
  if (duration < 120_000) slowCase.suffix += "?rehearsal=1";
  const samples = setInterval(() => {
    const attempts = Object.values(metrics).reduce((sum, m) => sum + m.count, 0);
    const errors = Object.values(metrics).reduce((sum, m) => sum + m.errors, 0);
    appendFileSync(out + ".progress", JSON.stringify({ at: new Date().toISOString(), index, attempts, errors, apis: coverage.size, rssBytes: process.memoryUsage.rss() }) + "\n");
  }, 15_000);

  // Each worker schedules its own lanes and traverses the whole route table. Slow requests
  // occupy separate lanes throughout the hour and leave the fast and validation traffic offered.
  let normalCursor = index;
  let validationCursor = index;
  const tasks = Array.from({ length: concurrent }, (_, lane) => (async () => {
    while (performance.now() < end) {
      if (lane < Math.max(2, Math.floor(concurrent / 6))) {
        const n = validationCursor++;
        const api = validation[n % validation.length]!;
        const large = Math.floor(n / validation.length) % 4 === 1;
        const variant = n % 23;
        const defect = variant === 0 ? "invalid-request" : variant === 1 ? "invalid-response" : "valid";
        await probe(validationCase(api, large && defect === "valid", defect));
      } else {
        const n = normalCursor++;
        await probe(baseCase(estate, normal[n % normal.length]!, jwt));
      }
    }
  })());
  const sequential = (step: (i: number) => Promise<unknown>, pause = 0) => (async () => {
    for (let i = 0; performance.now() < end; i++) {
      await step(i);
      if (pause) await Bun.sleep(pause);
    }
  })();
  tasks.push(sequential((i) => probe(baseCase(estate, alternate[(i + index) % alternate.length]!, jwt)), 70));
  if (index === 0) {
    tasks.push(sequential(() => probe(slowCase), duration < 120_000 ? 200 : 0), sequential(() => probe(baseCase(estate, timedOut, jwt)), 4000));
    tasks.push(sequential(() => stream(streams, "sse", get("sse")), 200), sequential(() => stream(streams, "websocket", get("websocket")), 200));
  }
  if (index === workers - 1 && index !== 0 && duration >= 120_000) tasks.push(sequential(() => probe(slowCase)));
  await Promise.all(tasks);
  clearInterval(samples);
  writeFileSync(out, JSON.stringify({ metrics, covered: [...coverage] }));
}

async function main() {
  const [manifest, out, secondsText, concurrencyText, workerIndex, workerCount, startAt] = process.argv.slice(2);
  assert(manifest && out, "usage: estate-soak.ts MANIFEST OUTPUT_PREFIX [SECONDS] [CONCURRENCY]");
  const estate = JSON.parse(readFileSync(manifest, "utf8")) as Estate;
  const seconds = Number(secondsText ?? 3600);
  const concurrency = Number(concurrencyText ?? 96);
  assert(Number.isInteger(seconds) && seconds >= 1 && Number.isInteger(concurrency) && concurrency >= 4);
  if (workerIndex !== undefined) return runWorker(estate, out, Number(startAt), seconds * 1000, Number(workerCount), Number(workerIndex), concurrency);
  const healthUrls = [19181, 19182].map(port => `http://127.0.0.1:${port}/healthz`);
  const health = async () => Promise.all(healthUrls.map(async (url) => (await fetch(url, { signal: AbortSignal.timeout(2000) })).json()));
  const readyBy = Date.now() + 240_000;
  while (true) {
    const samples = await health().catch(() => []);
    if (samples.length === 2 && samples.every((sample) => sample.ok && sample.routes === estate.apis.length)) break;
    if (Date.now() >= readyBy) throw new Error(`gateways did not activate ${estate.apis.length} routes: ${JSON.stringify(samples).slice(0, 800)}`);
    await Bun.sleep(500);
  }
  const workers = Math.min(4, Math.floor(concurrency / 4));
  const start = Date.now() + 2500;
  console.log(`[soak] ${estate.apis.length} published routes, ${seconds}s, ${concurrency} fast/validation workers in ${workers} processes`);
  const sample = async () => {
    const data = await health().catch((error) => ({ error: String(error) }));
    appendFileSync(out + ".health.ndjson", JSON.stringify({ time: new Date().toISOString(), data }) + "\n");
  };
  await sample();
  const clock = setInterval(() => void sample(), 15_000);
  const children = Array.from({ length: workers }, (_, index) => {
    const lanes = Math.floor(concurrency / workers) + (index < concurrency % workers ? 1 : 0);
    return Bun.spawn([process.execPath, import.meta.path, manifest, `${out}.worker-${index}.json`, String(seconds), String(lanes), String(index), String(workers), String(start)], { stdout: "inherit", stderr: "inherit" });
  });
  const exits = await Promise.all(children.map(child => child.exited));
  clearInterval(clock);
  assert(exits.every(code => code === 0), `worker failed: ${JSON.stringify(exits)}`);
  await sample();
  const aggregate: Metrics = {};
  const covered = new Set<string>();
  for (let i = 0; i < workers; i++) {
    const worker = JSON.parse(readFileSync(`${out}.worker-${i}.json`, "utf8")) as { metrics: Metrics; covered: string[] };
    merge(aggregate, worker.metrics);
    for (const id of worker.covered) covered.add(id);
  }
  const series = Object.fromEntries(Object.entries(aggregate).map(([label, m]) => [label, {
    attempts: m.count, errors: m.errors, status: m.statuses, latencyMs: percentiles(m.histogram), firstByteMs: percentiles(m.ttfb),
    bytes: m.bytes, firstErrors: m.firstErrors,
  }]));
  const errors = Object.values(series).reduce((sum, r) => sum + r.errors, 0);
  writeFileSync(out + ".summary.json", JSON.stringify({
    startedAt: new Date(start).toISOString(), finishedAt: new Date().toISOString(), seconds, concurrency, workers, covered: covered.size,
    dataset: estate.apis.length, policies: estate.policyCoverage, errors, series,
  }, null, 2));
  console.log(`[soak] finished ${seconds}s, ${covered.size}/${estate.apis.length} routes, ${errors} unexpected outcomes`);
  process.exitCode = errors || covered.size < estate.apis.length ? 1 : 0;
}

if (import.meta.main) await main();
