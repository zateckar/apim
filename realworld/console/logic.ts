/** What the console decides: whether all is well, what a failure says, and what comes next. No clock, no file, no network. */
import { within, type Window } from "../planned.ts";
import type { LiveReport, Outcome } from "../live.ts";

/** What agent.py reports; what it could not find out is null. */
export interface Gateway { ms: number; stale: boolean; lastError: string | null; lastPollAt: string | null; digest: string; served: number; rps: number | null; inFlight: number; peak: number; streams: number }
export interface Container {
  name: string; image: string; running: boolean; started: string; restarts: number; limitMb: number | null; cpuLimit: number | null; mb?: number; cpu?: number | null; gateway?: Gateway | null;
  /** Bytes a second over the last minute, everything that crossed its network; and a backend's calls. */
  inBps?: number | null; outBps?: number | null; perSec?: number | null;
}
export interface HostLoad {
  cpus: number; cpuPct: number | null; stealPct: number | null; load: number[]; uptimeSec: number; memMb: number; memFreeMb: number; swapMb: number;
  diskGb: number; diskFreeGb: number; inBps: number; outBps: number;
}
export interface App { name: string; at: number; status: number | null; ms?: number; ok: boolean; error?: string; containers: Array<{ name: string; running: boolean; started: string; restarts: number }> }
export interface Look {
  at: number; every: number; host: HostLoad; containers: Container[]; app: App | null; error: string | null;
  watch?: { at: string; alarms: string[] };
  driver?: LiveReport | null;
  heavy?: LiveReport | null;
  planned?: Window[];
  windows?: SoakLine[];
}
/** One line of soak.jsonl, as far as the console reads it. */
export interface SoakLine {
  at: string; run: string; sec: number; count: number; pass: number; fail: number; errors: number; refused?: number; planned?: number; flux: number; plainP95?: number; audited: number; notOnce: string[];
  failures: string[]; late: number; shed: number; apis: number;
  churn?: Record<string, { n: number; failed: number; skipped: number; errors: string[] }>;
  edge?: { window?: number; windowFailed?: number; cases: number; of: number };
}

/** console.json: the machines, what each is for, and where its report comes from. */
export interface HostSettings {
  id: string;
  where: string;
  role: string;
  /** An address, a file, or "push" for the host that sends it. */
  report: string;
  portal?: boolean;
  driver?: boolean;
  /** Where its backends are called, when that is not at its gateways' name. */
  backendsAt?: string;
  /** A driver of the heavy load runs here (soak/heavy.sh): what the names of its APIs begin with, the same on every host. */
  heavy?: string;
  gateways: Array<{ name: string; stage: string; container: string; address: string }>;
}
export interface HostState { settings: HostSettings; look: Look | null; receivedAt: number; clockMs: number; error: string | null }

export type Level = "ok" | "note" | "warn" | "bad";
export interface Problem { level: Level; host?: string; text: string }

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
export function ago(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 90 ? plural(s, "second") : s < 5400 ? plural(Math.round(s / 60), "minute") : s < 129_600 ? plural(Math.round(s / 3600), "hour") : plural(Math.round(s / 86_400), "day");
}

