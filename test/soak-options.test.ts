/** The soak's table of policy options (realworld/options.ts) against the policies there are, and against what the portal takes. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CASES } from "../realworld/edge.ts";
import { check } from "../realworld/load.ts";
import { anyOptions, apart, callOf, compatible, ELSEWHERE, KAFKA_SETS, keyValue, optionOf, OPTIONS, optionsIn, pairOf, placeIn, policyOf, POSSIBLE, SETS, UNTESTED } from "../realworld/options.ts";
import { EDGE_PLAN } from "../realworld/edge-profiles.ts";
import { PROFILES, type Credentials } from "../realworld/profiles.ts";
import { validateDocument, validateUnit } from "../shared/policy.ts";
import { MISFITS, serveMisfits, SERVERS, SPEAKERS } from "../realworld/servers.ts";

const creds: Credentials = { basic: btoa("rw-user:x"), jwtValid: "valid", jwtExpired: "expired", tokens: { readOnly: "read", otherAudience: "other" } };
const key = { in: "header", name: "x-api-key" };
const document = (ids: string[]) => ({ "auth.subscriptionKey": keyValue(ids) ?? key, ...policyOf(ids) });
const problems = (ids: string[]) => {
  const doc = document(ids);
  return [...Object.entries(doc).flatMap(([unit, value]) => validateUnit(unit, value)), ...validateDocument(doc, { kind: optionOf(ids[0]!).api?.kind ?? "rest" })].map((problem) => `${ids.join(" ")}: ${problem}`);
};

describe("every policy with every option it has", () => {
  // Read from the types, so a new field or a new value fails here until something runs it.
  const source = readFileSync(`${import.meta.dir}/../shared/policy.ts`, "utf8").replaceAll("\r\n", "\n").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "").replace(/Record<string, \{[^}]*\}>/g, "object");
  const shapes = new Map<string, string>();
  for (const [, name, body] of source.matchAll(/export interface (\w+) \{\n([\s\S]*?)\n\}/g)) shapes.set(name!, body!);
  for (const [, name, body] of source.matchAll(/export type (\w+) =([\s\S]*?);\n(?=\n|export)/g)) shapes.set(name!, body!);
  const wanted = new Set<string>();
  /** Adds `at.field` for each field of a shape, and `at.field=value` for each value of a list of strings. */
  const walk = (body: string, at: string) => {
    if (!body.includes(":")) for (const [name] of body.matchAll(/\b[A-Z]\w+\b/g)) if (shapes.has(name)) walk(shapes.get(name)!, at);
    for (const [, field, , inner] of body.matchAll(/(\w+)(\??): (\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}|[^;\n]+)/g)) {
      const path = `${at}.${field}`;
      wanted.add(path);
      if (inner!.startsWith("{")) { walk(inner!.slice(1, -1), path); continue; }
      const named = [...inner!.matchAll(/\b([A-Z]\w+)\b/g)].map((m) => m[1]!).filter((name) => shapes.has(name));
      for (const name of named) walk(shapes.get(name)!, path);
      for (const text of [inner!, ...named.map((name) => shapes.get(name)!).filter((shape) => !shape.includes(":"))]) for (const [, value] of text.matchAll(/"([^"]+)"/g)) wanted.add(`${path}=${value}`);
      if (inner!.trim() === "boolean") for (const value of ["true", "false"]) wanted.add(`${path}=${value}`);
    }
  };
  const units = [...shapes.get("PolicyDocument")!.matchAll(/^\s+"?([\w.]+)"?\?: (\w+);/gm)].map((m) => [m[1]!, m[2]!] as const);
  for (const [unit, shape] of units) { wanted.add(unit); if (shapes.has(shape)) walk(shapes.get(shape)!, unit); }

  const run = new Set<string>();
  const note = (value: unknown, at: string) => {
    if (Array.isArray(value)) { for (const one of value) note(one, at); return; }
    run.add(at);
    if (typeof value === "object" && value) for (const [field, one] of Object.entries(value)) note(one, `${at}.${field}`);
    else run.add(`${at}=${value}`);
  };
  for (const option of OPTIONS) { note(option.value, placeIn(option)); for (const [unit, value] of Object.entries(option.also ?? {})) note(value, unit); }

  test("the types were read", () => {
    expect(units.length).toBe(24);
    for (const known of ["backendAuth.type=oauth2-client-credentials", "preconditions.requireHeader.pattern", "validate.always.json.duplicateKeys=reject", "validate.request=warning", "cache.downstream=none", "retries.on=connect"]) expect(wanted).toContain(known);
  });
  test("is run, or said to be elsewhere, or said not to be run", () => {
    /** What a value of true or false says when it is what holds without it. */
    const usual = [/\.forwardCredentials=false$/, /^preconditions\..*\.present$/, /^validate\.(headers|body)=true$/, /^validate\.always\.json\.duplicateKeys=reject$/, /^passthrough\.(sse|websocket)=false$/, /^cache\.mustRevalidate=false$/, /^cors\.credentials=false$/, /^auth\.mtls\.acknowledgeCnOnly=false$/, /^rewrite\.stripBasePath=false$/, /^transform\.response=none$/];
    const elsewhere = (name: string) => Object.keys({ ...ELSEWHERE, ...UNTESTED }).some((other) => name === other || name.startsWith(`${other}.`) || name.startsWith(`${other}=`));
    expect([...wanted].filter((name) => !run.has(name) && !elsewhere(name) && !usual.some((u) => u.test(name)))).toEqual([]);
    const names = new Set([...CASES.map((c) => `edge/${c.name}`), ...PROFILES.map((p) => p.name), "churn/refused"]);
    expect(Object.values(ELSEWHERE).filter((name) => !names.has(name))).toEqual([]);
  });
  test("the two that are not usual are run by the estate itself", () => {
    // A path passed on whole is rest-nostrip's.
    expect(JSON.stringify(PROFILES.find((p) => p.name === "rest-nostrip")!.policy({ environment: "dev", clientCertId: "" }))).toContain('"stripBasePath":false');
  });
});

