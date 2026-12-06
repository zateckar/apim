import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { soapAction, type SoapFixture } from "./estate-soap-fixtures.ts";
import { add, histogramBucket, percentiles } from "./estate-soak.ts";
import type { EstateApi } from "./estate.ts";

const [manifest, directory, fixtureName, rateList, duration, output, worker, start] = process.argv.slice(2);
assert(manifest && directory && fixtureName && rateList && duration && output,
  "usage: estate-soap-bench.ts MANIFEST FIXTURES FIXTURE RATES SECONDS OUTPUT");
const ingress = process.env.APIM_FIXED_INGRESS ?? "http://127.0.0.1:19084";
const peers = [19181, 19182, 19184, 19185, 19186, 19187, 19188, 19189];
const fixture = fixtureName as SoapFixture;
const { apis, oversizedPaths }: { apis: EstateApi[]; oversizedPaths: string[] } = await Bun.file(manifest).json();
const reference = (await Bun.file(`${directory}/index.json`).json())[fixture];
assert(reference);
const routes = fixture === "soap-500k" ? apis.map(api => api.path) : oversizedPaths;
const body = new Uint8Array(await Bun.file(`${directory}/${fixture}.request.xml`).arrayBuffer());
const workerCount = 8;
const inFlightCap = fixture.endsWith("-500k") ? 64 : 2;
const warmupMs = 3000;
const seconds = Number(duration);
assert(Number.isInteger(seconds) && seconds > 0);

function send(path: string, binary: Uint8Array<ArrayBuffer> | string, query = "", requestId?: string) {
  return fetch(`${ingress}${path}?result=${fixture}${query}`, {
    method: "POST", body: binary, signal: AbortSignal.timeout(45_000),
    headers: { "content-type": "text/xml; charset=utf-8", soapaction: soapAction, "accept-encoding": "gzip",
      ...(requestId ? { "x-request-id": requestId } : {}) },
  });
}

async function exchange(path: string) {
  const requestId = crypto.randomUUID();
  const response = await send(path, body, "", requestId);
  if (response.status !== 200) throw new Error(`${response.status} ${(await response.text()).slice(0, 250)}`);
  assert.equal(response.headers.get("x-lab-request-sha256"), reference.requestSha256);
  assert.equal(response.headers.get("x-request-id"), requestId);
  assert.equal(response.headers.get("content-encoding"), null);
  const hash = createHash("sha256");
  let bytes = 0;
  assert(response.body);
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    hash.update(chunk);
  }
  assert.equal(bytes, reference.responseBytes);
  assert.equal(hash.digest("hex"), reference.responseSha256);
}

async function probe() {
  await exchange(routes[0]!);
  const invalid = '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="urn:lab:enterprise"><s:Body><m:ReadRequest><m:wrong>ok</m:wrong></m:ReadRequest></s:Body></s:Envelope>';
  const request = await send(routes[0]!, invalid);
  const returned = await request.text();
  assert.equal(request.status, 400, returned);
  assert(returned.includes("Fault"), returned);
  const response = await send(routes[0]!, body, "&invalid-response=1");
  assert.equal(response.status, 502, await response.text());
  if (fixture === "soap-upload-40") {
    const limited = await send(apis.find(api => !oversizedPaths.includes(api.path))!.path, body);
    const rejection = await limited.text();
    assert([400, 413].includes(limited.status), `${limited.status} ${rejection.slice(0, 200)}`);
  }
}