/** What is wrong now, the worst first. `lost` is what failed in the last quarter of an hour. */
export function problems(now: number, hosts: HostState[], driver: { report: LiveReport | null; receivedAt: number }, planned: Window[], lost: { calls: number; edge: number; changes?: number; heavy?: number }): Problem[] {
  const found: Problem[] = [];
  const add = (level: Level, text: string, host?: string) => found.push({ level, text, host });
  for (const { settings, look, receivedAt, clockMs, error } of hosts) {
    const id = settings.id;
    if (!look) { add("bad", `${id} has not reported yet${error ? `: ${error}` : ""}`, id); continue; }
    if (now - receivedAt > 45_000) {
      // What it said last is no news about now.
      add("bad", `${id} has not reported for ${ago(now - receivedAt)}${error ? `: ${error}` : ""}`, id);
      continue;
    }
    if (look.error) add("warn", `${id} cannot read its containers: ${look.error}`, id);
    if (look.app && !look.app.ok) add("bad", `${look.app.name} on ${id} does not answer as it should (${look.app.status ?? look.app.error ?? "no answer"})`, id);
    for (const c of look.app?.containers ?? []) if (!c.running) add("bad", `${c.name} on ${id} is not running`, id);
    const why = settings.gateways.map((g) => within(planned, g.address, now, now)).find(Boolean) ?? (settings.portal ? within(planned, "portal", now, now) : undefined);
    for (const g of settings.gateways) {
      const container = look.containers.find((c) => c.name === g.container);
      const excused = within(planned, g.address, now, now);
      if (excused || look.error) continue;
      if (!container?.running) add("bad", `gateway ${g.name} on ${id} is not running`, id);
      else if (!container.gateway) add("bad", `gateway ${g.name} on ${id} does not answer`, id);
      else if ((container.gateway.stale || container.gateway.lastError) && !within(planned, "portal", now, now)) add("warn", `gateway ${g.name} on ${id} does not follow the portal: ${container.gateway.lastError ?? "its configuration is old"}`, id);
    }
    for (const c of look.containers) {
      // The console itself: whoever reads this has it before them, and the engine is asked only once a minute.
      if (!c.running && !/(^|-)rw-console(-|$)/.test(c.name) && !why && !settings.gateways.some((g) => g.container === c.name)) add("bad", `${c.name} on ${id} is not running`, id);
      if (c.running && c.limitMb && c.mb && c.mb > c.limitMb * 0.92) add("warn", `${c.name} on ${id} uses ${Math.round(c.mb)} MB of the ${c.limitMb} it may have`, id);
    }
    const { host } = look;
    if (host.diskFreeGb < 2 || host.diskFreeGb / host.diskGb < 0.06) add("warn", `the disk of ${id} has ${host.diskFreeGb} GB left`, id);
    if (host.memFreeMb < Math.max(150, host.memMb * 0.06)) add("warn", `${id} has ${host.memFreeMb} MB of memory left`, id);
    if (Math.abs(clockMs) > 3000) add("warn", `the clock of ${id} is ${ago(Math.abs(clockMs))} ${clockMs < 0 ? "slow" : "fast"}`, id);
    // By the clock of that host, both of them.
    if (settings.heavy && !look.heavy) add("bad", `the heavy load on ${id} has not reported yet`, id);
    else if (settings.heavy && look.at - look.heavy!.at > 60_000) add("bad", `the heavy load on ${id} has reported nothing for ${ago(look.at - look.heavy!.at)}`, id);
    // The watcher looks every ten minutes. What is seen here at every look, and the losses, it would say twice, or when it is over.
    for (const alarm of look.watch?.alarms ?? []) if (!/in the last 24 hours$|is not running$|does not (answer|follow)|^the driver has written nothing/.test(alarm)) add("warn", `${id}: ${alarm}`, id);
  }
  if (!driver.report) add("bad", "the test driver has not reported yet");
  else if (now - driver.receivedAt > 60_000 || driver.receivedAt - driver.report.at > 60_000) add("bad", `the test driver has reported nothing for ${ago(now - Math.min(driver.receivedAt, driver.report.at))}`);
  if (lost.calls) add("bad", `${plural(lost.calls, "call")} failed in the last 15 minutes`);
  if (lost.heavy) add("bad", `${plural(lost.heavy, "call")} of the heavy load failed in the last 15 minutes`);
  if (lost.edge) add("bad", `${plural(lost.edge, "edge case")} failed in the last 15 minutes`);
  if (lost.changes) add("bad", `${plural(lost.changes, "change")} to the estate failed in the last 15 minutes`);
  for (const w of planned) if (within([w], w.gateway, now, now)) add("note", `Planned right now: ${w.what}`);
  const order: Level[] = ["bad", "warn", "note", "ok"];
  return found.sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));
}

/** What a driver of the heavy load has done since it began, at which gateway and for whose backends; its speed over the looks of the last minute. */
export function heavyOf(look: Look, before: Array<{ at: number; n: number }>) {
  const d = look.heavy;
  if (!d) return null;
  const sum = (o: Outcome) => Object.values(d.totals).reduce((n, t) => n + t[o], 0);
  const failed = sum("failed"), refused = sum("refused"), n = sum("ok") + sum("flux") + failed + refused + sum("planned");
  // It began again, or another one did.
  if (before.length && (before.at(-1)!.n > n)) before.length = 0;
  if (before.at(-1)?.at !== d.at) before.push({ at: d.at, n });
  while (before.length > 2 && before[0]!.at < d.at - 60_000) before.shift();
  const first = before[0]!;
  return { since: d.since, checked: n, failed, refused, inFlight: d.inFlight, gateway: d.addresses?.[0], places: d.places ?? {}, perSec: d.at - first.at < 4000 ? d.rps : ((n - first.n) * 1000) / (d.at - first.at) };
}

/** The backends of a host as one: how many run, and what they took and gave. The proxy in front of them would count each call twice. */
export function backendsOf(look: Look) {
  const all = look.containers.filter((c) => /-rw-(origin|servers|misfits)-/.test(c.name)), own = all.filter((c) => !c.name.includes("-rw-origin-front-"));
  const sum = (key: "perSec" | "inBps" | "outBps") => {
    const told = own.map((c) => c[key]).filter((n) => n !== null && n !== undefined);
    return told.length ? told.reduce((a, b) => a + b, 0) : null;
  };
  return { n: all.length, up: all.filter((c) => c.running).length, perSec: sum("perSec"), inBps: sum("inBps"), outBps: sum("outBps") };
}

