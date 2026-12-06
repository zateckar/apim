import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Estate } from "./estate.ts";
import { percentiles } from "./estate-soak.ts";

const [state, reports, prefix = "apim-estate-hour", label = "gateway-estate", manifest] = process.argv.slice(2);
assert(state && reports, "usage: estate-evidence.ts STATE-DIR REPORT-DIR [PREFIX] [LABEL] [MANIFEST]");
const source = join(state, prefix);
const target = join(reports, label);
const { apis, policyCoverage } = JSON.parse(readFileSync(manifest ?? source + "-manifest.json", "utf8")) as Estate;
const jsonLines = <T>(text: string): T[] => text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as T);
const byContract = Object.fromEntries(["rest", "soap"].map(kind => {
  const contracts = apis.filter(api => api.kind === kind);
  const sizes: Record<number, number> = {};
  for (const { operations } of contracts) sizes[operations] = (sizes[operations] ?? 0) + 1;
  return [kind, { contracts: contracts.length, operations: contracts.reduce((sum, api) => sum + api.operations, 0),
    apiCountByOperationCount: sizes, maxDefinitionBytes: Math.max(...contracts.map(api => api.definitionBytes)) }];
}));

type Health = {
  name: string; ok: boolean; routes: number; configDigest: string; lastError: string | null; stale: boolean;
  process: { rssBytes: number; cpuUserMs: number; cpuSystemMs: number };
  concurrency: { inFlight: number; shedRoute: number; shedInstance: number };
  validation: { queueDepth: number; blockingBytesInUse: number; sampleDropped: number; poolDropped: number; budgetShed: number; unavailable: number };
  telemetry: { droppedSeries: number; droppedWindows: number; series: number };
};
const samples = jsonLines<{ time: string; data: Health[] | { error: string } }>(readFileSync(source + ".health.ndjson", "utf8"));
const peers = ["gateway-a", "gateway-b"].map(name => {
  const values = samples.flatMap(sample => Array.isArray(sample.data) ? sample.data.filter(state => state.name === name).map(state => ({ at: sample.time, state })) : []);
  const states = values.map(value => value.state);
  const maximum = (metric: (state: Health) => number) => states.length ? Math.max(...states.map(metric)) : null;
  const last = values.at(-1);
  const first = values[0];
  return {
    name, count: states.length, routeCounts: [...new Set(states.map(state => state.routes))],
    unhealthy: values.filter(value => !value.state.ok || value.state.stale || value.state.lastError).map(({ at, state }) => ({ at, lastError: state.lastError, stale: state.stale, ok: state.ok })),
    digests: [...new Set(states.map(state => state.configDigest))],
    peakRssBytes: maximum(state => state.process.rssBytes), maxSamplesQueued: maximum(state => state.validation.queueDepth),
    peakBlockingBytes: maximum(state => state.validation.blockingBytesInUse), peakInFlightInSample: maximum(state => state.concurrency.inFlight),
    averageCpuMsPerSec: first && last && first !== last ? +(((last.state.process.cpuUserMs + last.state.process.cpuSystemMs) -
      (first.state.process.cpuUserMs + first.state.process.cpuSystemMs)) / ((Date.parse(last.at) - Date.parse(first.at)) / 1000)).toFixed(1) : null,
    final: last ? { concurrency: last.state.concurrency, validation: last.state.validation, telemetry: last.state.telemetry } : null,
  };
});

type Progress = { at: string; attempts: number; errors: number; apis: number; rssBytes: number };
const summary = JSON.parse(readFileSync(source + ".summary.json", "utf8")) as { workers: number; startedAt: string; seconds: number };
const startedAt = Date.parse(summary.startedAt);
const progress = Array.from({ length: summary.workers }, (_, index) => jsonLines<Progress>(readFileSync(source + `.worker-${index}.json.progress`, "utf8")));
type Metrics = { count: number; errors: number; histogram: Record<string, number>; ttfb: Record<string, number>; statuses: Record<string, number> };
const workers = Array.from({ length: summary.workers }, (_, index) => {
  return (JSON.parse(readFileSync(source + `.worker-${index}.json`, "utf8")) as { metrics: Record<string, Metrics> }).metrics;
});
const rollup = (include: (label: string) => boolean) => {
  const histogram: Record<string, number> = {};
  const ttfb: Record<string, number> = {};
  const statuses: Record<string, number> = {};
  const add = (target: Record<string, number>, values: Record<string, number>) => {
    for (const [key, count] of Object.entries(values)) target[key] = (target[key] ?? 0) + count;
  };
  let count = 0;
  let errors = 0;
  for (const worker of workers) for (const [label, metrics] of Object.entries(worker)) {
    if (!include(label)) continue;
    count += metrics.count;
    errors += metrics.errors;
    add(histogram, metrics.histogram);
    add(ttfb, metrics.ttfb);
    add(statuses, metrics.statuses);
  }
  return { count, errors, statuses, latencyMs: percentiles(histogram), firstByteMs: percentiles(ttfb) };
};
const attemptsPerMinute = [];
for (let offset = 60; offset <= summary.seconds && progress.every(lines => lines.length >= offset / 15); offset += 60) {
  const index = offset / 15 - 1;
  const attempts = progress.reduce((sum, lines) => sum + lines[index]!.attempts - (lines[index - 4]?.attempts ?? 0), 0);
  const at = progress.map(lines => Date.parse(lines[index]!.at) - startedAt);
  attemptsPerMinute.push({ nominalSeconds: offset, elapsedMsRange: [Math.min(...at), Math.max(...at)], attempts, offeredPerSecond: +(attempts / 60).toFixed(1) });
}
mkdirSync(reports, { recursive: true });
writeFileSync(target + "-dataset.json", JSON.stringify({ byContract, policyCoverage, apis }, null, 2));
writeFileSync(target + "-observations.json", JSON.stringify({
  healthChecks: samples.length, healthQueryFailures: samples.filter(sample => !Array.isArray(sample.data)),
  peers, attemptsPerMinute, progressFinal: progress.map(lines => lines.at(-1)),
  aggregate: { total: rollup(() => true), http: rollup(label => label !== "sse" && label !== "websocket"),
    fastRest: rollup(label => label === "rest:plain"), validation: rollup(label => label.split(":").length === 4) },
}, null, 2));
copyFileSync(source + ".summary.json", target + "-soak.json");
