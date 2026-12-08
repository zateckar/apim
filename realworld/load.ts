/**
 * The verifying load driver: open-loop arrivals across the whole estate, every response checked
 * against what its profile says that request id must produce.
 *
 *   RW_GATEWAY_URL=https://localhost/dev RW_RPS=150 RW_DURATION_SEC=600 bun realworld/load.ts [--churn]
 *
 * Correctness first: a response is a pass only if its status, its evidence headers and its body are
 * the ones computed for its id. Latency is recorded for every exchange and reported per profile, but
 * a fast wrong answer is a failure and a slow right one is not.
 *
 * Open loop, because a closed loop hides exactly the failure that matters — when the gateway slows
 * down, a closed loop slows its own arrivals down with it and reports a healthy system. Arrivals are
 * scheduled at the target rate regardless of completions, with a concurrency ceiling so the driver
 * cannot exhaust its own host; requests that could not start on time are counted, not silently
 * delayed.
 *
 * `--churn` runs realworld/churn.ts beside the load: revisions, releases, promotions, policy and
 * backend changes, key rotation, deprecation and deletion, while traffic flows. An API being changed
 * is "in flux" for a bounded window; a mismatch on it inside that window is counted apart, and the
 * report says how long changes took to become the only answer.
 */
import { writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { credentials } from "./creds.ts";
import { loadState, PKI, type EstateApi, type State } from "./estate.ts";
import { percentile } from "./client.ts";
import { KEY_HEADER, PROFILES, type Call, type Credentials, type Profile } from "./profiles.ts";
import { runChurn, type Flux } from "./churn.ts";

const GATEWAY = process.env.RW_GATEWAY_URL ?? "https://localhost/dev";
const ENVIRONMENT = process.env.RW_LOAD_ENV ?? "dev";
const RPS = Number(process.env.RW_RPS ?? 100);
const DURATION = Number(process.env.RW_DURATION_SEC ?? 120);
const MAX_IN_FLIGHT = Number(process.env.RW_MAX_IN_FLIGHT ?? 600);
const ORIGIN_AUDIT = process.env.RW_ORIGIN_AUDIT_URL ?? "http://rw-origin-a:19083";
const CA = process.env.RW_CA_FILE ? readFileSync(process.env.RW_CA_FILE, "utf8") : undefined;
const RUN = process.env.RW_RUN_ID ?? `L${Date.now().toString(36)}`;
const REPORT = process.env.RW_REPORT ?? `.data/rw-load-${RUN}.json`;

interface Stat {
  count: number;
  pass: number;
  fail: number;
  flux: number;
  errors: number;
  statuses: Record<string, number>;
  latency: number[];
  ttfb: number[];
  samples: string[];
}

const stats = new Map<string, Stat>();
const statOf = (name: string) => {
  let s = stats.get(name);
  if (!s) {
    s = { count: 0, pass: 0, fail: 0, flux: 0, errors: 0, statuses: {}, latency: [], ttfb: [], samples: [] };
    stats.set(name, s);
  }
  return s;
};

const audits: Array<{ id: string; api: string }> = [];
let late = 0;
let shed = 0;

async function readStream(response: Response, mode: "ndjson" | "sse"): Promise<{ text: string; units: number; ttfb: number }> {
  const started = performance.now();
  let ttfb = 0;
  let text = "";
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!ttfb) ttfb = performance.now() - started;
    text += decoder.decode(value, { stream: true });
  }
  const units = mode === "ndjson" ? text.split("\n").filter((l) => l.trim()).length : text.split(/\n\n/).filter((b) => /^(data|event):/m.test(b)).length;
  return { text, units, ttfb };
}

function check(call: Call, response: Response, text: string, units: number): string | null {
  const e = call.expect;
  if (!e.status.includes(response.status)) return `status ${response.status}, expected ${e.status.join("|")} (${e.why ?? ""}) body=${text.slice(0, 160).replace(/\s+/g, " ")}`;
  // Evidence is only asked of the answers that reached the origin.
  if (response.status < 300 || e.status.length === 1) {
    for (const [name, want] of Object.entries(e.headers ?? {})) {
      const got = response.headers.get(name);
      const okHeader = typeof want === "string" ? got === want : got !== null && want.test(got);
      if (!okHeader) return `header ${name}=${got ?? "(absent)"}, expected ${want}`;
    }
    if (e.contains && !text.includes(e.contains)) return `body lacks ${JSON.stringify(e.contains)}: ${text.slice(0, 160).replace(/\s+/g, " ")}`;
    if (e.units !== undefined && response.status === 200 && units !== e.units) return `stream delivered ${units} units, expected ${e.units}`;
  }
  return null;
}