describe("options together", () => {
  test("each pair that can stand together does, somewhere", () => {
    const held = new Set([...SETS, ...KAFKA_SETS].flatMap((set) => set.flatMap((a, i) => set.slice(i + 1).map((b) => pairOf(a, b)))));
    expect([...POSSIBLE].filter((pair) => !held.has(pair))).toEqual([]);
    expect(compatible(OPTIONS.filter((o) => !o.alone)).size).toBeGreaterThan(3000);
    expect(Math.max(SETS.length, OPTIONS.length)).toBeLessThan(100);
  });
  test("the portal takes every one of them, and every random set", () => {
    const drawn = Array.from({ length: 300 }, (_, i) => anyOptions(4 + (i % 12)));
    expect([...OPTIONS.map((o) => [o.id]), ...SETS, ...KAFKA_SETS, ...drawn].flatMap(problems)).toEqual([]);
    expect(drawn.every((set) => set.includes("headers.response") && set.every((a) => set.every((b) => !apart(optionOf(a), optionOf(b)))))).toBeTrue();
  });
  test("what is kept apart for the portal's sake, the portal refuses", () => {
    for (const [a, b] of [["passthrough", "cache"], ["passthrough", "validate"], ["passthrough", "transform"], ["auth.basic", "auth.introspection"], ["auth.basic", "auth.jwt:authorization"], ["auth.subscriptionKey:bearer", "auth.basic"]] as const) {
      expect(apart(optionOf(a), optionOf(b))).toBeTrue();
      expect(problems([a, b]).length).toBeGreaterThan(0);
    }
  });
  test("a set is told from what the portal says of it", () => {
    for (const set of [...SETS, anyOptions(9)]) {
      const units = Object.entries(document(set)).map(([unitKey, value]) => ({ unitKey, value }));
      expect(optionsIn(units)).toEqual(expect.arrayContaining(set.filter((id) => !id.startsWith("auth.subscriptionKey"))));
    }
    expect(optionsIn([{ unitKey: "headers.response", value: { set: { "x-rw-combo": "yes", "x-rw-transport": "hidden", "x-rw-mix": "m" } } }])).toEqual(["headers.response"]);
    expect(optionsIn([{ unitKey: "headers.response", value: { set: { "x-rw-combo": "yes", "x-rw-mix": "m" } } }])).toBeUndefined();
    expect(optionsIn([{ unitKey: "timeoutMs", value: 7 }])).toBeUndefined();
  });
});

