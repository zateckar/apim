/** What the soak's console decides (realworld/console/logic.ts): what is wrong now, what a failure says, what comes next. */
import { describe, expect, test } from "bun:test";
import { backendsOf, comingUp, failuresOf, grouped, heavyOf, parts, problems, verdict, type HostState, type Look, type SoakLine } from "../realworld/console/logic.ts";
import { Live, type LiveReport } from "../realworld/live.ts";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const GATEWAYS = [{ name: "dev-3", address: "https://second.test" }, { name: "dev-2", address: "https://second.test:8443/dev-2" }];

const look = (change: Partial<Look> = {}): Look => ({
  at: NOW, every: 5, error: null, app: { name: "the shop", at: NOW, status: 200, ok: true, containers: [{ name: "shop-1", running: true, started: "", restarts: 0 }] },
  host: { cpus: 2, cpuPct: 5, stealPct: 0, load: [0, 0, 0], uptimeSec: 9, memMb: 8000, memFreeMb: 6000, swapMb: 0, diskGb: 60, diskFreeGb: 7, inBps: 0, outBps: 0 },
  containers: [{ name: "apim-dev-2-1", image: "", running: true, started: "", restarts: 0, limitMb: 480, cpuLimit: 0.2, mb: 100, gateway: { ms: 1, stale: false, lastError: null, lastPollAt: null, digest: "", served: 1, rps: 1, inFlight: 0, peak: 1, streams: 0 } }],
  ...change,
});
const host = (seen: Look | null = look(), change: Partial<HostState> = {}): HostState => ({
  settings: { id: "second", where: "", role: "", report: "", gateways: [{ name: "dev-2", stage: "dev", container: "apim-dev-2-1", address: "https://second.test:8443/dev-2" }] },
  look: seen, receivedAt: NOW - 3000, clockMs: 0, error: null, ...change,
});
const driver = { report: { at: NOW - 2000 } as LiveReport, receivedAt: NOW - 1000 };
const wrong = (hosts: HostState[], planned: Parameters<typeof problems>[3] = [], lost = { calls: 0, edge: 0 }) => problems(NOW, hosts, driver, planned, lost).map((p) => `${p.level}: ${p.text}`);

