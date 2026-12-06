import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { soapAction, type SoapFixture } from "./estate-soap-fixtures.ts";
import { connectH2, h2Digest, h2WebResponse } from "./estate-http2.ts";

type Transport = "tls" | "mtls";
type Path = { path: string; transport: Transport };
type Family = "json" | SoapFixture | "upload" | "download" | "sse";
type Slot = { at: number; family: Family; route: Path; index: number };
type Completed = { total: number; service: number; inWindow: boolean; timing: number[] };
type Result = { offered: number; dispatched: number; dispatchedAfterWindow: number; verified: number; inWindow: number; skewMiss: number;
  capMiss: number; dispatchDelay: number[]; durations: number[]; service: number[]; timing: number[][]; errors: Record<string, number>;
  firstFailures: { id: string; reason: string }[] };

const [manifest, directory, auditPath, cohort, duration, output, mode = "mixed", worker, start] = process.argv.slice(2);
assert(manifest && directory && auditPath && cohort && duration && output);
const auditCohort = cohort;
const ingress = process.env.APIM_FIXED_INGRESS ?? "http://127.0.0.1:19084";
const h2Ca = process.env.APIM_INGRESS_HTTP2_CA;
const h2 = worker !== undefined && h2Ca ? await connectH2(ingress, await readFile(h2Ca, "utf8")) : undefined;
const peers = (process.env.APIM_FIXED_PEER_PORTS ?? "19181,19182,19184,19185,19186,19187,19188,19189")
  .split(",").map(Number);
const seconds = Number(duration);
assert(Number.isInteger(seconds) && seconds > 0);
const { json, soap, oversized, streams } = JSON.parse(await readFile(manifest, "utf8")) as
  { json: Path[]; soap: Path[]; oversized: Path[]; streams: Path[] };
const mixedRates: [Family, number, Path[]][] = [
  ["json", 650, json], ["soap-500k", 200, soap], ["soap-upload-40", 2, oversized],
  ["soap-gzip-20", 4, oversized], ["upload", 8, streams], ["download", 8, streams], ["sse", 4, streams],
];
const target = Number(process.env.APIM_ESTATE_MIXED_RPS ?? 876);
assert(Number.isInteger(target) && target >= 1);
const jsonOnly = process.env.APIM_ESTATE_MIXED_JSON_ONLY === "1";
const standardSoap = process.env.APIM_ESTATE_MIXED_STANDARD_SOAP === "1";
const workloads = mixedRates.map(([family, rate, routes], index) => {
  const prior = mixedRates.slice(0, index).reduce((sum, entry) => sum + entry[1], 0);
  return [family, Math.round((prior + rate) * target / 876) - Math.round(prior * target / 876), routes] as const;
});
const rates: [Family, number, Path[]][] = mode === "mixed" || mode === "steady"
  ? mode === "steady" ? mixedRates.map(([family, rate, routes]) => [family, rate / 2, routes])
    : jsonOnly ? [["json", target, json]]
      : workloads.filter(([, rate]) => rate > 0).map(([family, rate, routes]) => [family, rate, routes])
  : [["json", mode === "smoke" ? 10 : 500, mode === "smoke" ? json : json.slice(0, 1)],
     ...(mode === "smoke" ? [["soap-500k", 4, soap], ["soap-upload-40", 2, oversized],
       ["soap-gzip-20", 2, oversized], ["upload", 2, streams], ["download", 2, streams], ["sse", 2, streams]] as [Family, number, Path[]][] : [])];