describe("what a call is owed", () => {
  const calls = (ids: string[], n = 400) => Array.from({ length: n }, (_, i) => callOf(`t${i}`, creds, ids));
  test("every option is called as itself, with what passes and what it refuses", () => {
    for (const option of OPTIONS) {
      const made = calls([option.id]);
      expect(new Set(made.map((c) => c.as))).toEqual(new Set([`policy/${option.id}`]));
      const owed = new Set(made.map((c) => c.expect.status[0]!));
      const listed = typeof option.calls === "function" ? option.calls(creds) : option.calls ?? [];
      for (const { status } of listed) expect(`${option.id} ${[...owed].includes(status)}`).toBe(`${option.id} true`);
    }
  });
  test("a set knows which gateway cannot see a certificate, and when nothing may be kept", () => {
    const call = calls(["auth.mtls", "timeoutMs"]).find((c) => c.expect.seen);
    expect(call!).toMatchObject({ certificate: "consumer-client", without: { status: [401] } });
    expect(calls(["cache", "auth.basic"]).find((c) => c.expect.seen)!.expect.headers!["x-cache"]).toBeNull();
    expect(calls(["cache", "ipAllow"]).some((c) => c.again?.expect.headers?.["x-cache"] === "hit")).toBeTrue();
  });
  test("the answer is held to what the backend was sent", async () => {
    const expected = { status: [200], headers: { "x-gone": null }, seen: { path: "/mirror", headers: { "x-rw-set-gone": null, "x-rw-set-combo": "yes" }, query: { q: "one", old: null } } };
    const told = (headers: Record<string, string>, path = "/mirror?q=one") => JSON.stringify({ path, headers });
    const answer = (headers = {}) => new Response(null, { headers });
    expect(check(expected, answer(), told({ "x-rw-set-combo": "yes" }), 0)).toBeNull();
    expect(check(expected, answer({ "x-gone": "1" }), told({ "x-rw-set-combo": "yes" }), 0)).toContain("x-gone");
    expect(check(expected, answer(), told({ "x-rw-set-combo": "yes", "x-rw-set-gone": "1" }), 0)).toContain("x-rw-set-gone");
    expect(check(expected, answer(), told({}), 0)).toContain("x-rw-set-combo");
    expect(check(expected, answer(), told({ "x-rw-set-combo": "yes" }, "/mirror?q=one&old=1"), 0)).toContain("?old");
    expect(check(expected, answer(), told({ "x-rw-set-combo": "yes" }, "/other?q=one"), 0)).toContain("/other");
    expect(check(expected, answer(), "nothing", 0)).toContain("did not say");
  });
  test("every API of the plan has a place of its own", () => {
    for (const of of [EDGE_PLAN.map((i) => i.index), EDGE_PLAN.map((i) => i.name)] as unknown[][]) expect(new Set(of).size).toBe(of.length);
  });
});