describe("what is wrong now", () => {
  test("nothing, and the headline says so", () => {
    expect(wrong([host()])).toEqual([]);
    expect(verdict([]).level).toBe("ok");
  });
  test("a machine that stopped reporting is not judged by what it said last", () => {
    expect(wrong([host(look({ error: "old" }), { receivedAt: NOW - 120_000, error: "its agent has stopped" })])).toEqual(["bad: second has not reported for 2 minutes: its agent has stopped"]);
    expect(wrong([host(null)])).toEqual(["bad: second has not reported yet"]);
  });
  test("the application a gateway is a guest of comes before everything else", () => {
    const down = look({ app: { name: "the shop", at: NOW, status: null, ok: false, error: "refused", containers: [] } });
    expect(wrong([host(down)])).toEqual(["bad: the shop on second does not answer as it should (refused)"]);
  });
  test("a stopped gateway, unless its restart was planned for now", () => {
    const stopped = look({ containers: [{ ...look().containers[0]!, running: false }] });
    expect(wrong([host(stopped)])).toEqual(["bad: gateway dev-2 on second is not running"]);
    expect(wrong([host(stopped)], [{ at: "11:58", minutes: 5, gateway: "https://second.test:8443/dev-2", what: "gateway restart" }])).toEqual(["note: Planned right now: gateway restart"]);
  });
  test("a gateway that does not follow the portal, a slow clock and a tight memory limit are worth a look", () => {
    const c = look().containers[0]!;
    const found = wrong([host(look({ containers: [{ ...c, mb: 470, gateway: { ...c.gateway!, stale: true } }] }), { clockMs: -71_800 })]);
    expect(found).toEqual(["warn: gateway dev-2 on second does not follow the portal: its configuration is old", "warn: apim-dev-2-1 on second uses 470 MB of the 480 it may have", "warn: the clock of second is 72 seconds slow"]);
  });
  test("what the console sees for itself is not named by the watcher as well", () => {
    expect(wrong([host(look({ watch: { at: "", alarms: ["12 calls failed in the last 24 hours", "rw-soak is not running", "the disk is 95 % full"] } }))], [], { calls: 1, edge: 0 })).toEqual(["bad: 1 call failed in the last 15 minutes", "warn: second: the disk is 95 % full"]);
  });
  test("a stopped backend is told, and the console never says that it is not running itself", () => {
    const gone = (name: string) => ({ ...look().containers[0]!, name, running: false, gateway: null });
    expect(wrong([host(look({ containers: [look().containers[0]!, gone("apim-rw-console-1"), gone("apim-rw-origin-b-1")] }))])).toEqual(["bad: apim-rw-origin-b-1 on second is not running"]);
  });
  test("a change that failed", () => {
    expect(problems(NOW, [host()], driver, [], { calls: 0, edge: 0, changes: 2 }).map((p) => p.text)).toEqual(["2 changes to the estate failed in the last 15 minutes"]);
  });
  test("a driver of the heavy load: silent, or with calls that failed", () => {
    const heavy = (at: number | null) => host(look({ heavy: at === null ? null : { at } as LiveReport }), { settings: { ...host().settings, heavy: "rw-h" } });
    expect(wrong([heavy(NOW - 2000)])).toEqual([]);
    expect(wrong([heavy(null)])).toEqual(["bad: the heavy load on second has not reported yet"]);
    expect(wrong([heavy(NOW - 300_000)])).toEqual(["bad: the heavy load on second has reported nothing for 5 minutes"]);
    expect(problems(NOW, [heavy(NOW)], driver, [], { calls: 0, edge: 0, heavy: 3 }).map((p) => p.text)).toEqual(["3 calls of the heavy load failed in the last 15 minutes"]);
  });
  test("its speed is that of its last minute, and begins anew with it; and where it calls", () => {
    const seen: Array<{ at: number; n: number }> = [];
    const at = (sec: number, ok: number, failed = 0) => heavyOf(look({ heavy: { at: NOW + sec * 1000, since: NOW, rps: 400, inFlight: 9, addresses: ["https://second.test:8443/dev-2"], places: { "third.test": ok }, totals: { a: { ok, refused: 1, planned: 0, flux: 0, failed } } } as unknown as LiveReport }), seen)!;
    expect(at(0, 999)).toMatchObject({ checked: 1000, failed: 0, refused: 1, perSec: 400, gateway: "https://second.test:8443/dev-2", places: { "third.test": 999 } });
    expect(at(10, 3999).perSec).toBe(300);
    for (let s = 20; s <= 120; s += 10) at(s, 3999 + (s - 10) * 100, 0);
    const last = at(130, 15_999, 2);
    expect(last.failed).toBe(2);
    expect(Math.round(last.perSec)).toBe(100);
    expect(at(140, 9)).toMatchObject({ checked: 10, perSec: 400 });
    expect(heavyOf(look({ driver: { at: NOW } as LiveReport }), seen)).toBeNull();
  });
  test("a silent driver", () => {
    expect(problems(NOW, [], { report: { at: NOW - 300_000 } as LiveReport, receivedAt: NOW }, [], { calls: 0, edge: 0 })[0]!.text).toBe("the test driver has reported nothing for 5 minutes");
    expect(problems(NOW, [], { report: null, receivedAt: 0 }, [], { calls: 0, edge: 0 })[0]!.level).toBe("bad");
  });
});

describe("the backends of a machine as one", () => {
  const c = (name: string, more: Partial<Look["containers"][number]> = {}) => ({ name, image: "", running: true, started: "", restarts: 0, limitMb: null, cpuLimit: null, ...more });
  test("their calls and data are added up, and a proxy before them does not count a call twice", () => {
    const seen = look({ containers: [c("apim-gateway-1", { inBps: 900, outBps: 900 }), c("apim-rw-origin-a-1", { perSec: 2.5, inBps: 100, outBps: 300 }), c("apim-rw-origin-a-tls-1"), c("apim-rw-servers-1", { perSec: 0.5, inBps: 10, outBps: 20 }), c("apim-rw-origin-front-1", { inBps: 500, outBps: 500 })] });
    expect(backendsOf(seen)).toEqual({ n: 4, up: 4, perSec: 3, inBps: 110, outBps: 320 });
  });
  test("what none of them has told yet is unknown, not nothing", () => {
    expect(backendsOf(look({ containers: [c("apim-rw-origin-b-1", { running: false, perSec: null })] }))).toEqual({ n: 1, up: 0, perSec: null, inBps: null, outBps: null });
  });
});