const index = JSON.parse(await readFile(`${directory}/index.json`, "utf8"));
const efficientDriver = process.env.APIM_ESTATE_MIXED_EFFICIENT_DRIVER === "1";
const nativeResponse = process.env.APIM_ESTATE_MIXED_NATIVE_RESPONSE === "1";
const smallJson = process.env.APIM_ESTATE_MIXED_SMALL_JSON === "1";
// Slow backends: every `slowEvery`-th JSON or SOAP slot asks the origin to wait `slowMs` before
// reading the request, holding the gateway's buffers for that long.
const slowShare = Number(process.env.APIM_ESTATE_MIXED_SLOW_SHARE ?? 0);
const slowMs = Number(process.env.APIM_ESTATE_MIXED_SLOW_MS ?? 0);
assert(slowShare >= 0 && slowShare <= 1 && Number.isInteger(slowMs) && slowMs >= 0 && slowMs <= 30_000);
const slowEvery = slowShare > 0 ? Math.round(1 / slowShare) : 0;
const jsonRows = smallJson ? 4 : 2048;
const payload = JSON.stringify({ id: 1, title: "issue", rows: Array.from({ length: jsonRows }, (_, id) => ({ id, message: "x".repeat(224) })) });
const jsonBody = efficientDriver ? new TextEncoder().encode(payload) : payload;
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const jsonHash = sha(payload);
const part = new Uint8Array(32 * 1024).fill(73);
const sseBody = "data: first\n\ndata: last\n\n";
const workers = Number(process.env.APIM_ESTATE_MIXED_WORKERS ?? 8);
assert(Number.isInteger(workers) && workers > 0);
const cap = 256;
const soapBodies = new Map<string, Uint8Array<ArrayBuffer>>();
if (worker !== undefined) {
  for (const [family] of rates) if (family.startsWith("soap-")) {
    soapBodies.set(family, new Uint8Array(await readFile(`${directory}/${family}.request.xml`)));
  }
}

function trickle() {
  let chunks = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (chunks === 8) return controller.close();
      if (chunks > 0) await sleep(100);
      controller.enqueue(part);
      chunks++;
    },
  });
}

function checkReceipt(headers: Headers, id: string, transport: Transport) {
  assert.equal(headers.get("x-request-id"), id, "response ID mismatch");
  assert.equal(headers.get("x-lab-backend-transport"), transport, "origin transport mismatch");
  assert.equal(headers.get("x-lab-origin"), "estate", "origin marker missing");
}