describe("where the backends are", () => {
  // The peers are read when the module loads, so another process has them.
  const run = (code: string, peers = "https://one:8443/origins,https://two:8443/origins,https://three:8443/origins", own = "1", more: Record<string, string> = {}) => {
    const { stdout, stderr } = Bun.spawnSync([process.execPath, "-e", code], { cwd: `${import.meta.dir}/..`, env: { ...process.env, RW_ORIGIN_PEERS: peers, RW_ORIGIN_OWN: own, ...more } });
    if (!stdout.length) throw new Error(stderr.toString());
    return JSON.parse(stdout.toString());
  };
  test("half on the first machine, the rest by turns on the others and beside the gateway; heavy documents on no guest's", () => {
    const { plain, heavy, home, moved } = run(`
      import { placed, placeOf, PROFILES } from "./realworld/profiles.ts";
      const of = (name) => PROFILES.find((p) => p.name === name), tally = (p) => { const n = {}; for (let i = 0; i < 1000; i++) { const at = placeOf("rw-" + i, p) ?? "beside"; n[at] = (n[at] ?? 0) + 1; } return n; };
      const pools = Array.from({ length: 200 }, (_, i) => placed("rw-" + i, of("rest-breaker-pool"), of("rest-breaker-pool").binding({})).pool.map((m) => m.url));
      console.log(JSON.stringify({ plain: tally(of("rest-plain")), heavy: tally(of("json-500k")), home: tally(of("rest-reset")), moved: pools }));`);
    expect(Object.keys(plain).sort()).toEqual(["beside", "one", "three", "two"]);
    expect(plain.one).toBeGreaterThan(plain.two + plain.three - 120);
    expect(Object.keys(heavy).sort()).toEqual(["beside", "one"]);
    expect(home).toEqual({ beside: 1000 });
    for (const [a, b] of moved as string[][]) {
      expect(new URL(a!).host).not.toBe(new URL(b!).host);
      expect(a).toMatch(/^(https:\/\/\w+:8443\/origins\/a|http:\/\/rw-origin-a:19083)\/switch$/);
      expect(b).toMatch(/^(https:\/\/\w+:8443\/origins\/b|http:\/\/rw-origin-b:19083)\/switch$/);
    }
  });
  test("two machines of our own carry most of it, and all the heavy documents", () => {
    const { plain, heavy, timed, pools, audits } = run(`
      import { placed, placeOf, PROFILES } from "./realworld/profiles.ts";
      import { ORIGIN_AUDITS } from "./realworld/wire.ts";
      const of = (name) => PROFILES.find((p) => p.name === name), tally = (p) => { const n = {}; for (let i = 0; i < 1400; i++) { const at = placeOf("rw-" + i, p) ?? "beside"; n[at] = (n[at] ?? 0) + 1; } return n; };
      const pools = Array.from({ length: 200 }, (_, i) => placed("rw-" + i, of("rest-breaker-pool"), of("rest-breaker-pool").binding({})).pool.map((m) => new URL(m.url).host));
      console.log(JSON.stringify({ plain: tally(of("rest-plain")), heavy: tally(of("json-500k")), timed: tally(of("rest-timeout")), pools, audits: ORIGIN_AUDITS }));`,
      "https://one:8443/origins,https://192.0.2.7:9443/origins,https://two:8443/origins,https://three:8443/origins", "2");
    expect(Object.keys(plain).sort()).toEqual(["192.0.2.7", "beside", "one", "three", "two"]);
    for (const own of ["one", "192.0.2.7"]) for (const guest of ["two", "three"]) expect(plain[own]).toBeGreaterThan(plain[guest] * 1.5);
    expect(Object.keys(heavy).sort()).toEqual(["192.0.2.7", "beside", "one"]);
    // A guest's backend may be late by more than the time this one is judged by.
    expect(Object.keys(timed).sort()).toEqual(["192.0.2.7", "beside", "one"]);
    for (const [a, b] of pools as string[][]) expect(a).not.toBe(b);
    expect(audits).toHaveLength(5);
  });
  test("a machine named twice takes twice as much, and its servers are counted once", () => {
    const { plain, pools, hosts } = run(`
      import { placed, placeOf, PROFILES } from "./realworld/profiles.ts";
      import { HOSTS } from "./realworld/servers.ts";
      const of = (name) => PROFILES.find((p) => p.name === name), tally = (p) => { const n = {}; for (let i = 0; i < 2200; i++) { const at = placeOf("rw-" + i, p) ?? "beside"; n[at] = (n[at] ?? 0) + 1; } return n; };
      const pools = Array.from({ length: 200 }, (_, i) => placed("rw-" + i, of("rest-breaker-pool"), of("rest-breaker-pool").binding({})).pool.map((m) => new URL(m.url).host));
      console.log(JSON.stringify({ plain: tally(of("rest-plain")), pools, hosts: HOSTS }));`,
      "https://one:8443/origins,https://192.0.2.7:9443/origins,https://one:8443/origins,https://four:8443/origins,https://two:8443/origins,https://three:8443/origins", "4");
    expect(plain.one).toBeGreaterThan(plain.four * 1.5);
    expect(hosts).toEqual(["one", "192.0.2.7", "four", "two", "three"]);
    for (const [a, b] of pools as string[][]) expect(a).not.toBe(b);
  });
  test("all of them on other machines, and the heavy documents with the one that is named", () => {
    const { plain, large, pools, second } = run(`
      import { isLarge, placed, placeOf, PROFILES } from "./realworld/profiles.ts";
      const of = (name) => PROFILES.find((p) => p.name === name), tally = (p) => { const n = {}; for (let i = 0; i < 1200; i++) { const at = placeOf("rw-" + i, p) ?? "beside"; n[at] = (n[at] ?? 0) + 1; } return n; };
      const pools = Array.from({ length: 200 }, (_, i) => placed("rw-" + i, of("rest-breaker-pool"), of("rest-breaker-pool").binding({})).pool.map((m) => new URL(m.url).host));
      const large = Object.fromEntries(PROFILES.filter((p) => isLarge(p.name)).map((p) => [p.name, tally(p)]));
      console.log(JSON.stringify({ plain: tally(of("rest-plain")), large, pools, second: placed("rw-1", of("soap-500k"), of("soap-500k").binding({})) }));`,
      "https://one:8443/origins,https://two:8443/origins,https://192.0.2.7:9443/origins,https://two:8443/origins,https://one:8443/origins,https://three:8443/origins", "5", { RW_ORIGIN_AWAY: "1", RW_BULK_PEERS: "https://one:8443/origins" });
    expect(Object.keys(plain).sort()).toEqual(["192.0.2.7", "one", "three", "two"]);
    expect(plain.one).toBeGreaterThan(plain.three * 1.5);
    expect(Object.keys(large).sort()).toEqual(["json-2k", "json-500k", "json-5m", "soap-20m", "soap-500k", "soap-5m"]);
    for (const at of Object.values(large)) expect(at).toEqual({ one: 1200 });
    expect(second).toEqual({ urls: ["https://one:8443/origins/bulk/soap"] });
    for (const [a, b] of pools as string[][]) expect(a).not.toBe(b);
  });
  test("without another machine nothing moves", () => {
    expect(run(`import { placed, PROFILES } from "./realworld/profiles.ts"; const p = PROFILES[0]; console.log(JSON.stringify([placed("rw-1", p, p.binding({})), p.binding({})]));`, "")).toEqual([{ urls: ["http://rw-origin-a:19083"] }, { urls: ["http://rw-origin-a:19083"] }]);
  });
});