async function exchange(api: EstateApi, profile: Profile, key: string, id: string, creds: Credentials, flux: Flux) {
  const call = profile.call(id, creds);
  const stat = statOf(profile.name);
  stat.count++;
  const started = performance.now();
  try {
    const response = await fetch(`${GATEWAY}${api.basePath}${call.path}`, {
      method: call.method,
      headers: { "x-rw-id": id, [KEY_HEADER]: key, ...call.headers },
      body: call.body,
      signal: AbortSignal.timeout(call.read && call.read !== "text" ? 90_000 : 30_000),
      // @ts-ignore Bun's fetch extension
      tls: CA ? { ca: CA } : undefined,
    });
    let text = "";
    let units = 0;
    if (call.read === "ndjson" || call.read === "sse") {
      const streamed = await readStream(response, call.read);
      text = streamed.text;
      units = streamed.units;
      stat.ttfb.push(streamed.ttfb);
    } else {
      text = await response.text();
    }
    const ms = performance.now() - started;
    stat.latency.push(ms);
    stat.statuses[response.status] = (stat.statuses[response.status] ?? 0) + 1;
    const problem = check(call, response, text, units);
    if (!problem) {
      stat.pass++;
      if (call.auditOnce && audits.length < 2000) audits.push({ id, api: api.name });
    } else if (flux.inFlux(api.id)) {
      stat.flux++;
    } else {
      stat.fail++;
      if (stat.samples.length < 8) stat.samples.push(`${api.name} id=${id}: ${problem}`);
    }
  } catch (err) {
    stat.latency.push(performance.now() - started);
    if (flux.inFlux(api.id)) stat.flux++;
    else {
      stat.errors++;
      if (stat.samples.length < 8) stat.samples.push(`${api.name} id=${id}: ${(err as Error).name}: ${(err as Error).message}`);
    }
  }
}

/** Ids that must have reached the origin exactly once: a validated write is never retried. */
async function auditWrites() {
  // RW_ORIGIN_AUDIT_URL=off: a driver across the internet cannot reach the origin's loopback
  // listener; the run on the VM is the one that audits.
  if (ORIGIN_AUDIT === "off") return { checked: 0, wrong: [] as string[] };
  const sample = audits.slice(0, 400);
  const wrong: string[] = [];
  for (const { id, api } of sample) {
    const response = await fetch(`${ORIGIN_AUDIT}/__audit?id=${encodeURIComponent(id)}`);
    const entry = (await response.json()) as { count: number };
    if (entry.count !== 1) wrong.push(`${api} id=${id}: delivered ${entry.count} times`);
  }
  return { checked: sample.length, wrong };
}

function targets(state: State) {
  const byName = new Map(PROFILES.map((p) => [p.name, p]));
  return state.apis
    .filter((a) => !a.gone && a.released[ENVIRONMENT] && a.productId && state.keys[a.productId]?.[ENVIRONMENT])
    .map((api) => ({ api, profile: byName.get(api.profile)!, key: () => state.keys[api.productId!]![ENVIRONMENT]!.primaryKey }));
}