async function exchange(slot: Slot, id: string, signal: AbortSignal) {
  const { family, route } = slot;
  const fixture = mode === "mixed" && standardSoap && (family === "soap-upload-40" || family === "soap-gzip-20")
    ? "soap-500k" : family;
  const headers: Record<string, string> = { "x-lab-audit": auditCohort, "x-request-id": id };
  let path = route.path;
  let body: BodyInit | undefined;
  let method = "POST";
  const slow = slowMs > 0 && slowEvery > 0 && slot.index % slowEvery === 0 ? `&lab-delay-ms=${slowMs}` : "";
  if (family === "json") {
    path += (smallJson ? "/write?result=small-proof" : "/write?result=bulk") + slow;
    headers["content-type"] = "application/json";
    if (mode === "failover") headers["idempotency-key"] = id;
    body = jsonBody;
  } else if (family.startsWith("soap-")) {
    path += `?result=${fixture}${slow}`;
    Object.assign(headers, { "content-type": "text/xml", soapaction: soapAction, "accept-encoding": "gzip" });
    body = soapBodies.get(fixture);
  } else if (family === "upload") {
    path += "/write?lab-trickle=1";
    headers["content-type"] = "application/octet-stream";
    body = trickle();
  } else {
    method = "GET";
    path += family === "sse" ? "/events" : "/read?lab-trickle=1";
  }
  const sent = performance.now();
  const url = ingress + path;
  const init = { method, headers, body, signal };
  const schemaBody = family === "json" || family.startsWith("soap-");
  const reference = family === "json" ? { requestSha256: jsonHash, responseSha256: jsonHash, responseBytes: payload.length } : index[fixture];
  const raw = h2 && nativeResponse && schemaBody ? await h2.requestRaw(url, init) : undefined;
  if (raw?.body && raw.status >= 200 && raw.status < 300) {
    const { bytes, sha256 } = await h2Digest(raw.body, signal);
    checkReceipt(raw.headers, id, route.transport);
    assert(reference);
    assert.equal(raw.headers.get("x-lab-request-sha256"), reference.requestSha256, "origin request digest mismatch");
    assert.equal(bytes, reference.responseBytes, "response length mismatch");
    assert.equal(sha256, reference.responseSha256, "response digest mismatch");
    return [];
  }
  const response = raw ? h2WebResponse(raw) : await (h2?.request ?? fetch)(url, init);
  if (!response.ok) {
    const reason = response.headers.get("x-request-id") === id ? "gateway" : "ingress";
    let message: string | undefined;
    if (response.status === 503 && reason === "gateway") {
      if (response.headers.get("content-type")?.includes("json")) {
        const problem = await response.json().catch(() => undefined);
        message = problem?.detail ?? problem?.title;
      } else {
        const body = await response.text().catch(() => "");
        message = /<(?:faultstring|s:Text(?: [^>]*)?)>([^<]*)/.exec(body)?.[1];
      }
    } else await response.body?.cancel();
    throw new Error(`HTTP ${response.status} (${reason})${typeof message === "string" ? `: ${message}` : ""}`);
  }
  checkReceipt(response.headers, id, route.transport);
  if (family === "upload") {
    const receipt = await response.json() as { bytes: number; arrivalSpanMs: number };
    assert.equal(receipt.bytes, 8 * part.byteLength, "upload bytes mismatch");
    assert(receipt.arrivalSpanMs >= 300, "upload was buffered before reaching origin");
    return [receipt.arrivalSpanMs];
  }
  if (family === "download" || family === "sse") {
    assert(response.body);
    let first = -1;
    let last = 0;
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) {
      last = performance.now() - sent;
      if (first < 0) first = last;
      bytes += chunk.byteLength;
      if (family === "download") assert(chunk.every(byte => byte === 73), "download bytes mismatch");
      else chunks.push(chunk);
    }
    if (family === "download") {
      assert.equal(bytes, 8 * part.byteLength, "download length mismatch");
      assert(last - first >= 400, "download was buffered or truncated");
    } else {
      assert.equal(Buffer.concat(chunks).toString(), sseBody, "missing or repeated SSE event");
      assert(last - first >= 40, "SSE was buffered");
    }
    return [first, last - first];
  }
  assert(reference && response.body);
  assert.equal(response.headers.get("x-lab-request-sha256"), reference.requestSha256, "origin request digest mismatch");
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of response.body) { hash.update(chunk); bytes += chunk.byteLength; }
  assert.equal(bytes, reference.responseBytes, "response length mismatch");
  assert.equal(hash.digest("hex"), reference.responseSha256, "response digest mismatch");
  return [];
}

function blank(): Result {
  return { offered: 0, dispatched: 0, dispatchedAfterWindow: 0, verified: 0, inWindow: 0, skewMiss: 0, capMiss: 0,
    dispatchDelay: [], durations: [], service: [], timing: [], errors: {}, firstFailures: [] };
}
const bucket = (slot: Slot) => `${slot.family}/${slot.route.transport}`;
function record(result: Result, complete: Completed) {
  result.verified++;
  if (complete.inWindow) result.inWindow++;
  result.durations.push(complete.total);
  result.service.push(complete.service);
  if (complete.timing.length) result.timing.push(complete.timing);
}
const idFor = (index: number) => index.toString(16).padStart(32, "0");

