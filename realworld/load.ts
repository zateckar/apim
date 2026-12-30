/**
 * The verifying load driver: open-loop arrivals across the whole estate, every response checked
 * against what its profile says that request id must produce.
 *
 *   RW_GATEWAY_URL=https://localhost/dev RW_RPS=150 RW_DURATION_SEC=600 bun realworld/load.ts [--churn]
 *
 * RW_GATEWAY_URL may name several addresses, comma-separated; each request takes one at random, or the first
 * for the share of them RW_FIRST_SHARE says (0.9: large bodies to a second host are paid for by the gigabyte).
 * RW_DURATION_SEC=0 runs until SIGTERM. RW_LOG=<file> then gets one JSON line every RW_WINDOW_SEC (300)
 * with that window's counts, failures and changes; the file is rotated once at 20 MB.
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
 * RW_EDGE_RPS above 0 runs realworld/edge.ts beside the load: that many cases a second of what a steady load is not,
 * after `estate.ts edge` published the APIs they need. What fails while an interruption was planned (planned.ts) is
 * counted as planned, unless the answer itself was wrong.
 *
 * RW_WEIGHTED=1 calls each kind of API as often as profiles.ts counts it, however many of it the estate has. Without it
 * every API is called as often as any other. RW_LARGE_SHARE then says how much of the heavy documents' usual share this
 * driver sends (1; 0 for none).
 *
 * RW_LIVE=<file> gets what is happening now, every two seconds, for realworld/console (live.ts).
 *
 * `--churn` runs realworld/churn.ts beside the load: revisions, releases, promotions, policy and
 * backend changes, key rotation, deprecation and deletion, while traffic flows. An API being changed
 * is "in flux" for a bounded window; a mismatch on it inside that window is counted apart, and the
 * report says how long changes took to become the only answer. No change excuses losing a request: a transport
 * error or a 5xx the profile does not expect is a failure in that window as well.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { credentials } from "./creds.ts";
import { loadState, PKI, type EstateApi, type State } from "./estate.ts";
import { hashOf } from "./bulk.ts";
import { Histogram } from "./client.ts";
import { startEdge } from "./edge.ts";
import { planned } from "./planned.ts";
import { live as liveReport, type Outcome } from "./live.ts";
import { deliveries, ORIGIN_AUDITS } from "./wire.ts";
import { KEY_HEADER, KEY_QUERY, isLarge, ORIGIN_PEERS, placeOf, PROFILES, type Call, type Credentials, type Expect, type Profile } from "./profiles.ts";
import { runChurn, type Flux } from "./churn.ts";

const GATEWAYS = (process.env.RW_GATEWAY_URL ?? "https://localhost/dev").split(",");
const GATEWAY = GATEWAYS[0]!;
const FIRST_SHARE = Number(process.env.RW_FIRST_SHARE ?? 0);
const ENVIRONMENT = process.env.RW_LOAD_ENV ?? "dev";
const RPS = Number(process.env.RW_RPS ?? 100);
const DURATION = Number(process.env.RW_DURATION_SEC ?? 120);
const LOG = process.env.RW_LOG;
const WINDOW = Number(process.env.RW_WINDOW_SEC ?? 300) * 1000;
const MAX_IN_FLIGHT = Number(process.env.RW_MAX_IN_FLIGHT ?? 600);
const EDGE_RPS = Number(process.env.RW_EDGE_RPS ?? 0);
const WEIGHTED = process.env.RW_WEIGHTED === "1";
const LARGE_SHARE = Number(process.env.RW_LARGE_SHARE ?? 1);
/** The 170 KB of rest-bulk are among them here: by the byte they are, whoever has their backend. */
const weightOf = (p: Profile) => p.count * (isLarge(p.name) || p.name === "rest-bulk" ? LARGE_SHARE : 1);
const CA = process.env.RW_CA_FILE ? readFileSync(process.env.RW_CA_FILE, "utf8") : undefined;
const RUN = process.env.RW_RUN_ID ?? `L${Date.now().toString(36)}`;
const REPORT = process.env.RW_REPORT ?? `.data/rw-load-${RUN}.json`;

interface Stat {
  count: number;
  pass: number;
  fail: number;
  /** Turned away as a client can handle: 503 or 429 with Retry-After, in the API's own error format. */
  refused: number;
  /** Lost while an interruption was planned. */
  planned: number;
  flux: number;
  errors: number;
  statuses: Record<string, number>;
  latency: Histogram;
  ttfb: Histogram;
  samples: string[];
}