describe("the servers that speak in their own way", () => {
  test("each API calls ones that exist, and each server is called", () => {
    const known = new Set([...Object.keys(SPEAKERS), ...Object.keys(MISFITS)]);
    const called = new Set(SERVERS.flatMap((s) => s.to));
    expect([...called].filter((name) => !known.has(name) && !/^(https?:\/\/|:)/.test(name))).toEqual([]);
    expect([...known].filter((name) => !called.has(name))).toEqual([]);
    const ports = [...Object.values(SPEAKERS), ...Object.values(MISFITS)].map((s) => s.port);
    expect(new Set(ports).size).toBe(ports.length);
    // What compose-estate.sh publishes.
    expect([Math.max(...Object.values(SPEAKERS).map((s) => s.port)), Math.max(...Object.values(MISFITS).map((s) => s.port))]).toEqual([20039, 20115]);
    expect(new Set(SERVERS.map((s) => s.id)).size).toBe(SERVERS.length);
  });
  test("every certificate that is served is made", () => {
    const made = readFileSync(`${import.meta.dir}/../realworld/pki-servers.sh`, "utf8");
    for (const { cert = "ec" } of Object.values(SPEAKERS)) if (cert) expect(made).toMatch(new RegExp(`^\\s*(issue ${cert} |.*-out ${cert}\\.pem|.*>${cert}\\.pem)`, "m"));
  });
  test("the misfits do as they say", async () => {
    const ports = Object.fromEntries(Object.entries(MISFITS).map(([name, m]) => [name, m.port]));
    serveMisfits();
    const ask = (name: string, ms = 1500) => fetch(`http://127.0.0.1:${ports[name]}/tls`, { headers: { "x-rw-id": "me" }, signal: AbortSignal.timeout(ms) }).then(async (r) => `${r.status} ${await r.text()}`).catch((error) => (error as Error).name === "TimeoutError" ? "late" : "broken");
    const said = '200 {"id":1,"title":"me","rows":[]}';
    const answers = Object.fromEntries(await Promise.all(Object.keys(MISFITS).filter((name) => name !== "restarts").map(async (name) => [name, await ask(name)])));
    expect(answers).toEqual({
      silent: "late", "slow-start": said, "endless-headers": "late", "slow-body": said, "endless-body": "late", stalls: "late", "hangs-up": "broken", resets: "broken", "resets-midway": "broken", http10: said,
      "http2-only": "broken", "another-protocol": "broken", busy: '503 {"error":"busy"}', throttles: '429 {"error":"too many"}',
    });
  });
});