function* scheduledSlots(begin: number, workerIndex: number): Generator<Slot> {
  let base = 0;
  const families = rates.map(([family, rate, routes]) => {
    const state = { family, rate, routes, base, slot: workerIndex, end: rate * seconds };
    base += state.end;
    return state;
  });
  for (;;) {
    let earliest: typeof families[number] | undefined;
    let due = Infinity;
    for (const entry of families) {
      if (entry.slot >= entry.end) continue;
      const at = begin + entry.slot * 1000 / entry.rate;
      if (at < due) { earliest = entry; due = at; }
    }
    if (!earliest) return;
    const { slot, family, routes, base: first } = earliest;
    yield { at: due, family, route: routes[slot % routes.length]!, index: first + slot };
    earliest.slot += workers;
  }
}

function assignedSlots(begin: number, workerIndex: number): Iterable<Slot> {
  if (efficientDriver) return scheduledSlots(begin, workerIndex);
  // Keep the original eager schedule in the comparison control.
  const assigned: Slot[] = [];
  let base = 0;
  for (const [family, rate, routes] of rates) {
    for (let slot = workerIndex; slot < rate * seconds; slot += workers) {
      assigned.push({ at: begin + slot * 1000 / rate, family, route: routes[slot % routes.length]!, index: base + slot });
    }
    base += rate * seconds;
  }
  return assigned.sort((left, right) => left.at - right.at);
}