export function verdict(found: Problem[]): { level: Level; text: string } {
  const bad = found.filter((p) => p.level === "bad"), warn = found.filter((p) => p.level === "warn");
  const first = (text: string) => text[0]!.toUpperCase() + text.slice(1);
  if (bad.length === 1) return { level: "bad", text: first(bad[0]!.text) };
  if (bad.length) return { level: "bad", text: `${bad.length} things need attention` };
  if (warn.length === 1) return { level: "warn", text: `Running, but ${warn[0]!.text}` };
  if (warn.length) return { level: "warn", text: `Running, with ${warn.length} things to look at` };
  return { level: "ok", text: "Everything runs as it should" };
}

export interface Failure { at: number; text: string }
/** A failure in parts: what was called, where, and what went wrong with it. */
export function parts(text: string, gateways: Array<{ name: string; address: string }>): { source: "call" | "edge" | "change"; what: string; gateway: string | null; problem: string } {
  const change = /^churn\/(\S+) (.*?): ([\s\S]*)$/.exec(text);
  if (change) return { source: "change", what: change[1]! + (change[2] ? ` (${change[2]})` : ""), gateway: null, problem: change[3]! };
  // A write that did not reach a backend exactly once is found there, whichever gateway had it.
  const written = /^(\S+) id=\S+: (delivered \d+ times)$/.exec(text);
  if (written) return { source: "call", what: written[1]!, gateway: null, problem: `the write was ${written[2]}, not once` };
  const call = /^(?:edge\/)?(.+?) via (\S+?)(?: id=\S+?)?: ([\s\S]*)$/.exec(text);
  if (!call) return { source: "call", what: "", gateway: null, problem: text };
  // The longest address that fits: one is the beginning of another where a host has several.
  const at = gateways.filter((g) => call[2]!.startsWith(g.address)).sort((a, b) => b.address.length - a.address.length)[0];
  return { source: text.startsWith("edge/") ? "edge" : "call", what: call[1]!, gateway: at?.name ?? call[2]!, problem: call[3]! };
}

export interface FailureGroup { source: string; what: string; example: string; gateway: string | null; problem: string; n: number; at: number; first: number }
/** The same trouble at the same gateway is one entry, however often it came. `failures` are the newest first, and so are the groups. */
export function grouped(failures: Failure[], gateways: Parameters<typeof parts>[1]): FailureGroup[] {
  const groups = new Map<string, FailureGroup>();
  for (const { at, text } of failures) {
    const { source, what, gateway, problem } = parts(text, gateways);
    // Not which API of its kind it was, nor the ids and times in the message.
    const kind = source === "change" ? what.split(" (")[0]! : what.replace(/^rw-(x-|\w*\d\w*-)*/, "").replace(/-\d+$/, "");
    const key = [source, kind, gateway, problem.replace(/[0-9a-z_-]*\d[0-9a-z_-]*/gi, "#").slice(0, 80)].join(" ");
    const group = groups.get(key);
    if (group) { group.n++; group.first = at; } else groups.set(key, { source, what: kind, example: what, gateway, problem, n: 1, at, first: at });
  }
  return [...groups.values()];
}

/** The failures a line of soak.jsonl holds, those of the changes too, in the words live.ts has for them. */
export function failuresOf(line: SoakLine): Failure[] {
  const split = (text: string) => ({ at: Date.parse(text.slice(0, 24)), text: text.slice(25) });
  return [
    ...line.failures.map(split),
    ...line.notOnce.map((text) => ({ at: Date.parse(line.at), text })),
    ...Object.entries(line.churn ?? {}).flatMap(([action, { errors }]) => errors.map(split).map(({ at, text }) => {
      const space = text.indexOf(" ");
      return { at, text: `churn/${action} ${text.slice(0, space)}: ${text.slice(space + 1)}` };
    })),
  ].filter((f) => f.at > 0 && f.text);
}

/** The next time each planned interruption comes, the soonest first. */
export function comingUp(planned: Window[], now: number): Array<{ at: number; minutes: number; gateway: string; what: string }> {
  return planned.flatMap(({ at, minutes, day, on, gateway, what }) => {
    const [hour = 0, minute = 0] = at.split(":").map(Number);
    const next = new Date(on ?? now);
    next.setUTCHours(hour, minute, 0, 0);
    if (on !== undefined) return next.getTime() + minutes * 60_000 < now ? [] : [{ at: next.getTime(), minutes, gateway, what }];
    while (next.getTime() + minutes * 60_000 < now || (day !== undefined && next.getUTCDay() !== day)) next.setUTCDate(next.getUTCDate() + 1);
    return [{ at: next.getTime(), minutes, gateway, what }];
  }).sort((a, b) => a.at - b.at);
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!);
}