const stats = new Map<string, Stat>();
const statOf = (name: string) => {
  let s = stats.get(name);
  if (!s) {
    s = { count: 0, pass: 0, fail: 0, refused: 0, planned: 0, flux: 0, errors: 0, statuses: {}, latency: new Histogram(), ttfb: new Histogram(), samples: [] };
    stats.set(name, s);
  }
  return s;
};

/** Answered calls by the minute they began, for the churn to hold the portal's telemetry against. */
const minutes = new Map<number, number>();
const audits: Array<{ id: string; api: string; gateway: string; at: number }> = [];
/** This window's, for the log line. */
const recent = { failures: [] as string[], started: Date.now(), plain: new Histogram(), totals: { count: 0, pass: 0, fail: 0, refused: 0, planned: 0, errors: 0, flux: 0 } };
function noted(what: string) {
  liveReport.failed(what);
  if (recent.failures.length < 20) recent.failures.push(`${new Date().toISOString()} ${what}`);
}
function failed(stat: Stat, what: string) {
  if (stat.samples.length < 8) stat.samples.push(what);
  noted(what);
}
const sumOf = () => [...stats.values()].reduce(
  (a, s) => ({ count: a.count + s.count, pass: a.pass + s.pass, fail: a.fail + s.fail, refused: a.refused + s.refused, planned: a.planned + s.planned, errors: a.errors + s.errors, flux: a.flux + s.flux }),
  { count: 0, pass: 0, fail: 0, refused: 0, planned: 0, errors: 0, flux: 0 });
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

/** A refusal under load that a client can act on: when to come back, and a body in the format the API's errors have. */
function refusedProperly(kind: string, response: Response, text: string): boolean {
  if (response.status !== 503 && response.status !== 429) return false;
  // No invitation to come back after a write the backend has already answered: the refusal says that instead.
  if (!/^[1-9]\d*$/.test(response.headers.get("retry-after") ?? "") && !text.includes("the backend has already answered this request")) return false;
  const type = response.headers.get("content-type") ?? "";
  if (kind === "soap") return /xml/.test(type) && /Fault>/.test(text);
  if (!/json/.test(type)) return false;
  try { return typeof JSON.parse(text) === "object"; } catch { return false; }
}

const meets = (got: string | null | undefined, want: string | RegExp | null) => (want === null ? got === null || got === undefined : typeof want === "string" ? got === want : typeof got === "string" && want.test(got));

/** What is wrong with an answer, if anything. */
export function check(e: Expect, response: Response, text: string, units: number): string | null {
  if (!e.status.includes(response.status)) return `status ${response.status}, expected ${e.status.join("|")} (${e.why ?? ""}) body=${text.slice(0, 160).replace(/\s+/g, " ")}`;
  // Evidence is only asked of the answers that reached the origin.
  if (response.status < 300 || e.status.length === 1) {
    for (const [name, want] of Object.entries(e.headers ?? {})) {
      const got = response.headers.get(name);
      if (!meets(got, want)) return `header ${name}=${got ?? "(absent)"}, expected ${want ?? "none"} (${e.why ?? ""})`;
    }
    if (e.contains && !text.includes(e.contains)) return `body lacks ${JSON.stringify(e.contains)}: ${text.slice(0, 600).replace(/\s+/g, " ")}`;
    if (e.units !== undefined && response.status === 200 && units !== e.units) return `stream delivered ${units} units, expected ${e.units}`;
    if (e.seen) return misseen(e.seen, text, e.why);
  }
  return null;
}

/** What the backend was sent, by its own word (/mirror), against what it should have been. */
function misseen(seen: NonNullable<Expect["seen"]>, text: string, why = ""): string | null {
  let told: { path: string; headers: Record<string, string> };
  try { told = JSON.parse(text); } catch { return `the backend did not say what it was sent: ${text.slice(0, 160)}`; }
  const at = new URL(told.path, "http://backend");
  if (seen.path && at.pathname !== seen.path) return `the backend was asked for ${at.pathname}, expected ${seen.path} (${why})`;
  for (const [name, want] of Object.entries(seen.headers ?? {})) if (!meets(told.headers[name.toLowerCase()], want)) return `the backend was sent ${name}=${told.headers[name.toLowerCase()] ?? "(none)"}, expected ${want ?? "none"} (${why})`;
  for (const [name, want] of Object.entries(seen.query ?? {})) {
    const got = at.searchParams.has(name) ? at.searchParams.getAll(name).join(",") : null;
    if (!meets(got, want)) return `the backend was sent ?${name}=${got ?? "(none)"}, expected ${want ?? "none"} (${why})`;
  }
  return null;
}

