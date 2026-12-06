import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import type { Estate } from "./estate.ts";
import { add, baseCase, blank, exercise, histogramBucket, percentiles, stream, validationCase } from "./estate-soak.ts";
import type { Case } from "./estate-soak.ts";

const ingress = process.env.APIM_FIXED_INGRESS ?? "http://127.0.0.1:19080";
const directPeers = process.env.APIM_FIXED_DIRECT === "1"
  ? (process.env.APIM_FIXED_PEER_PORTS ?? "19181,19182").split(",").map(port => `http://127.0.0.1:${port}`)
  : [];
const origin = "http://127.0.0.2:19083";
const workerCount = 8;
const inFlightLimit = Number(process.env.APIM_FIXED_INFLIGHT ?? 64);
assert(Number.isInteger(inFlightLimit) && inFlightLimit > 0);
const lateLimitMs = 75;
const warmupMs = 4_000;
const validationModes = new Set(["disabled", "warning", "request", "both"]);
const specialModes = new Set(["denied", "bad", "unavailable", "failover", "basic", "jwt", "introspection", "mtls", "credentials", "subscriber", "kafka", "stream"]);
type Mode = "mixed" | "large-json" | "typed-rest";
type Histogram = Record<string, number>;

interface WorkerResult {
  offered: number;
  lagMisses: number;
  capped: number;
  expectedInWindow: number;
  dispatched: number;
  peakInFlight: number;
  cpuMs: number;
  lag: Histogram;
  latency: Histogram;
  success: Histogram;
  admission: Histogram;
  large: Histogram;
  fastRest: Histogram;
  wire: Histogram;
  coverage: string[];
  stats: Record<string, ReturnType<typeof blank>>;
}

function makeChoices(estate: Estate, jwt: string, mode: Mode, index: number) {
  if (mode === "typed-rest") {
    const resources = ["projects", "issues", "spaces", "pages", "attachments", "permissions", "audit"];
    const routes = estate.apis.filter(api => api.kind === "rest" && api.operations >= 30 && ["headers", "warning"].includes(api.profile));
    assert(routes.length > 0);
    let next = index * 101;
    return (): Case => {
      const current = next++;
      const api = routes[current % routes.length]!;
      const operation = api.operations - 1 - (Math.floor(current / routes.length) % (api.operations - 2));
      return { api, label: "rest:typed-operation", expected: 200, suffix: `/${resources[operation % resources.length]}/1/action-${operation}` };
    };
  }
  const normal = estate.apis.filter(api => !specialModes.has(api.profile) && api.profile !== "slow" && api.profile !== "timeout")
    .map(api => baseCase(estate, api, jwt));
  const alternate = estate.apis.filter(api => specialModes.has(api.profile)).map(api => baseCase(estate, api, jwt));
  const contracts = estate.apis.filter(api => mode === "mixed" ? validationModes.has(api.profile) : api.kind === "rest" && api.profile === "both");
  const validation = contracts.map(api => ({
    large: validationCase(api, true, "valid"), small: validationCase(api, false, "valid"),
    invalidRequest: validationCase(api, false, "invalid-request"), invalidResponse: validationCase(api, false, "invalid-response"),
  }));
  let nextNormal = index * 101;
  let nextSpecial = index;
  let nextValidation = index * 97;
  return (slot: number): Case => {
    if (mode === "large-json") return validation[nextValidation++ % validation.length]!.large;
    if ((slot + index * 13) % 128 === 0) return alternate[nextSpecial++ % alternate.length]!;
    if ((slot * 7 + index * 5) % 19 >= 3) return normal[nextNormal++ % normal.length]!;
    const n = nextValidation++;
    const probe = validation[n % validation.length]!;
    if (n % 23 === 0) return probe.invalidRequest;
    if (n % 23 === 1) return probe.invalidResponse;
    return (n + Math.floor(n / validation.length)) % 4 === 1 ? probe.large : probe.small;
  };
}

