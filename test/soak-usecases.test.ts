/** The console's overview of what the soak tests (realworld/console/usecases.ts) against what the soak really runs. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { BOUNDS, bucketOf, GROUPS, overview, placeOf, timeFrom, type Counted } from "../realworld/console/usecases.ts";
import { CASES } from "../realworld/edge.ts";
import { PROFILES, type Credentials } from "../realworld/profiles.ts";
import "../realworld/edge-profiles.ts";

const named = GROUPS.flatMap((g) => g.cases.flatMap((c) => c.of));
const steady = PROFILES.filter((p) => !p.edgeOnly).map((p) => p.name);
const churn = readFileSync(`${import.meta.dir}/../realworld/churn.ts`, "utf8");
const actions = [...churn.matchAll(/^    async (\w+)\(\) \{$/gm)].map((m) => m[1]!);

describe("every use case is one the soak runs, and the other way round", () => {
  test("nothing that runs is missing", () => {
    expect(actions.length).toBeGreaterThan(15);
    const run = [...steady, ...CASES.map((c) => `edge/${c.name}`), ...actions.map((a) => `churn/${a}`)];
    expect(run.filter((name) => !placeOf(name) && !named.some((n) => n.startsWith(`${name}:`)))).toEqual([]);
    // The calls of a profile whose expected answer nobody names have to be somewhere too.
    expect(steady.filter((name) => !placeOf(name))).toEqual([]);
  });
  test("nothing is named that does not run, and nothing twice", () => {
    const known = new Set([...steady, ...CASES.map((c) => `edge/${c.name}`), ...actions.map((a) => `churn/${a}`)]);
    expect(named.filter((name) => !known.has(name.replace(/:\d+$/, "")))).toEqual([]);
    expect(named.filter((name, i) => named.indexOf(name) !== i)).toEqual([]);
    const titles = GROUPS.flatMap((g) => g.cases.map((c) => c.title));
    expect(titles.filter((title, i) => titles.indexOf(title) !== i)).toEqual([]);
  });
  test("an answer that is named is one the profile can be owed", () => {
    const creds = { basic: "", jwtValid: "", jwtExpired: "" } as Credentials;
    for (const name of named.filter((n) => n.includes(":"))) {
      const [profile, status] = name.split(":");
      const of = PROFILES.find((p) => p.name === profile)!;
      // Some documents are megabytes: their profile says so in the source, and is not drawn a thousand times here.
      if (/^(json|soap)-(500k|5m|20m|2k)$/.test(profile!)) { expect(["400", "502"]).toContain(status!); continue; }
      const owed = new Set<number>();
      for (let i = 0; i < 4000 && !owed.has(Number(status)); i++) for (const s of of.call(`t${i}`, creds, ["validate", "auth.basic", "preconditions", "timeoutMs"]).expect.status) owed.add(s);
      expect(`${name} ${owed.has(Number(status))}`).toBe(`${name} true`);
    }
  });
});

describe("what was counted", () => {
  const counted = (what: string, more: Partial<Counted> = {}): Counted => ({ what, n: 1, failed: 0, planned: 0, refused: 0, last: 5, lastFailed: null, ...more });
  const find = (rows: ReturnType<typeof overview>, title: string) => rows.flatMap((g) => g.cases).find((c) => c.title === title)!;
  const times = (...ms: number[]) => { const all = new Array<number>(BOUNDS.length + 1).fill(0); for (const m of ms) all[bucketOf(m)]!++; return all; };

  test("a refusal owed is apart from the calls that pass, and an answer nobody names is with its profile", () => {
    const rows = overview([counted("rest-basic", { n: 90 }), counted("rest-basic:401", { n: 10, failed: 1, lastFailed: 4 }), counted("statuses", { n: 2 }), counted("statuses:404", { n: 3 })]);
    expect(find(rows, "User name and password")).toMatchObject({ n: 90, failed: 0, lastFailed: null });
    expect(find(rows, "Wrong password")).toMatchObject({ n: 10, failed: 1, lastFailed: 4 });
    expect(find(rows, "Backend's own error")).toMatchObject({ n: 5 });
    expect(find(rows, "TLS 1.3")).toMatchObject({ n: 0, last: null, usual: null });
  });
  test("a check that waits on purpose does not make its calls look slow", () => {
    const rows = overview([counted("rest-circuit", { n: 3, times: times(10, 10, 11) }), counted("edge/burst/breaker", { times: times(6000) })]);
    expect(find(rows, "Circuit breaker").n).toBe(4);
    expect(find(rows, "Circuit breaker").slow!).toBeLessThan(20);
  });
  test("a change has its own time", () => {
    expect(find(overview([counted("churn/rotate", { mean: 6000, worst: 14_000 })]), "Subscription key replaced")).toMatchObject({ of: "change", usual: 6000, slow: 14_000 });
  });
  test("times are read off the buckets within half an octave", () => {
    const all = times(...Array.from({ length: 1000 }, (_, i) => i + 1));
    expect(Math.abs(timeFrom(all, 50)! - 500)).toBeLessThan(25);
    expect(Math.abs(timeFrom(all, 95)! - 950)).toBeLessThan(60);
    expect(timeFrom(times(9_999_999), 50)).toBeGreaterThan(300_000);
    expect(timeFrom([], 50)).toBeNull();
  });
});