interface Result {
  dispatched: number; misses: number; capped: number; completed: number; inWindow: number;
  histogram: Record<number, number>; errors: string[];
}
if (worker !== undefined) {
  const begin = performance.now() + Number(start) - Date.now();
  const end = begin + warmupMs + seconds * 1000;
  const rate = Number(rateList);
  const result: Result = { dispatched: 0, misses: 0, capped: 0, completed: 0, inWindow: 0, histogram: {}, errors: [] };
  const pending = new Set<Promise<void>>();
  let route = Number(worker);
  for (let slot = Number(worker); slot < rate * (seconds + warmupMs / 1000); slot += workerCount) {
    const at = begin + slot * 1000 / rate;
    let remaining = at - performance.now();
    while (remaining > 0) {
      await Bun.sleep(Math.ceil(remaining));
      remaining = at - performance.now();
    }
    const measured = slot >= rate * warmupMs / 1000;
    if (performance.now() - at > 75 || performance.now() >= end) { if (measured) result.misses++; continue; }
    if (pending.size >= inFlightCap) { if (measured) result.capped++; continue; }
    if (measured) result.dispatched++;
    const task = exchange(routes[route++ % routes.length]!).then(() => {
      if (!measured) return;
      const completedAt = performance.now();
      result.completed++;
      if (completedAt <= end) result.inWindow++;
      add(result.histogram, histogramBucket(completedAt - at));
    }, (error: unknown) => {
      if (measured && result.errors.length < 5) result.errors.push(String(error));
    });
    pending.add(task);
    void task.then(() => pending.delete(task));
  }
  await Promise.all(pending);
  await Bun.write(output, JSON.stringify(result));
} else {
  await probe();
  const health = () => Promise.all(peers.map(async port => {
    const status = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    assert(status.ok && status.routes === 1000);
    return { runId: status.runId, cpuMs: status.process.cpuUserMs + status.process.cpuSystemMs, rss: status.process.rssBytes,
      upstreamFailures: status.upstreamFailures as Record<string, number> | undefined };
  }));
  for (const rate of rateList.split(",").map(Number)) {
    assert(Number.isInteger(rate) && rate > 0);
    const before = await health();
    const sampledAt = Date.now();
    const startedAt = sampledAt + 1500;
    const files: string[] = Array.from({ length: workerCount }, (_, index): string => `${output}.${rate}.${index}.json`);
    const statuses: number[] = await Promise.all(files.map((file, index) => Bun.spawn([process.execPath, import.meta.path,
      manifest, directory, fixture, String(rate), duration, file, String(index), String(startedAt)],
    { stdout: "inherit", stderr: "inherit" }).exited));
    assert(statuses.every(status => status === 0));
    const after = await health();
    assert(after.every((peer, index) => peer.runId === before[index]!.runId));
    const cores = after.reduce((sum, peer, index) => sum + peer.cpuMs - before[index]!.cpuMs, 0) / (Date.now() - sampledAt);
    const parts: Result[] = await Promise.all(files.map(file => Bun.file(file).json()));
    const sum = (field: "dispatched" | "misses" | "capped" | "completed" | "inWindow") => parts.reduce((total, part) => total + part[field], 0);
    const histogram: Record<number, number> = {};
    for (const part of parts) for (const [bucket, count] of Object.entries(part.histogram)) add(histogram, bucket, count);
    assert.equal(rate * seconds, sum("dispatched") + sum("misses") + sum("capped"));
    const rps = sum("inWindow") / seconds;
    const change: Record<string, number> = {};
    for (const [peerIndex, peer] of after.entries()) for (const [reason, count] of Object.entries(peer.upstreamFailures ?? {})) {
      add(change, reason, count - (before[peerIndex]!.upstreamFailures?.[reason] ?? 0));
    }
    const artifact = { fixture, rate, seconds, startAt: new Date(startedAt + warmupMs).toISOString(),
      offered: rate * seconds, dispatched: sum("dispatched"), completed: sum("completed"),
      missed: sum("misses"), capped: sum("capped"), unexpected: sum("dispatched") - sum("completed"), rps, percentilesMs: percentiles(histogram),
      gatewayBusyCores: cores, rpsPerBusyCore: rps / cores, gatewayRssBytes: after.reduce((total, peer) => total + peer.rss, 0),
      errors: parts.flatMap(part => part.errors), upstreamFailures: change, verified: reference };
    const line = JSON.stringify(artifact);
    appendFileSync(output, line + "\n");
    console.log(line);
  }
}