async function worker(estate: Estate, output: string, index: number, startAt: number, rate: number, seconds: number, mode: Mode) {
  const target = directPeers.length > 0 ? directPeers[index % directPeers.length]! : ingress;
  const jwt = await (await fetch(origin + "/lab-jwt")).text();
  const choose = makeChoices(estate, jwt, mode, index);
  const start = performance.now() + startAt - Date.now();
  const cpu = process.cpuUsage();
  const end = start + warmupMs + seconds * 1_000;
  const limit = rate * (seconds + warmupMs / 1_000);
  const result: WorkerResult = { offered: 0, lagMisses: 0, capped: 0, expectedInWindow: 0, dispatched: 0, peakInFlight: 0, cpuMs: 0,
    lag: {}, latency: {}, success: {}, admission: {}, large: {}, fastRest: {}, wire: {}, coverage: [], stats: {} };
  const coverage = new Set<string>();
  const pending = new Set<Promise<void>>();
  const warm = blank();
  for (let slot = index; slot < limit; slot += workerCount) {
    const scheduled = start + slot * 1_000 / rate;
    const measured = slot >= rate * warmupMs / 1_000;
    let delay = scheduled - performance.now();
    while (delay > 0) {
      await Bun.sleep(Math.ceil(delay));
      delay = scheduled - performance.now();
    }
    if (measured) result.offered++;
    const c = choose((slot - index) / workerCount);
    const at = performance.now();
    if (at >= end || at - scheduled > lateLimitMs) {
      if (measured) result.lagMisses++;
      continue;
    }
    if (pending.size >= inFlightLimit) {
      if (measured) result.capped++;
      continue;
    }
    if (measured) {
      result.dispatched++;
      result.peakInFlight = Math.max(result.peakInFlight, pending.size + 1);
      coverage.add(c.api.id);
      add(result.lag, histogramBucket(at - scheduled));
    }
    const stats = measured ? result.stats[c.label] ??= blank() : warm;
    const task = exercise(target, c, stats).then(outcome => {
      if (!measured) return;
      const completed = performance.now();
      if (outcome === true && completed <= end) result.expectedInWindow++;
      add(result.wire, histogramBucket(completed - at));
      const bucket = histogramBucket(completed - scheduled);
      add(result.latency, bucket);
      if (outcome === true) add(result.success, bucket);
      if (outcome === "limited") add(result.admission, bucket);
      if (c.label.endsWith(":large:valid")) add(result.large, bucket);
      if (c.label === "rest:plain") add(result.fastRest, bucket);
    });
    pending.add(task);
    void task.then(() => pending.delete(task));
  }
  await Promise.all(pending);
  const used = process.cpuUsage(cpu);
  result.cpuMs = (used.user + used.system) / 1000;
  result.coverage = [...coverage];
  writeFileSync(output, JSON.stringify(result));
}

function combined(parts: WorkerResult[], field: "lag" | "latency" | "success" | "admission" | "wire" | "large" | "fastRest") {
  const histogram: Histogram = {};
  for (const part of parts) for (const [bucket, count] of Object.entries(part[field])) add(histogram, bucket, count);
  return percentiles(histogram);
}

