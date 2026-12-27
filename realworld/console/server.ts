/**
 * The soak's console: one page that shows the machines, what flows between them, and what the tests found.
 *
 *   bun realworld/console/server.ts        compose-estate.sh runs it beside the gateways where RW_CONSOLE=1
 *
 * It reads and shows; there is nothing in it that changes a host, a gateway or the test. Every host's agent (agent.py)
 * says how it is; the host of the driver sends that here with the driver's own report, the others are asked. Who may
 * look is the NGINX's business (compose-estate.sh): a password for the page, a certificate of the estate for /report.
 *
 * RW_CONSOLE_SETTINGS  console.json: the machines (logic.ts, HostSettings), and notes on troubles that are understood
 * RW_CONSOLE_DB        its history, one SQLite file     RW_CONSOLE_PKI  the estate's CA, and the certificate the others are asked with
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import type { Window } from "../planned.ts";
import type { LiveCall, LiveReport } from "../live.ts";
import { bucketOf, BOUNDS, overview, pairsOf, type Counted } from "./usecases.ts";
import { backendsOf, comingUp, failuresOf, grouped, heavyOf, parts, percentile, problems, verdict, type Failure, type HostSettings, type HostState, type Look, type SoakLine } from "./logic.ts";

const PORT = Number(process.env.PORT ?? 8090);
const settings = JSON.parse(readFileSync(process.env.RW_CONSOLE_SETTINGS ?? ".secrets/rw/console/console.json", "utf8")) as {
  hosts: HostSettings[];
  /** What is known about a trouble of the past, for whoever sees it on the charts later. */
  notes?: Array<{ from: string; to: string; text: string }>;
};
const PKI = process.env.RW_CONSOLE_PKI ?? ".secrets/rw/pki";
const KEEP_DAYS = 60;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The hours of a use case are kept for the shorter ranges, its days for the longest. */
const KEEP_HOURS_DAYS = 8;
const TIMES = [...BOUNDS, 0].map((_, i) => `t${i}`);

// ----------------------------------------------------------------------------------------------------------- history