/** What a call is to somebody who watches: by its protocol, or by what is hard about it. */
const kindOf = (profile: Profile, api: EstateApi, call: Call) => call.read === "ndjson" || call.read === "sse" ? "stream" : call.expect.hash || /-(500k|5m|20m)$/.test(profile.name) ? "large" : api.kind;

const certificates = new Map<string, { cert: string; key: string }>();
function certificate(name: string) {
  const known = certificates.get(name) ?? { cert: readFileSync(`${PKI}/${name}.pem`, "utf8"), key: readFileSync(`${PKI}/${name}.key`, "utf8") };
  certificates.set(name, known);
  return known;
}
/** The subscription key where this call has it. */
function keyed(call: Call, key: string): { path: string; headers: Record<string, string> } {
  if (call.key === "query") return { path: `${call.path}${call.path.includes("?") ? "&" : "?"}${KEY_QUERY}=${key}`, headers: {} };
  if (call.key === "bearer") return { path: call.path, headers: { authorization: `Bearer ${key}` } };
  return { path: call.path, headers: { [KEY_HEADER]: call.key === "wrong" ? "0".repeat(32) : key } };
}

async function exchange(api: EstateApi, profile: Profile, key: string, id: string, creds: Credentials, flux: Flux) {
  const call = profile.call(id, creds, api.units);
  const stat = statOf(profile.name);
  stat.count++;
  const minute = Math.floor(Date.now() / 60_000);
  minutes.set(minute, (minutes.get(minute) ?? 0) + 1);
  if (minutes.size > 120) minutes.delete(minutes.keys().next().value!);
  const started = performance.now();
  const startedAt = Date.now();
  let outcome: Outcome = "ok";
  const gateway = Math.random() < FIRST_SHARE ? GATEWAY : GATEWAYS[Math.floor(Math.random() * GATEWAYS.length)]!;
  // The first gateway is behind the NGINX that asks its callers for no certificate.
  const asked = gateway !== GATEWAY;
  const wanted = asked ? call.expect : call.without ?? call.expect;
  let owed = wanted.status[0]!, second = false;
  const { path, headers } = keyed(call, key);
  const ask = (more?: Record<string, string>) => fetch(`${gateway}${api.basePath}${path}`, {
    method: call.method,
    headers: { "x-rw-id": id, ...headers, ...call.headers, ...more },
    body: call.body as unknown as BodyInit | undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(call.read && call.read !== "text" ? 90_000 : 60_000),
    // @ts-ignore Bun's fetch extension
    tls: CA ? { ca: CA, ...(call.certificate && asked ? certificate(call.certificate) : {}) } : undefined,
  });
  try {
    let response = await ask();
    let text = "";
    let units = 0;
    let hash: string | undefined;
    if (call.read === "ndjson" || call.read === "sse") {
      const streamed = await readStream(response, call.read);
      text = streamed.text;
      units = streamed.units;
      stat.ttfb.add(streamed.ttfb);
    } else if (call.expect.hash && response.status === 200) {
      hash = hashOf(new Uint8Array(await response.arrayBuffer()));
    } else {
      text = await response.text();
    }
    second = response.headers.get("x-rw-origin") === "rw-origin-b";
    const ms = performance.now() - started;
    stat.latency.add(ms);
    // One plain kind of call, by which one window's speed can be compared with another's.
    if (profile.name === "rest-plain") recent.plain.add(ms);
    stat.statuses[response.status] = (stat.statuses[response.status] ?? 0) + 1;
    let problem = check(wanted, response, text, units);
    if (!problem && call.again && wanted === call.expect) {
      response = await ask(call.again.headers);
      text = await response.text();
      problem = check(call.again.expect, response, text, 0);
    }
    problem ??= (hash !== undefined && hash !== call.expect.hash ? "the answer's bytes are not the ones owed" : null);
    if (!problem) {
      stat.pass++;
      // Where one of several was allowed, the one that came.
      owed = response.status;
      // Without RW_ORIGIN_PEERS the first gateway's writes only: another one's may go to an origin of its own host.
      if (call.auditOnce && (ORIGIN_PEERS.length || gateway === GATEWAY)) {
        // The newest: an origin remembers its last quarter to half million ids only.
        if (audits.length >= 400) audits.shift();
        audits.push({ id, api: api.name, gateway, at: startedAt });
      }
    // A gateway that stops ends its event streams at once, in good order: such an answer is short, not wrong.
    } else if ((response.status >= 500 || /event-stream|ndjson/.test(response.headers.get("content-type") ?? "")) && planned(gateway, startedAt)) {
      stat.planned++;
      outcome = "planned";
    } else if (refusedProperly(api.kind, response, text)) {
      stat.refused++;
      outcome = "refused";
    } else if ((api.unsettled || flux.inFlux(api.id)) && response.status < 500) {
      stat.flux++;
      outcome = "flux";
    } else {
      stat.fail++;
      outcome = "failed";
      failed(stat, `${api.name} via ${gateway} id=${id}: ${problem}`);
    }
  } catch (err) {
    stat.latency.add(performance.now() - started);
    if (planned(gateway, startedAt)) { stat.planned++; outcome = "planned"; return; }
    stat.errors++;
    outcome = "failed";
    failed(stat, `${api.name} via ${gateway} id=${id}: ${(err as Error).name}: ${(err as Error).message}`);
  } finally {
    const name = call.as ?? profile.name;
    liveReport.called(gateway, startedAt, outcome, owed < 300 ? name : `${name}:${owed}`, kindOf(profile, api, call), call.with, placeOf(api.name, profile, second));
  }
}

