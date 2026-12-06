import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { type Estate } from "../estate.ts";

type Target = { url: string; method: "GET" | "POST"; body?: string; contentType?: string; headers?: Record<string, string>; minBytes?: number };
type Job = { targets: Target[]; width: number; durationMs: number; start: number; rate?: number };
type Metric = { attempts: number; errors: number; dropped: number; bytes: number; latency: number[]; queuedLatency: number[]; dispatchLag: number[]; headers: number[]; gateway: number[]; backend: number[]; firstError?: string };
const origin = "http://127.0.0.2:19083";
const json = JSON.stringify({ id: 1, title: "issue", rows: [] });
const batch = JSON.stringify({ id: 1, title: "issue", rows: Array.from({ length: 2048 }, (_, id) => ({ id, message: "x".repeat(224) })) });
const xml = (value: string) => `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><m:ReadRequest xmlns:m="urn:lab:enterprise"><m:value>${value}</m:value></m:ReadRequest></s:Body></s:Envelope>`;

async function worker(job: Job): Promise<Metric> {
  const metric: Metric = { attempts: 0, errors: 0, dropped: 0, bytes: 0, latency: [], queuedLatency: [], dispatchLag: [], headers: [], gateway: [], backend: [] };
  let cursor = 0;
  const task = async (target: Target, measure: boolean, scheduled?: number) => {
    const time = performance.now();
    if (scheduled !== undefined) metric.dispatchLag.push(time - scheduled);
    try {
      const response = await fetch(target.url, {
        method: target.method, body: target.body,
        headers: { ...(target.body ? { "content-type": target.contentType ?? "application/json" } : {}), ...target.headers },
        signal: AbortSignal.timeout(10_000),
      });
      const ttfb = performance.now() - time;
      const timing = response.headers.get("server-timing");
      const bytes = (await response.arrayBuffer()).byteLength;
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-lab-origin"), "estate");
      assert(bytes >= (target.minBytes ?? 1));
      if (!measure) return;
      metric.bytes += bytes;
      metric.headers.push(ttfb);
      if (timing) {
        const gateway = /(?:^|, )gw;dur=([\d.]+)/.exec(timing);
        const backend = /(?:^|, )backend;dur=([\d.]+)/.exec(timing);
        if (gateway) metric.gateway.push(Number(gateway[1]));
        if (backend) metric.backend.push(Number(backend[1]));
      }
    } catch (error) {
      if (measure) {
        metric.errors++;
        metric.firstError ??= String(error);
      }
    } finally {
      if (measure) {
        metric.attempts++;
        const finished = performance.now();
        metric.latency.push(finished - time);
        if (scheduled !== undefined) metric.queuedLatency.push(finished - scheduled);
      }
    }
  };
  await Promise.all(Array.from({ length: job.width }, (_, i) => task(job.targets[i % job.targets.length]!, false)));
  await Bun.sleep(Math.max(0, job.start - Date.now()));
  const start = performance.now();
  const end = start + job.durationMs;
  if (job.rate) {
    const interval = 1000 / job.rate;
    const offered = Math.floor(job.durationMs / interval);
    const pending = new Set<Promise<void>>();
    for (let i = 0; i < offered; i++) {
      const scheduled = start + i * interval;
      if (scheduled > performance.now()) await Bun.sleep(Math.max(1, scheduled - performance.now()));
      if (pending.size >= job.width || performance.now() >= end) {
        metric.dropped++;
      } else {
        const call = task(job.targets[cursor++ % job.targets.length]!, true, scheduled);
        pending.add(call);
        void call.then(() => pending.delete(call));
      }
    }
    await Promise.all(pending);
  } else {
    await Promise.all(Array.from({ length: job.width }, async () => {
      while (performance.now() < end) await task(job.targets[cursor++ % job.targets.length]!, true);
    }));
  }
  return metric;
}

function percentiles(sample: number[]) {
  sample.sort((a, b) => a - b);
  return [.5, .95, .99].map(q => sample.length ? +sample[Math.ceil(sample.length * q) - 1]!.toFixed(3) : null);
}