describe("a failure in parts", () => {
  test("a call, an edge case, a change and a write that arrived twice", () => {
    expect(parts("rw-0161-rest-backend-mtls via https://second.test:8443/dev-2 id=L1-2: status 502, expected 200: x", GATEWAYS)).toEqual({ source: "call", what: "rw-0161-rest-backend-mtls", gateway: "dev-2", problem: "status 502, expected 200: x" });
    expect(parts("edge/burst/quota via https://second.test: refused after 39 of 40", GATEWAYS)).toEqual({ source: "edge", what: "burst/quota", gateway: "dev-3", problem: "refused after 39 of 40" });
    expect(parts("churn/version rw-a-1: POST /api → 409: no", GATEWAYS)).toEqual({ source: "change", what: "version (rw-a-1)", gateway: null, problem: "POST /api → 409: no" });
    expect(parts("rw-0181-rest-validate id=L1-3: delivered 2 times", GATEWAYS).problem).toBe("the write was delivered 2 times, not once");
  });
  test("the same trouble with another API and another id is one entry", () => {
    const text = (n: number) => `rw-01${n}-rest-jwt via https://second.test:8443/dev-2 id=L1-${n}: status 502, body={"requestId":"a${n}-b"}`;
    const [group, ...more] = grouped([{ at: 3, text: text(63) }, { at: 2, text: text(62) }, { at: 1, text: text(61) }], GATEWAYS);
    expect(more).toEqual([]);
    expect(group).toMatchObject({ what: "rest-jwt", gateway: "dev-2", n: 3, at: 3, first: 1 });
  });
  test("the driver's line and its live report tell of a change's failure in the same words", () => {
    const live = new Live();
    live.failed("churn/version rw-a-1: POST → 409");
    const line = { at: "2026-12-27T12:00:00.000Z", failures: ["2026-12-27T11:59:00.000Z rw-1 via x: y"], notOnce: [], churn: { version: { n: 1, failed: 1, skipped: 0, errors: ["2026-12-27T11:58:00.000Z rw-a-1 POST → 409"] } } } as unknown as SoakLine;
    expect(failuresOf(line)).toEqual([{ at: NOW - 60_000, text: "rw-1 via x: y" }, { at: NOW - 120_000, text: "churn/version rw-a-1: POST → 409" }]);
    expect(live.report({ run: "", rps: 1, inFlight: 0, apis: 0 }).failures[0]!.text).toBe(failuresOf(line)[1]!.text);
  });
});

test("the next interruption is today's while it lasts, and on its own day where it has one", () => {
  const next = comingUp([{ at: "11:58", minutes: 5, gateway: "a", what: "now" }, { at: "02:00", minutes: 7, gateway: "a", what: "tonight" }, { at: "03:10", minutes: 7, day: 0, gateway: "b", what: "sunday" }], NOW);
  expect(next.map((n) => [n.what, new Date(n.at).toISOString().slice(0, 16)])).toEqual([["now", "2026-12-27T11:58"], ["tonight", "2026-12-28T02:00"], ["sunday", "2027-01-03T03:10"]]);
});

test("an interruption of a date comes once, and not again when it is over", () => {
  const next = comingUp([{ at: "11:50", on: "2026-12-27", minutes: 5, gateway: "*", what: "over" }, { at: "11:58", on: "2026-12-27", minutes: 5, gateway: "*", what: "now" }], NOW);
  expect(next.map((n) => [n.what, new Date(n.at).toISOString().slice(0, 16)])).toEqual([["now", "2026-12-27T11:58"]]);
});

test("the live report counts by address, by kind and by case, and keeps the calls that just ended", () => {
  const live = new Live();
  live.called("a", Date.now() - 40, "ok", "rest-plain", "rest");
  live.called("b", Date.now() - 40, "failed", "rest-plain", "rest");
  live.called("b", Date.now() - 40, "failed", "tls/old");
  live.begins("rotate");
  const report = live.report({ run: "L1", rps: 9, inFlight: 1, apis: 3 });
  expect(report.totals.b).toEqual({ ok: 0, refused: 0, planned: 0, flux: 0, failed: 2 });
  expect(report.kinds).toEqual({ rest: { calls: 2, failed: 1 } });
  expect(report.edge).toEqual({ "tls/old": { n: 1, failed: 1 } });
  expect(report.changing?.action).toBe("rotate");
  live.changed({ action: "rotate", ok: true, reachedMs: 5 });
  expect(live.report({ run: "L1", rps: 9, inFlight: 1, apis: 3 })).toMatchObject({ changing: null, changes: [{ action: "rotate", ok: true, reachedMs: 5 }] });
});