async function sweep(estate: Estate, manifest: string, output: string, seconds: number, rates: number[], mode: Mode) {
  const jwt = await (await fetch(origin + "/lab-jwt")).text();
  const streams = estate.apis.find(api => api.profile === "stream")!;
  const slowly = estate.apis.find(api => api.profile === "slow")!;
  const timeout = estate.apis.find(api => api.profile === "timeout")!;
  const auxiliary = { slow: blank(), timeout: blank(), sse: blank(), websocket: blank(),
    "soap-upload-40": blank(), "soap-gzip-20": blank() };
  let done = false;
  const repeat = async (probe: () => Promise<unknown>, pause = 2000) => {
    while (!done) {
      await probe();
      const wakeAt = performance.now() + pause;
      while (!done && performance.now() < wakeAt) await Bun.sleep(Math.min(2000, wakeAt - performance.now()));
    }
  };
  const withAuxiliary = mode === "mixed" && process.env.APIM_FIXED_AUX !== "0";
  const slowCase = baseCase(estate, slowly, jwt);
  if (seconds < 120) slowCase.suffix += "?rehearsal=1";
  const other = withAuxiliary ? [
    ...Array.from({ length: 2 }, () => repeat(() => exercise(ingress, slowCase, auxiliary.slow))),
    repeat(() => exercise(ingress, baseCase(estate, timeout, jwt), auxiliary.timeout)),
    repeat(() => stream(streams, "sse", auxiliary.sse, ingress)),
    repeat(() => stream(streams, "websocket", auxiliary.websocket, ingress)),
  ] : [];
  const soapDir = process.env.APIM_FIXED_SOAP_DIR;
  if (withAuxiliary && soapDir) {
    const route = estate.apis.find(api => api.kind === "soap" && api.profile === "both")!;
    const index = await Bun.file(`${soapDir}/index.json`).json();
    for (const fixture of ["soap-upload-40", "soap-gzip-20"] as const) {
      const expected = index[fixture];
      other.push(repeat(async () => {
        const stats = auxiliary[fixture];
        stats.count++;
        const at = performance.now();
        try {
          const r = await fetch(ingress + route.path + "?result=" + fixture, {
            method: "POST", signal: AbortSignal.timeout(30_000),
            body: Bun.file(`${soapDir}/${fixture}.request.xml`),
            headers: { "content-type": "text/xml", soapaction: '"urn:lab:enterprise:Read"' },
          });
          add(stats.statuses, r.status);
          assert.equal(r.status, 200);
          assert.equal(r.headers.get("x-lab-request-sha256"), expected.requestSha256);
          const digest = createHash("sha256");
          let bytes = 0;
          if (r.body) for await (const data of r.body) {
            bytes += data.byteLength;
            digest.update(data);
          }
          assert.equal(bytes, expected.responseBytes);
          assert.equal(digest.digest("hex"), expected.responseSha256);
          stats.bytes += bytes;
        } catch (error) {
          stats.errors++;
          if (stats.firstErrors.length < 5) stats.firstErrors.push(String(error));
        } finally {
          add(stats.histogram, histogramBucket(performance.now() - at));
        }
      }, 30_000));
    }
  }
  const peerPorts = (process.env.APIM_FIXED_PEER_PORTS ?? "19181,19182").split(",").map(Number);
  const health = () => Promise.all(peerPorts.map(async port => {
    try {
      const state = await (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })).json();
      return { port, runId: state.runId, configDigest: state.configDigest, routes: state.routes, ok: state.ok, stale: state.stale,
        cpuMs: state.process.cpuUserMs + state.process.cpuSystemMs, rssBytes: state.process.rssBytes,
        validation: state.validation };
    } catch (error) {
      return { port, error: String(error) };
    }
  }));
  try {
    for (const rate of rates) {
      const before = await health();
      const gatewayBeforeAt = Date.now();
      const startAt = Date.now() + 1500;
      const files = Array.from({ length: workerCount }, (_, index) => `${output}.${rate}.${index}.json`);
      const heartbeat = seconds >= 120 ? setInterval(() => {
        void health().then(gateways => {
          const progress = { elapsedSec: Math.round((Date.now() - startAt) / 1000), gateways,
            auxiliary: Object.fromEntries(Object.entries(auxiliary).map(([name, stats]) => [name, { count: stats.count, errors: stats.errors }])) };
          appendFileSync(`${output}.progress.ndjson`, JSON.stringify(progress) + "\n");
          console.log(JSON.stringify({ progress }));
        });
      }, 60_000) : undefined;
      const exit = await Promise.all(files.map((file, index) => Bun.spawn([
          process.execPath, import.meta.path, manifest, file, String(seconds), mode,
          String(rate), String(index), String(startAt),
        ], { stdout: "inherit", stderr: "inherit" }).exited)).finally(() => clearInterval(heartbeat));
      assert(exit.every(code => code === 0), `worker exited ${exit}`);
      const parts = files.map(file => JSON.parse(readFileSync(file, "utf8")) as WorkerResult);
      const after = await health();
      const gatewayAfterAt = Date.now();
      const sum = (field: "offered" | "lagMisses" | "capped" | "expectedInWindow" | "dispatched") => parts.reduce((total, part) => total + part[field], 0);
      const stats = parts.flatMap(part => Object.values(part.stats));
      const counts: Record<string, number> = {};
      for (const part of parts) for (const [label, value] of Object.entries(part.stats)) add(counts, label, value.count);
      const errors = stats.reduce((total, series) => total + series.errors, 0);
      const limited = stats.reduce((total, series) => total + series.limited, 0);
      const failures: Record<string, number> = {};
      const statuses: Record<string, number> = {};
      for (const series of stats) {
        for (const [kind, count] of Object.entries(series.failures)) add(failures, kind, count);
        for (const [status, count] of Object.entries(series.statuses)) add(statuses, status, count);
      }
      const routeCount = new Set(parts.flatMap(part => part.coverage)).size;
      const result = {
        mode, rate, seconds, workerCount, inFlightLimit, startAt: new Date(startAt + warmupMs).toISOString(),
        offered: sum("offered"), dispatched: sum("dispatched"), lagMisses: sum("lagMisses"), capped: sum("capped"),
        expectedInWindow: sum("expectedInWindow"), expectedAfterDrain: sum("dispatched") - errors - limited,
        expectedPerSecond: sum("expectedInWindow") / seconds, errors, limited, failures, statuses,
        examples: stats.flatMap(series => series.firstErrors).slice(0, 8),
        ordinaryRoutes: routeCount, peakInFlightPerWorker: Math.max(...parts.map(part => part.peakInFlight)),
        driverCpuMs: parts.reduce((total, part) => total + part.cpuMs, 0), gatewayBefore: before, gatewayAfter: after,
        gatewayBeforeAt, gatewayAfterAt,
        lagMs: combined(parts, "lag"), scheduledMs: combined(parts, "latency"), wireMs: combined(parts, "wire"),
        expectedScheduledMs: combined(parts, "success"), admissionScheduledMs: combined(parts, "admission"),
        largeMs: combined(parts, "large"), fastRestMs: combined(parts, "fastRest"), counts,
      };
      assert.equal(result.offered, rate * seconds);
      assert.equal(result.offered, result.dispatched + result.lagMisses + result.capped);
      appendFileSync(output, JSON.stringify(result) + "\n");
      const { counts: _counts, gatewayBefore: _before, gatewayAfter: _after, ...brief } = result;
      console.log(JSON.stringify(brief));
    }
  } finally {
    done = true;
    await Promise.all(other);
    if (withAuxiliary) writeFileSync(`${output}.aux.json`, JSON.stringify(auxiliary, null, 2));
  }
}

const [manifest, output, duration, workload, rateList, workerIndex, startAt] = process.argv.slice(2);
assert(manifest && output && duration && rateList && (workload === "mixed" || workload === "large-json" || workload === "typed-rest"),
  "usage: estate-fixed-rate.ts MANIFEST OUTPUT SECONDS mixed|large-json|typed-rest RATE_LIST");
const estate = JSON.parse(readFileSync(manifest, "utf8")) as Estate;
const seconds = Number(duration);
const rates = rateList.split(",").map(Number);
assert(Number.isInteger(seconds) && seconds > 0 && rates.every(rate => Number.isInteger(rate) && rate > 0));
if (workerIndex === undefined) await sweep(estate, manifest, output, seconds, rates, workload);
else await worker(estate, output, Number(workerIndex), Number(startAt), rates[0]!, seconds, workload);