async function main() {
  const state = loadState();
  // The gateway's clock, from its Date header: second resolution, which is all a token's iat needs.
  const probe = await fetch(`${GATEWAY}/`, { // @ts-ignore Bun's fetch extension
    tls: CA ? { ca: CA } : undefined });
  const skewMs = Date.parse(probe.headers.get("date") ?? "") - Date.now() || 0;
  await probe.arrayBuffer();
  if (Math.abs(skewMs) > 5_000) console.log(`[load] this clock is ${Math.round(-skewMs / 1000)} s off the gateway's; tokens are dated by the gateway's`);
  const creds = await credentials(PKI, state.basicSecret ?? "", skewMs);
  let live = targets(state);
  if (live.length === 0) throw new Error(`no API in ${ENVIRONMENT} has a subscription key; run estate.ts first`);
  const flux: Flux = new (await import("./churn.ts")).FluxWindow();
  const churnOn = process.argv.includes("--churn");
  const stop = { stopped: false };
  const churn = churnOn ? runChurn(state, flux, stop, () => (live = targets(state))) : Promise.resolve(null);

  console.log(`[load] ${RUN}: ${live.length} APIs in ${ENVIRONMENT} via ${GATEWAY}, ${RPS} rps for ${DURATION}s, in flight ≤ ${MAX_IN_FLIGHT}${churnOn ? ", with churn" : ""}`);
  const started = performance.now();
  const end = started + DURATION * 1000;
  let inFlight = 0;
  let seq = 0;
  const pending = new Set<Promise<void>>();
  const interval = 1000 / RPS;
  let nextAt = started;
  let lastReport = started;
  while (performance.now() < end) {
    const now = performance.now();
    if (now < nextAt) {
      await Bun.sleep(Math.min(nextAt - now, 50));
      continue;
    }
    if (now - nextAt > 1000) late++;
    nextAt += interval;
    if (inFlight >= MAX_IN_FLIGHT) {
      shed++;
      continue;
    }
    const target = live[Math.floor(Math.random() * live.length)]!;
    const id = `${RUN}-${(seq++).toString(36)}`;
    inFlight++;
    const p = exchange(target.api, target.profile, target.key(), id, creds, flux).finally(() => {
      inFlight--;
      pending.delete(p);
    });
    pending.add(p);
    if (now - lastReport > 15_000) {
      lastReport = now;
      const total = [...stats.values()].reduce((a, s) => ({ c: a.c + s.count, f: a.f + s.fail + s.errors }), { c: 0, f: 0 });
      console.log(`[load] t=${Math.round((now - started) / 1000)}s sent=${total.c} failed=${total.f} inFlight=${inFlight} shed=${shed}`);
    }
  }
  stop.stopped = true;
  await Promise.allSettled([...pending]);
  const churnReport = await churn;
  const wall = (performance.now() - started) / 1000;
  const audit = await auditWrites().catch((err) => ({ checked: 0, wrong: [`audit unavailable: ${err}`] }));

  const rows = [...stats.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, s]) => ({
    profile: name,
    count: s.count,
    pass: s.pass,
    fail: s.fail,
    errors: s.errors,
    flux: s.flux,
    statuses: s.statuses,
    p50: Math.round(percentile(s.latency, 50)),
    p95: Math.round(percentile(s.latency, 95)),
    p99: Math.round(percentile(s.latency, 99)),
    ttfbP95: s.ttfb.length ? Math.round(percentile(s.ttfb, 95)) : undefined,
    samples: s.samples,
  }));
  const totals = rows.reduce((a, r) => ({ count: a.count + r.count, pass: a.pass + r.pass, fail: a.fail + r.fail, errors: a.errors + r.errors, flux: a.flux + r.flux }), { count: 0, pass: 0, fail: 0, errors: 0, flux: 0 });
  const report = { run: RUN, gateway: GATEWAY, environment: ENVIRONMENT, rps: RPS, durationSec: DURATION, wallSec: Math.round(wall), achievedRps: Math.round(totals.count / wall), late, shed, totals, audit, churn: churnReport, rows };
  writeFileSync(REPORT, JSON.stringify(report, null, 1));

  console.log(`\n[load] ${totals.count} exchanges in ${Math.round(wall)}s (${report.achievedRps} rps achieved, ${late} late, ${shed} shed)`);
  console.log(`[load] pass ${totals.pass}  fail ${totals.fail}  transport errors ${totals.errors}  in-flux ${totals.flux}`);
  console.log(`[load] writes audited ${audit.checked}, not exactly once: ${audit.wrong.length}`);
  for (const w of audit.wrong.slice(0, 10)) console.log(`   ${w}`);
  console.log("profile".padEnd(22), "count".padStart(6), "fail".padStart(5), "err".padStart(4), "flux".padStart(5), "p50".padStart(6), "p95".padStart(6), "p99".padStart(6), " statuses");
  for (const r of rows) {
    console.log(r.profile.padEnd(22), String(r.count).padStart(6), String(r.fail).padStart(5), String(r.errors).padStart(4), String(r.flux).padStart(5), String(r.p50).padStart(6), String(r.p95).padStart(6), String(r.p99).padStart(6), " " + JSON.stringify(r.statuses));
    for (const s of r.samples.slice(0, 3)) console.log(`     ${s}`);
  }
  if (churnReport) console.log("[churn]", JSON.stringify(churnReport, null, 1));
  console.log(`[load] report: ${REPORT}`);
}

if (import.meta.main) await main();