if (worker !== undefined) {
  const cpuStart = process.cpuUsage();
  let peakPending = 0;
  const begin = performance.now() + Number(start) - Date.now();
  const end = begin + seconds * 1000;
  const results: Record<string, Result> = {};
  const undispatched: string[] = [];
  const failures: string[] = [];
  const pending = new Set<Promise<void>>();
  for (const slot of assignedSlots(begin, Number(worker))) {
    const result = results[bucket(slot)] ??= blank();
    result.offered++;
    let wait = slot.at - performance.now();
    while (wait > 0) { await sleep(Math.ceil(wait)); wait = slot.at - performance.now(); }
    const id = idFor(slot.index);
    const sent = performance.now();
    result.dispatchDelay.push(sent - slot.at);
    if (sent - slot.at > 250 || pending.size >= cap) {
      if (pending.size >= cap) result.capMiss++;
      else result.skewMiss++;
      undispatched.push(id);
      continue;
    }
    result.dispatched++;
    // Measure the scheduled slot through drain without crediting a late completion to the window.
    if (sent >= end) result.dispatchedAfterWindow++;
    const deadline = AbortSignal.timeout(30_000);
    let expired: () => void;
    const timedOut = new Promise<never>((_, reject) => {
      expired = () => reject(new Error("Exchange deadline expired"));
      deadline.addEventListener("abort", expired, { once: true });
    });
    const task = Promise.race([exchange(slot, id, deadline), timedOut]).then(timing => {
      const finished = performance.now();
      record(result, { timing, total: finished - slot.at, service: finished - sent, inWindow: finished <= end });
    }).catch((error: unknown) => {
      failures.push(id);
      const reason = String(error).split("\n")[0]!.slice(0, 180);
      result.errors[reason] = (result.errors[reason] ?? 0) + 1;
      if (result.firstFailures.length < 8) result.firstFailures.push({ id, reason });
    }).finally(() => deadline.removeEventListener("abort", expired));
    pending.add(task);
    peakPending = Math.max(peakPending, pending.size);
    void task.then(() => pending.delete(task));
  }
  await Promise.all(pending);
  h2?.close();
  await writeFile(output, JSON.stringify({ results, undispatched, failures, cpu: process.cpuUsage(cpuStart), peakPending }));
} else {
  const { Database } = await import("bun:sqlite");
  const workerRuntime = h2Ca ? process.env.APIM_INGRESS_HTTP2_NODE ?? process.execPath : process.execPath;
  const windowsWorkers = process.env.APIM_ESTATE_WINDOWS_WORKERS === "1";
  const workerPath = (path: string) => {
    if (!windowsWorkers) return path;
    const result = Bun.spawnSync(["wslpath", "-w", path]);
    assert.equal(result.exitCode, 0, "could not translate a WSL path for Windows Node");
    return result.stdout.toString().trim();
  };
  assert(!windowsWorkers || h2Ca, "Windows workers require the HTTP/2 fixture");
  const workerPaths = [import.meta.path, manifest, directory].map(workerPath);
  const workerEnv = windowsWorkers ? {
    ...process.env,
    APIM_INGRESS_HTTP2_CA: workerPath(h2Ca!),
    WSLENV: [process.env.WSLENV, "APIM_INGRESS_HTTP2_CA/w", "APIM_FIXED_INGRESS/w",
      "APIM_ESTATE_MIXED_RPS/w", "APIM_ESTATE_MIXED_WORKERS/w", "APIM_ESTATE_MIXED_JSON_ONLY/w",
      "APIM_ESTATE_MIXED_STANDARD_SOAP/w", "APIM_ESTATE_MIXED_SMALL_JSON/w", "APIM_ESTATE_MIXED_EFFICIENT_DRIVER/w",
      "APIM_ESTATE_MIXED_NATIVE_RESPONSE/w", "APIM_ESTATE_MIXED_SLOW_SHARE/w",
      "APIM_ESTATE_MIXED_SLOW_MS/w"].filter(Boolean).join(":"),
  } : undefined;
  const peerTls = process.env.APIM_FIXED_PEER_TLS === "1";
  assert(!peerTls || h2Ca, "direct TLS health requires the fixture CA");
  const tls = peerTls ? { ca: await readFile(h2Ca!, "utf8") } : undefined;
  const health = () => Promise.all(peers.map(async port => {
    const result = await (await fetch(`${peerTls ? "https" : "http"}://127.0.0.1:${port}/healthz`,
      { tls, signal: AbortSignal.timeout(3000) })).json();
    assert(result.ok && result.routes === 1000 && result.configDigest);
    return { port, ...result };
  }));
  const before = await health();
  assert.equal(new Set(before.map(peer => peer.configDigest)).size, 1, "fleet snapshots differ");
  const startedAt = Date.now() + (windowsWorkers ? 8000 : 4000);
  await Bun.write(`${output}.start`, String(startedAt));
  const workerFiles = Array.from({ length: workers }, (_, i) => `${output}.worker-${i}`);
  const exits = await Promise.all(workerFiles.map((file, i) => Bun.spawn(
    [workerRuntime, ...workerPaths, auditPath, cohort, duration, workerPath(file), mode, String(i), String(startedAt)],
    { stdout: "inherit", stderr: "inherit", env: workerEnv },
  ).exited));
  assert(exits.every(code => code === 0), String(exits));
  const merged: Record<string, Result> = {};
  const undispatched = new Set<string>();
  const failures = new Set<string>();
  const workerMetrics = [];
  for (const path of workerFiles) {
    const piece = await Bun.file(path).json() as { results: Record<string, Result>; undispatched: string[]; failures: string[];
      cpu: NodeJS.CpuUsage; peakPending: number };
    workerMetrics.push({ cpu: piece.cpu, peakPending: piece.peakPending });
    for (const id of piece.undispatched) undispatched.add(id);
    for (const id of piece.failures) failures.add(id);
    for (const [group, sample] of Object.entries(piece.results)) {
      const total = merged[group] ??= blank();
      for (const key of ["offered", "dispatched", "dispatchedAfterWindow", "verified", "inWindow", "skewMiss", "capMiss"] as const) {
        total[key] += sample[key];
      }
      total.durations = total.durations.concat(sample.durations);
      total.service = total.service.concat(sample.service);
      total.dispatchDelay = total.dispatchDelay.concat(sample.dispatchDelay);
      total.timing = total.timing.concat(sample.timing);
      for (const [reason, count] of Object.entries(sample.errors)) total.errors[reason] = (total.errors[reason] ?? 0) + count;
      total.firstFailures.push(...sample.firstFailures);
    }
  }
  const db = new Database(auditPath, { readonly: true });
  const rows = db.query<{ id: string; attempts: number; transport: Transport }, [string]>(
    "SELECT id, attempts, transport FROM exchanges WHERE cohort=?",
  ).all(cohort);
  const originIds = new Set(rows.map(({ id }) => id));
  const numbers = (key: "offered" | "dispatched" | "dispatchedAfterWindow" | "verified" | "inWindow") =>
    Object.values(merged).reduce((sum, group) => sum + group[key], 0);
  const percentile = (samples: number[], p: number) => {
    if (samples.length === 0) return null;
    samples.sort((left, right) => left - right);
    return Number(samples[Math.ceil(samples.length * p) - 1]!.toFixed(2));
  };
  let missingDispatched = 0;
  let missingVerified = 0;
  for (let index = 0; index < numbers("offered"); index++) {
    const id = idFor(index);
    if (undispatched.has(id) || originIds.has(id)) continue;
    missingDispatched++;
    if (!failures.has(id)) missingVerified++;
  }
  const attempts = rows.reduce((sum, { attempts }) => sum + attempts, 0);
  const tally = (key: "durations" | "service" | "dispatchDelay") => Object.values(merged).flatMap(group => group[key]);
  const validated = Object.entries(merged).filter(([group]) => /^(json|soap-)/.test(group)).flatMap(([, result]) => result.durations);
  const after = await health().catch(() => undefined);
  const report = { cohort, mode, startedAt, seconds, offered: numbers("offered"), dispatched: numbers("dispatched"),
    verified: numbers("verified"), inWindow: numbers("inWindow"), offeredRps: numbers("offered") / seconds,
    verifiedRps: numbers("verified") / seconds, inWindowRps: numbers("inWindow") / seconds,
    p99Ms: percentile(tally("durations"), .99), validatedP99Ms: percentile(validated, .99),
    serviceP99Ms: percentile(tally("service"), .99),
    profile: { jsonOnly, standardSoap, jsonBytes: Buffer.byteLength(payload), slowShare, slowMs },
    driver: { windowsWorkers, efficient: efficientDriver, nativeResponse, workers: workerMetrics, pendingCapPerWorker: cap,
      dispatchDelayP99Ms: percentile(tally("dispatchDelay"), .99), dispatchedAfterWindow: numbers("dispatchedAfterWindow") },
    clientFailures: failures.size, undispatched: undispatched.size,
    origin: { commits: rows.length, attempts, duplicateAttempts: attempts - rows.length,
      duplicateCommits: rows.length - originIds.size, missingDispatched, missingVerified,
      unexpected: rows.filter(({ id }) => undispatched.has(id) || !/^[0-9a-f]{32}$/.test(id) || Number.parseInt(id, 16) >= numbers("offered")).length,
      tls: rows.filter(row => row.transport === "tls").length, mtls: rows.filter(row => row.transport === "mtls").length },
    groups: Object.fromEntries(Object.entries(merged).map(([group, result]) => {
      const { durations, service, timing, dispatchDelay, ...counts } = result;
      return [group, { ...counts, p99Ms: percentile(durations, .99), serviceP99Ms: percentile(service, .99),
        dispatchDelayP99Ms: percentile(dispatchDelay, .99),
        timingP50Ms: timing[0]?.map((_, i) => percentile(timing.map(row => row[i]!), .5)) }];
    })), before, after };
  await writeFile(output, JSON.stringify(report, null, 2));
  if (process.env.APIM_ESTATE_REQUIRE_STABLE_SNAPSHOT === "1") {
    assert(after && before.every((peer, i) => after[i]?.configDigest === peer.configDigest && after[i].runId === peer.runId),
      "gateway configuration or process changed during the fixed-snapshot window");
  }
  const { before: _, after: __, groups: ___, driver: ____, ...summary } = report;
  console.log(JSON.stringify(summary));
}