async function trial(name: string, targets: Target[], width: number, out: string, durationMs: number, rate?: number) {
  const childCount = Math.min(4, width);
  const start = Date.now() + 1500;
  const metrics = await Promise.all(Array.from({ length: childCount }, async (_, index) => {
    const lanes = Math.floor(width / childCount) + (index < width % childCount ? 1 : 0);
    const run = Bun.spawn([process.execPath, import.meta.path, "worker"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    run.stdin.write(JSON.stringify({ targets, width: lanes, start, durationMs, rate: rate && rate / childCount } satisfies Job));
    run.stdin.end();
    const output = await new Response(run.stdout).json() as Metric;
    assert.equal(await run.exited, 0);
    return output;
  }));
  const attempts = metrics.reduce((sum, item) => sum + item.attempts, 0);
  const errors = metrics.reduce((sum, item) => sum + item.errors, 0);
  const dropped = metrics.reduce((sum, item) => sum + item.dropped, 0);
  const result = {
    name, width, attempts, errors, durationMs, firstError: metrics.find(m => m.firstError)?.firstError,
    rps: +((attempts - errors) / (durationMs / 1000)).toFixed(1),
    responseMiBps: +(metrics.reduce((sum, m) => sum + m.bytes, 0) / 1048576 / (durationMs / 1000)).toFixed(2),
    latencyMs: percentiles(metrics.flatMap(m => m.latency)), firstByteMs: percentiles(metrics.flatMap(m => m.headers)),
    gatewayMs: percentiles(metrics.flatMap(m => m.gateway)), backendMs: percentiles(metrics.flatMap(m => m.backend)),
    ...(rate ? { offeredRps: rate, dropped, dispatchLagMs: percentiles(metrics.flatMap(m => m.dispatchLag)),
      scheduledLatencyMs: percentiles(metrics.flatMap(m => m.queuedLatency)) } : {}),
  };
  console.log(JSON.stringify(result));
  appendFileSync(out, JSON.stringify(result) + "\n");
  assert.equal(errors, 0, `benchmark ${name} produced errors`);
}

const [mode, label, base, outfile, manifest, seconds = "5"] = process.argv.slice(2);
if (mode === "worker") {
  console.log(JSON.stringify(await worker(JSON.parse(await Bun.stdin.text()) as Job)));
} else {
  assert(mode && label && base && outfile);
  const ms = Number(seconds) * 1000;
  if (mode === "transport") {
    for (const width of [1, 16, 64]) await trial(`${label}:tiny`, [{ url: base + "/fast/read", method: "GET" }], width, outfile, ms);
    await trial(`${label}:large`, [{ url: base + "/fast/write?result=bulk", method: "POST", body: batch, minBytes: 500_000 }], 8, outfile, ms);
  } else if (mode === "gateway" || mode === "saturation" || mode === "fast") {
    assert(manifest);
    const estate = JSON.parse(readFileSync(manifest, "utf8")) as Estate;
    const routes = estate.apis.filter(api => api.kind === "rest" && api.profile === "plain");
    const fast: Target[] = base === origin ? [{ url: origin + "/fast/read", method: "GET" }]
      : routes.map(api => ({ url: base + api.path + "/read", method: "GET" }));
    if (mode === "fast") {
      await trial(`${label}:fast`, fast, 64, outfile, ms);
      process.exit(0);
    }
    if (mode === "saturation") {
      for (const rate of [1000, 2500, 5000, 7500, 10000, 15000]) {
        await trial(`${label}:offered-fast`, fast, 128, outfile, ms, rate);
      }
      process.exit(0);
    }
    for (const width of [1, 16, 64]) await trial(`${label}:fast`, fast, width, outfile, ms);
    for (const kind of ["rest", "soap"] as const) for (const mode of ["disabled", "warning", "request", "both"] as const) {
      const api = estate.apis.find(api => api.kind === kind && api.profile === mode && api.operations === 2);
      assert(api, `${kind}:${mode} route missing`);
      for (const bulk of [false, true]) {
        const target: Target = kind === "rest"
          ? { url: base + api.path + "/write" + (bulk ? "?result=bulk" : ""), method: "POST", body: bulk ? batch : json, minBytes: bulk ? 500_000 : 1 }
          : { url: base + api.path + (bulk ? "?result=bulk" : ""), method: "POST", body: xml(bulk ? "x".repeat(256 * 1024) : "item"), contentType: "text/xml", headers: { soapaction: '"urn:lab:enterprise:Read"' }, minBytes: bulk ? 250_000 : 1 };
        if (base === origin) target.url = origin + (kind === "rest" ? "/fast/write" : "/soap") + (bulk ? "?result=bulk" : "");
        if (base === origin && mode !== "disabled") continue;
        await trial(`${label}:${kind}:${mode}:${bulk ? "large" : "small"}`, [target], bulk ? 8 : 32, outfile, ms);
      }
    }
  }
}