/** Ids that must have reached the origin exactly once: a validated write is never retried. */
async function auditWrites(limit = 400) {
  // RW_ORIGIN_AUDIT_URL=off: a driver across the internet cannot reach the origin's loopback
  // listener; the run on the VM is the one that audits.
  if (ORIGIN_AUDITS[0] === "off") return { checked: 0, wrong: [] as string[] };
  const sample = audits.splice(0).slice(-limit);
  const wrong: string[] = [];
  for (const { id, api, gateway, at } of sample) {
    const count = await deliveries(id).catch((err) => { if (planned(gateway, at)) return 0; throw err; });
    // An origin that was started again as planned has forgotten what it got; twice is wrong at any time.
    if (count === 0 && planned(gateway, at)) continue;
    if (count !== 1) wrong.push(`${api} id=${id}: delivered ${count} times`);
  }
  return { checked: sample.length, wrong };
}

function targets(state: State) {
  const byName = new Map(PROFILES.map((p) => [p.name, p]));
  // RW_ONLY: a comma list of profiles, to load one kind of traffic by itself.
  const only = process.env.RW_ONLY?.split(",");
  return state.apis
    .filter((a) => !byName.get(a.profile)?.edgeOnly && (!only || only.includes(a.profile)) && !a.gone && a.released[ENVIRONMENT] && a.productId && state.keys[a.productId]?.[ENVIRONMENT])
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
  let creds = await credentials(PKI, state.basicSecret ?? "", skewMs);
  let credsAt = Date.now();
  let live = targets(state);
  if (live.length === 0) throw new Error(`no API in ${ENVIRONMENT} has a subscription key; run estate.ts first`);
  const flux: Flux = new (await import("./churn.ts")).FluxWindow();
  const churnOn = process.argv.includes("--churn");
  const stop = { stopped: false };
  const churn = churnOn ? runChurn(state, flux, stop, () => (live = targets(state)), () => creds, minutes) : Promise.resolve(null);

  const edge = EDGE_RPS > 0 ? startEdge(state, EDGE_RPS, () => creds, stop, noted) : undefined;

  console.log(`[load] ${RUN}: ${live.length} APIs in ${ENVIRONMENT} via ${GATEWAY}, ${RPS} rps for ${DURATION}s, in flight ≤ ${MAX_IN_FLIGHT}${churnOn ? ", with churn" : ""}`);
  const started = performance.now();
  const end = DURATION > 0 ? started + DURATION * 1000 : Number.POSITIVE_INFINITY;
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => (stop.stopped = true));
  let inFlight = 0;
  let seq = 0;
  const kinds = [...Map.groupBy(live, (t) => t.profile).entries()], weight = kinds.reduce((sum, [p]) => sum + weightOf(p), 0);
  const next = (): (typeof live)[number] => {
    let among = live;
    if (WEIGHTED) {
      let at = Math.random() * weight;
      among = (kinds.find(([p]) => (at -= weightOf(p)) < 0) ?? kinds[0]!)[1];
    }
    return among[Math.floor(Math.random() * among.length)]!;
  };
  const pending = new Set<Promise<void>>();
  liveReport.every(() => ({ run: RUN, rps: RPS + EDGE_RPS, inFlight, apis: live.length }));
  const interval = 1000 / RPS;
  let nextAt = started;
  let lastReport = started;
  let windowAt = started;
  const closeWindow = async () => {
    const audit = await auditWrites(50).catch((err) => ({ checked: 0, wrong: [`audit unavailable: ${err}`] }));
    const now = sumOf();
    const line = {
      at: new Date().toISOString(), run: RUN, sec: Math.round((Date.now() - recent.started) / 1000),
      count: now.count - recent.totals.count, pass: now.pass - recent.totals.pass, fail: now.fail - recent.totals.fail, refused: now.refused - recent.totals.refused, planned: now.planned - recent.totals.planned, plainP95: recent.plain.percentile(95),
      errors: now.errors - recent.totals.errors, flux: now.flux - recent.totals.flux, late, shed, apis: live.length,
      audited: audit.checked, notOnce: audit.wrong, failures: recent.failures.splice(0), churn: churnOn ? flux.report?.() : undefined, edge: edge?.(),
      total: now, rssMb: Math.round(process.memoryUsage.rss() / 1048576),
    };
    recent.totals = now;
    recent.plain = new Histogram();
    recent.started = Date.now();
    if (!LOG) return;
    if (existsSync(LOG) && statSync(LOG).size > 20 << 20) renameSync(LOG, `${LOG}.1`);
    appendFileSync(LOG, `${JSON.stringify(line)}\n`);
  };
  while (performance.now() < end && !stop.stopped) {
    const now = performance.now();
    if (now < nextAt) {
      await Bun.sleep(Math.min(nextAt - now, 50));
      continue;
    }
    if (now - windowAt > WINDOW) {
      windowAt = now;
      void closeWindow();
      // The driver's own token is good for six hours.
      if (Date.now() - credsAt > 3_600_000) {
        credsAt = Date.now();
        void credentials(PKI, state.basicSecret ?? "", skewMs).then((fresh) => (creds = fresh));
      }
    }
    if (now - nextAt > 1000) late++;
    nextAt += interval;
    if (inFlight >= MAX_IN_FLIGHT) {
      shed++;
      continue;
    }
    const target = next();
    const id = `${RUN}-${(seq++).toString(36)}`;
    inFlight++;
    const p = exchange(target.api, target.profile, target.key(), id, creds, flux).finally(() => {
      inFlight--;
      pending.delete(p);
    });
    pending.add(p);
    if (now - lastReport > 15_000) {
      lastReport = now;
      const total = sumOf();
      if (!LOG) console.log(`[load] t=${Math.round((now - started) / 1000)}s sent=${total.count} failed=${total.fail + total.errors} inFlight=${inFlight} shed=${shed}`);
    }
  }
  stop.stopped = true;
  await Promise.allSettled([...pending]);
  const churnReport = await churn;
  if (LOG) await closeWindow();
  const wall = (performance.now() - started) / 1000;
  const audit = await auditWrites().catch((err) => ({ checked: 0, wrong: [`audit unavailable: ${err}`] }));

  const rows = [...stats.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, s]) => ({
    profile: name,
    count: s.count,
    pass: s.pass,
    fail: s.fail,
    refused: s.refused,
    planned: s.planned,
    errors: s.errors,
    flux: s.flux,
    statuses: s.statuses,
    p50: s.latency.percentile(50),
    p95: s.latency.percentile(95),
    p99: s.latency.percentile(99),
    ttfbP95: s.ttfb.count ? s.ttfb.percentile(95) : undefined,
    samples: s.samples,
  }));
  const totals = sumOf();
  const report = { run: RUN, gateway: GATEWAYS.join(","), environment: ENVIRONMENT, rps: RPS, durationSec: DURATION, wallSec: Math.round(wall), achievedRps: Math.round(totals.count / wall), late, shed, totals, audit, churn: churnReport, edge: edge?.(), rows };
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