const db = new Database(process.env.RW_CONSOLE_DB ?? ".secrets/rw/console/console.db", { create: true });
db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -4096;
CREATE TABLE IF NOT EXISTS windows (at INTEGER PRIMARY KEY, iso TEXT NOT NULL, run TEXT NOT NULL, count INTEGER, passed INTEGER, failed INTEGER, refused INTEGER, planned INTEGER, flux INTEGER, p95 INTEGER, audited INTEGER, edge INTEGER, edgeFailed INTEGER);
CREATE TABLE IF NOT EXISTS failures (at INTEGER NOT NULL, text TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS failures_at ON failures (at);
CREATE TABLE IF NOT EXISTS changes (at INTEGER PRIMARY KEY, action TEXT NOT NULL, api TEXT, ms INTEGER, reachedMs INTEGER, ok INTEGER, skipped INTEGER, error TEXT);
CREATE TABLE IF NOT EXISTS loads (host TEXT NOT NULL, at INTEGER NOT NULL, cpu REAL, mem REAL, disk REAL, rps REAL, PRIMARY KEY (host, at)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS tests (span INTEGER NOT NULL, at INTEGER NOT NULL, what TEXT NOT NULL, n INTEGER NOT NULL, failed INTEGER NOT NULL, planned INTEGER NOT NULL, refused INTEGER NOT NULL, last INTEGER NOT NULL, lastFailed INTEGER, ${TIMES.map((t) => `${t} INTEGER NOT NULL`).join(", ")}, PRIMARY KEY (span, at, what)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sets (span INTEGER NOT NULL, at INTEGER NOT NULL, options TEXT NOT NULL, n INTEGER NOT NULL, failed INTEGER NOT NULL, PRIMARY KEY (span, at, options)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS marks (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;`);
const put = {
  window: db.prepare("INSERT OR IGNORE INTO windows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
  // The driver's live report and its line of the file tell of the same failure, a moment apart.
  failure: db.prepare("INSERT INTO failures SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM failures WHERE at BETWEEN ?1 - 2000 AND ?1 + 2000 AND text = ?2)"),
  change: db.prepare("INSERT OR IGNORE INTO changes VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
  load: db.prepare("INSERT OR REPLACE INTO loads VALUES (?, ?, ?, ?, ?, ?)"),
  test: db.prepare(`INSERT INTO tests VALUES (${new Array(9 + TIMES.length).fill("?").join(", ")}) ON CONFLICT DO UPDATE SET n = n + excluded.n, failed = failed + excluded.failed, planned = planned + excluded.planned, refused = refused + excluded.refused,
    last = max(last, excluded.last), lastFailed = coalesce(max(lastFailed, excluded.lastFailed), excluded.lastFailed, lastFailed), ${TIMES.map((t) => `${t} = ${t} + excluded.${t}`).join(", ")}`),
  set: db.prepare("INSERT INTO sets VALUES (?, ?, ?, 1, ?) ON CONFLICT DO UPDATE SET n = n + 1, failed = failed + excluded.failed"),
  mark: db.prepare("INSERT OR REPLACE INTO marks VALUES (?, ?)"),
};
const newest = () => (db.query("SELECT iso FROM windows ORDER BY at DESC LIMIT 1").get() as { iso: string } | null)?.iso ?? "";

const record = db.transaction((lines: SoakLine[], driver: LiveReport | null | undefined) => {
  for (const l of lines) {
    put.window.run(Date.parse(l.at), l.at, l.run, l.count, l.pass, l.fail + l.errors + l.notOnce.length, l.refused ?? 0, l.planned ?? 0, l.flux, l.plainP95 ?? null, l.audited, l.edge?.window ?? 0, l.edge?.windowFailed ?? 0);
    for (const f of failuresOf(l)) put.failure.run(f.at, f.text);
  }
  for (const f of driver?.failures ?? []) put.failure.run(f.at, f.text);
  for (const c of driver?.changes ?? []) put.change.run(c.at, c.action, c.api ?? null, c.ms ?? null, c.reachedMs ?? null, c.ok ? 1 : 0, c.skipped ? 1 : 0, c.error ?? null);
});

function prune() {
  const before = Date.now() - KEEP_DAYS * 24 * HOUR;
  for (const table of ["windows", "failures", "changes", "loads", "tests", "sets"]) db.run(`DELETE FROM ${table} WHERE at < ?`, [before]);
  for (const table of ["tests", "sets"]) db.run(`DELETE FROM ${table} WHERE span = ? AND at < ?`, [HOUR, Date.now() - KEEP_HOURS_DAYS * DAY]);
}

// ----------------------------------------------------------------------------------------------------------- present

const hosts: HostState[] = settings.hosts.map((s) => ({ settings: s, look: null, receivedAt: 0, clockMs: 0, error: null }));
const gateways = settings.hosts.flatMap((h) => h.gateways);
/** The failures of a second driver, by the names of its APIs; its calls are counted beside the test's, not among them. */
const HEAVY = settings.hosts.find((h) => h.heavy)?.heavy;
const heavyNames = HEAVY ? `${HEAVY}%` : "";
const paces = new Map<string, Array<{ at: number; n: number }>>();
const driver = { report: null as LiveReport | null, receivedAt: 0 };
let planned: Window[] = [];
/** The calls of the last five minutes, for speeds and rates; `heard` numbers them for the pages that watch. */
let calls: Array<{ call: LiveCall; heard: number }> = [];
let heard = 0;
/** The newest call that was counted, and of which run: kept, so a console that starts again counts none twice. */
const mark = (name: string) => (db.query("SELECT value FROM marks WHERE name = ?").get(name) as { value: string } | null)?.value;
const counted = { run: mark("run") ?? "", seq: Number(mark("seq") ?? 0) };
if (!mark("since")) put.mark.run("since", String(Date.now()));
const since = Number(mark("since"));
/** This minute's looks of each host, for its history. */
const minute = new Map<string, { at: number; n: number; cpu: number; mem: number; disk: number; rps: number }>();

function received(state: HostState, look: Look, sentAt: number) {
  const now = Date.now();
  state.look = look;
  state.receivedAt = now;
  state.clockMs = sentAt - now;
  state.error = null;
  const { host } = look;
  if (host.cpuPct === null) return;
  const at = Math.floor(now / 60_000) * 60_000;
  const sum = minute.get(state.settings.id);
  const seen = { cpu: host.cpuPct, mem: 100 * (1 - host.memFreeMb / host.memMb), disk: 100 * (1 - host.diskFreeGb / host.diskGb), rps: look.containers.reduce((a, c) => a + (c.gateway?.rps ?? 0), 0) };
  if (!sum || sum.at !== at) {
    if (sum) put.load.run(state.settings.id, sum.at, ...[sum.cpu, sum.mem, sum.disk, sum.rps].map((v) => Math.round((v / sum.n) * 100) / 100) as [number, number, number, number]);
    minute.set(state.settings.id, { at, n: 1, ...seen });
    return;
  }
  sum.n++;
  sum.cpu += seen.cpu; sum.mem += seen.mem; sum.disk += seen.disk; sum.rps += seen.rps;
}

/** Adds calls to the hour and the day in which they ended, each under what it was. */
const count = db.transaction((fresh: LiveCall[], run: string, seq: number) => {
  const sums = new Map<string, { span: number; at: number; what: string; n: number; failed: number; planned: number; refused: number; last: number; lastFailed: number | null; times: number[] }>();
  for (const [, began, ms, , edge, outcome, name, together] of fresh) {
    const ended = began + ms, what = edge ? `edge/${name}` : name;
    for (const span of [HOUR, DAY]) {
      const at = Math.floor(ended / span) * span;
      // Only an answer that came says anything of the policies that met on its way.
      if (together && (outcome === "ok" || outcome === "failed")) put.set.run(span, at, together, outcome === "failed" ? 1 : 0);
      const key = `${span} ${at} ${what}`;
      let sum = sums.get(key);
      if (!sum) sums.set(key, sum = { span, at, what, n: 0, failed: 0, planned: 0, refused: 0, last: 0, lastFailed: null, times: TIMES.map(() => 0) });
      sum.n++;
      sum.last = Math.max(sum.last, ended);
      if (outcome === "failed") { sum.failed++; sum.lastFailed = Math.max(sum.lastFailed ?? 0, ended); }
      if (outcome === "planned") sum.planned++;
      if (outcome === "refused") sum.refused++;
      if (outcome === "ok") sum.times[bucketOf(ms)]!++;
    }
  }
  for (const s of sums.values()) put.test.run(s.span, s.at, s.what, s.n, s.failed, s.planned, s.refused, s.last, s.lastFailed, ...s.times);
  put.mark.run("run", run);
  put.mark.run("seq", String(seq));
});

function drove(report: LiveReport) {
  const now = Date.now();
  if (counted.run !== report.run) Object.assign(counted, { run: report.run, seq: 0 });
  const fresh = report.calls.filter((call) => call[0] > counted.seq);
  for (const call of fresh) calls.push({ call, heard: ++heard });
  if (fresh.length) count(fresh, counted.run, counted.seq = fresh.at(-1)![0]);
  calls = calls.filter(({ call: [, at, ms] }) => at + ms > now - 300_000);
  driver.report = report;
  driver.receivedAt = now;
}

function asked(state: HostState, look: Look, sentAt: number) {
  received(state, look, sentAt);
  for (const f of (state.settings.heavy && look.driver?.failures) || []) put.failure.run(f.at, f.text);
}

async function ask(state: HostState) {
  const from = state.settings.report;
  try {
    if (from.startsWith("https:")) {
      const answer = await fetch(from, {
        signal: AbortSignal.timeout(8000),
        // @ts-ignore Bun's fetch extension
        tls: { ca: readFileSync(`${PKI}/ca.pem`, "utf8"), cert: readFileSync(`${PKI}/consumer-client.pem`, "utf8"), key: readFileSync(`${PKI}/consumer-client.key`, "utf8") },
      });
      if (!answer.ok) throw new Error(`its report was answered ${answer.status}`);
      const look = await answer.json() as Look;
      const sent = Date.parse(answer.headers.get("date") ?? "") + 500;
      if (sent - look.at > 45_000) throw new Error("its agent has stopped");
      asked(state, look, sent);
    } else {
      const look = JSON.parse(readFileSync(from, "utf8")) as Look;
      if (Date.now() - look.at > 45_000) throw new Error("its agent has stopped");
      asked(state, look, Date.now());
    }
  } catch (error) {
    state.error = (error as Error).message.slice(0, 200);
  }
}

function lostSince(from: number) {
  const row = db.query("SELECT coalesce(sum(failed), 0) AS calls, coalesce(sum(edgeFailed), 0) AS edge FROM windows WHERE at > ?").get(from) as { calls: number; edge: number; changes: number; heavy: number };
  row.changes = (db.query("SELECT count(*) AS n FROM changes WHERE at > ? AND ok = 0").get(from) as { n: number }).n;
  row.heavy = (db.query("SELECT count(*) AS n FROM failures WHERE at > ? AND text LIKE ?").get(from, heavyNames) as { n: number }).n;
  // And those of the window that is still open.
  for (const f of driver.report?.failures ?? []) {
    if (f.at <= from || f.at <= Date.parse(newest() || "2000-01-01")) continue;
    const { source } = parts(f.text, gateways);
    if (source === "call") row.calls++;
    if (source === "edge") row.edge++;
  }
  return row;
}

function snapshot(since: number) {
  const now = Date.now();
  const found = problems(now, hosts, driver, planned, lostSince(now - 15 * 60_000));
  const day = db.query("SELECT coalesce(sum(count), 0) AS calls, coalesce(sum(failed), 0) AS failed, coalesce(sum(edge), 0) AS edge, coalesce(sum(edgeFailed), 0) AS edgeFailed, coalesce(sum(planned), 0) AS planned FROM windows WHERE at > ?").get(now - 24 * HOUR);
  const ever = db.query("SELECT coalesce(sum(count), 0) AS calls, coalesce(sum(edge), 0) AS edge, coalesce(sum(failed), 0) AS failed, min(at) AS since FROM windows").get();
  const report = driver.report;
  const minuteAgo = now - 60_000;
  const flows = Object.fromEntries((report?.addresses ?? []).map((address, index) => {
    const mine = calls.filter(({ call }) => call[3] === index);
    const plain = mine.filter(({ call }) => !call[4]).map(({ call }) => call[2]);
    // Which machines' backends they were for; "" is the gateway's own. Of an edge case nobody knows.
    const to: Record<string, number> = {};
    for (const { call } of mine) if (!call[4]) to[call[8] ?? ""] = (to[call[8] ?? ""] ?? 0) + 1;
    return [address, { to, perSec: Math.round((mine.filter(({ call }) => call[1] + call[2] > minuteAgo).length / 60) * 100) / 100, p50: percentile(plain, 50), p95: percentile(plain, 95), totals: report!.totals[address] }];
  }));
  return {
    now, verdict: verdict(found), problems: found, day, ever, flows, lastFailure: (db.query("SELECT max(at) AS at FROM failures WHERE at > ? AND text NOT LIKE 'churn/%' AND text NOT LIKE ?").get(now - 24 * HOUR, heavyNames) as { at: number | null }).at, coming: comingUp(planned, now),
    hosts: hosts.map(({ settings: s, look, receivedAt, clockMs, error }) => ({ ...s, report: undefined, ageMs: receivedAt ? now - receivedAt : null, clockMs, error, host: look?.host, containers: look?.containers ?? [], backends: look && backendsOf(look), app: look?.app ?? null, watchedAt: look?.watch?.at, heavy: s.heavy ? look && heavyOf(look, paces.get(s.id) ?? paces.set(s.id, []).get(s.id)!) : undefined })),
    driver: report && { ...report, calls: undefined, failures: undefined, addresses: report.addresses, ageMs: now - driver.receivedAt, perSec: Math.round((calls.filter(({ call }) => call[1] + call[2] > minuteAgo).length / 60) * 10) / 10 },
    heard, calls: calls.filter((c) => c.heard > since).slice(-120).map((c) => c.call),
  };
}

/** Every use case with what was counted of it since `from`; an hour, or a day of the longest range, that began before it is in it whole. */
function tested(from: number, now: number) {
  const span = now - from > (KEEP_HOURS_DAYS - 1) * DAY ? DAY : HOUR;
  const rows = db.query(`SELECT what, sum(n) AS n, sum(failed) AS failed, sum(planned) AS planned, sum(refused) AS refused, max(last) AS last, max(lastFailed) AS lastFailed, ${TIMES.map((t) => `sum(${t}) AS ${t}`).join(", ")} FROM tests WHERE span = ? AND at > ? GROUP BY what`)
    .all(span, from - span) as Array<Counted & Record<string, number>>;
  // One that was skipped with an error met a planned interruption; without one there was nothing to change.
  const changes = db.query("SELECT 'churn/' || action AS what, count(*) AS n, sum(1 - ok) AS failed, sum(skipped) AS planned, 0 AS refused, max(at) AS last, max(CASE WHEN ok = 0 THEN at END) AS lastFailed, avg(reachedMs) AS mean, max(reachedMs) AS worst FROM changes WHERE at > ? AND NOT (skipped = 1 AND error IS NULL) GROUP BY action").all(from) as Counted[];
  const sets = db.query("SELECT options, sum(n) AS n, sum(failed) AS failed FROM sets WHERE span = ? AND at > ? GROUP BY options").all(span, from - span) as Array<{ options: string; n: number; failed: number }>;
  return { since: Math.max(from, since), pairs: pairsOf(sets), groups: overview([...rows.map((row) => ({ ...row, times: TIMES.map((t) => row[t]!) })), ...changes]) };
}

function history(hours: number) {
  const now = Date.now();
  const from = now - hours * HOUR;
  // At most about three hundred points, each a whole number of the driver's five minutes; the worst of a bucket is what it shows.
  const step = Math.max(1, Math.ceil((hours * 12) / 288)) * 300_000;
  const windows = db.query(`SELECT (at / ?1) * ?1 AS at, sum(count) AS calls, sum(failed) AS failed, sum(planned) AS planned, sum(refused) AS refused, max(p95) AS p95, sum(edge) AS edge, sum(edgeFailed) AS edgeFailed FROM windows WHERE at > ?2 GROUP BY 1 ORDER BY 1`).all(step, from);
  const reached = db.query("SELECT (at / ?1) * ?1 AS at, max(reachedMs) AS worst, count(*) AS n FROM changes WHERE at > ?2 AND reachedMs IS NOT NULL GROUP BY 1 ORDER BY 1").all(step, from);
  const failures = grouped(db.query("SELECT at, text FROM failures WHERE at > ? ORDER BY at DESC LIMIT 5000").all(from) as Failure[], gateways).slice(0, 100);
  const notes = (settings.notes ?? []).map((n) => ({ from: Date.parse(n.from), to: Date.parse(n.to), text: n.text })).filter((n) => n.to > from).sort((a, b) => b.from - a.from);
  const loads = db.query("SELECT host, (at / ?1) * ?1 AS at, avg(cpu) AS cpu, max(cpu) AS cpuMax, avg(mem) AS mem, avg(disk) AS disk, avg(rps) AS rps FROM loads WHERE at > ?2 GROUP BY host, 2 ORDER BY 2").all(Math.max(60_000, Math.ceil((hours * 60) / 240) * 60_000), from) as Array<{ host: string }>;
  return { from, to: now, step, windows, reached, failures, notes, tested: tested(from, now), loads: Object.fromEntries(settings.hosts.map((h) => [h.id, loads.filter((l) => l.host === h.id)])) };
}

// ------------------------------------------------------------------------------------------------------------- pages

const PAGE = `${import.meta.dir}/page`;
const FILES: Record<string, [string, string]> = { "/": ["index.html", "text/html"], "/app.js": ["app.js", "text/javascript"], "/style.css": ["style.css", "text/css"] };
const HEADERS = { "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-cache" };

const server = Bun.serve({
  port: PORT,
  idleTimeout: 60,
  maxRequestBodySize: 16 << 20,
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/console/, "") || "/";
    if (path === "/report" && request.method === "POST") {
      const look = await request.json() as Look;
      const state = hosts.find((h) => h.settings.report === "push");
      if (!state || !look.host) return new Response(null, { status: 400 });
      const lines = look.windows ?? [];
      // Kept with the look it would be held in memory for nothing.
      received(state, { ...look, windows: undefined, driver: undefined }, look.at);
      if (look.driver) drove(look.driver);
      if (look.planned) planned = look.planned;
      record(lines, look.driver);
      return Response.json({ have: newest() });
    }
    if (request.method !== "GET") return new Response(null, { status: 405 });
    if (path === "/api/state") return Response.json(snapshot(0), { headers: HEADERS });
    if (path === "/api/history") return Response.json(history(Math.min(KEEP_DAYS * 24, Math.max(1, Number(url.searchParams.get("hours")) || 24))), { headers: HEADERS });
    if (path === "/api/events") {
      let since = heard;
      let timer: Timer;
      const text = new TextEncoder();
      return new Response(new ReadableStream({
        start(out) {
          const tell = () => {
            const now = snapshot(since);
            since = now.heard;
            try { out.enqueue(text.encode(`data: ${JSON.stringify(now)}\n\n`)); } catch { clearInterval(timer); }
          };
          tell();
          timer = setInterval(tell, 2000);
        },
        cancel() { clearInterval(timer); },
      }), { headers: { ...HEADERS, "content-type": "text/event-stream", "x-accel-buffering": "no" } });
    }
    const file = FILES[path];
    if (!file) return new Response("Not found", { status: 404, headers: HEADERS });
    return new Response(Bun.file(`${PAGE}/${file[0]}`), { headers: { ...HEADERS, "content-type": `${file[1]}; charset=utf-8` } });
  },
  error(error) {
    console.error(error.message);
    return new Response("The console could not answer this.", { status: 500 });
  },
});

for (const state of hosts) if (state.settings.report !== "push") { void ask(state); setInterval(() => void ask(state), 5000); }
prune();
setInterval(prune, 24 * HOUR);
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { void server.stop(true); db.close(); process.exit(0); });
if (!existsSync(PAGE)) throw new Error(`no page at ${PAGE}`);
console.log(`console on ${PORT}, ${hosts.length} machines`);
