import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, openDb } from "../control-plane/src/db.ts";
import { effectiveDocument, exceptionsOf, resourceUnits, storedRules } from "../control-plane/src/globals.ts";
import { platformUnitsFor } from "../shared/kafka-proxy.ts";
import { activeDocument, validateDocument, type PolicyUnitKey } from "../shared/policy.ts";
import { EFFECTS } from "../shared/policy-effects.ts";
import { sameEffect } from "../shared/policy-resolve.ts";
import { KEY, limit, VALUES } from "./policy-samples.ts";

/**
 * Migration 45 turns the environment's units into global rules. Before it an API's own value beat the
 * environment's and after it the environment's wins, so the one property that matters is that **no API
 * is given another policy by the upgrade**. It is asserted over generated estates, because the cases
 * that could break it are combinations nobody would think to write down.
 */

type Json = Record<string, unknown>;
interface Case {
  environment: string;
  api: string;
  global: Json;
  own: Json;
  pending?: Json;
}

const APIS: Record<string, { kind: string; kafka_topic?: string; platform_role?: string }> = {
  rest: { kind: "rest" },
  soap: { kind: "soap" },
  topic: { kind: "rest", kafka_topic: "orders.v1" },
  proxy: { kind: "rest", platform_role: "kafka-proxy" },
};
const AT = "2026-12-01T00:00:00.000Z";

let dir: string;
let db: Database;
const log: string[] = [];

/** A small deterministic generator: a failure has to be the same failure on the next run. */
function sequence(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >> 8) % below;
  };
}

const HANDMADE: Case[] = [
  // The estate as it was: the key copied into every API, once under another spelling, and one without.
  { environment: "copies", api: "rest", global: {}, own: { "auth.subscriptionKey": { in: "header", name: "x-api-key" }, timeoutMs: 4000 } },
  { environment: "open", api: "rest", global: {}, own: { timeoutMs: 4000 } },
  { environment: "query", api: "rest", global: { "auth.subscriptionKey": KEY }, own: { "auth.subscriptionKey": { in: "query", name: "k" } } },
  { environment: "off", api: "rest", global: { "auth.subscriptionKey": KEY, rateLimit: limit(10) }, own: { disabled: ["rateLimit"] } },
  { environment: "offhere", api: "rest", global: { "auth.subscriptionKey": KEY }, own: { cors: { origins: ["*"] }, disabled: ["cors"] } },
  { environment: "alloff", api: "rest", global: { "auth.subscriptionKey": KEY, timeoutMs: 5000, disabled: ["timeoutMs"] }, own: {} },
  { environment: "operation", api: "rest", global: { "auth.subscriptionKey": KEY, timeoutMs: 5000 }, own: { 'operations["a"].timeoutMs': 60_000 } },
  { environment: "looser", api: "rest", global: { "auth.subscriptionKey": KEY, rateLimit: limit(10) }, own: { rateLimit: limit(100) } },
  { environment: "queued", api: "rest", global: { "auth.subscriptionKey": KEY }, own: { "auth.subscriptionKey": KEY }, pending: { "auth.subscriptionKey": KEY, timeoutMs: 9000 } },
  { environment: "topics", api: "topic", global: { "auth.subscriptionKey": { in: "header", name: "X-Other" } }, own: { ...platformUnitsFor({ kafka_topic: "orders.v1" }), rateLimit: limit(10) } },
  { environment: "topics", api: "proxy", global: { "auth.subscriptionKey": { in: "header", name: "X-Other" } }, own: { ...platformUnitsFor({ platform_role: "kafka-proxy" }) } },
];

function generated(count: number): Case[] {
  const next = sequence(20_261_212);
  const units = Object.keys(VALUES) as PolicyUnitKey[];
  const pick = (unit: PolicyUnitKey) => VALUES[unit][next(VALUES[unit].length)];
  const valid = (document: Json, api: string) => {
    const { disabled: _off, ...rest } = document;
    return validateDocument(rest, { kind: APIS[api]!.kind }).length === 0;
  };
  const out: Case[] = [];
  for (let i = 0; out.length < count; i++) {
    const global: Json = {};
    const own: Json = {};
    for (let n = next(6); n > 0; n--) {
      const unit = units[next(units.length)]!;
      global[unit] = pick(unit);
    }
    for (let n = next(6); n > 0; n--) {
      const unit = units[next(units.length)]!;
      // Half the time the API says something about a unit the environment has too: those are the cases.
      const shared = Object.keys(global)[next(6)] as PolicyUnitKey | undefined;
      const chosen = next(2) === 0 && shared ? shared : unit;
      own[chosen] = pick(chosen);
      if (next(4) === 0 && ["timeoutMs", "rateLimit", "quota", "cache", "rewrite"].includes(chosen)) own[`operations["a"].${chosen}`] = pick(chosen);
    }
    const names = [...new Set([...Object.keys(global), ...Object.keys(own)])];
    if (next(3) === 0 && names.length > 0) own.disabled = [names[next(names.length)]];
    if (next(6) === 0 && Object.keys(global).length > 0) global.disabled = [Object.keys(global)[next(Object.keys(global).length)]];
    const api = next(5) === 0 ? "soap" : "rest";
    if (!valid(activeDocument({ ...global, ...own }), api)) continue;
    out.push({ environment: `gen${out.length}`, api, global, own });
  }
  return out;
}

const CASES = [...HANDMADE, ...generated(600)];
function was(entry: Case): Json {
  const document = activeDocument({ ...entry.global, ...(entry.pending ?? entry.own), ...(platformUnitsFor(APIS[entry.api]!) ?? {}) }) as Json;
  // The gateway writes the backend's credential last, so a header or query rule for the same name did
  // nothing. The policy that runs now says so by leaving it out.
  const written = document.backendAuth === undefined ? [] : EFFECTS.backendAuth.split(document.backendAuth)[0]!.touches ?? [];
  for (const unit of ["headers.request", "rewrite"] as const) {
    if (document[unit] === undefined || entry.global[unit] === undefined || entry.own[unit] !== undefined || entry.own.backendAuth !== undefined) continue;
    const kept = EFFECTS[unit].split(document[unit]).filter((atom) => !atom.touches?.some((name) => written.includes(name)));
    if (kept.length > 0) document[unit] = EFFECTS[unit].join(kept);
    else delete document[unit];
  }
  return document;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "apim-global-rules-"));
  const path = join(dir, "v44.sqlite");
  copyFileSync("test/fixtures/v1-seeded.sqlite", path);
  const old = new Database(path);
  for (const step of MIGRATIONS.slice(1).filter((entry) => entry.version < 45)) {
    old.exec(`PRAGMA foreign_keys = ${step.foreignKeysOff ? "OFF" : "ON"}`);
    old.transaction(() => {
      old.exec(readFileSync(join("control-plane/migrations", step.file), "utf8"));
      old.run("INSERT INTO schema_version VALUES (?, ?)", [step.version, AT]);
    })();
  }
  const application = old.query<{ id: string }, []>("SELECT id FROM application LIMIT 1").get()!.id;
  old.transaction(() => {
    for (const [id, api] of Object.entries(APIS)) {
      old.run(
        "INSERT INTO resource (id, kind, name, application_id, kafka_topic, platform_role, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
        [id, api.kind, id, application, api.kafka_topic ?? null, api.platform_role ?? null, AT, AT],
      );
    }
    for (const entry of CASES) {
      for (const [unit, value] of Object.entries(entry.global)) {
        old.run(
          "INSERT OR IGNORE INTO global_policy_entry (environment, unit_key, value_json, updated_by, updated_at) VALUES (?,?,?,'alice',?)",
          [entry.environment, unit, JSON.stringify(value), AT],
        );
      }
      for (const [unit, value] of Object.entries(entry.own)) {
        old.run(
          "INSERT INTO policy_entry (resource_id, environment, unit_key, value_json, updated_by, updated_at) VALUES (?,?,?,?,'pavel',?)",
          [entry.api, entry.environment, unit, JSON.stringify(value), AT],
        );
      }
      // The definition is there without a policy of its own in this stage, which a route says.
      old.run("INSERT INTO route (resource_id, environment, host, base_path) VALUES (?,?,'*',?)", [
        entry.api, entry.environment, `/${entry.environment}/${entry.api}`,
      ]);
      if (entry.pending) {
        old.run(
          "INSERT INTO operation (id, application_id, actor, kind, resource_id, environment, state, input_json, created_at, updated_at, idempotency_key) VALUES (?,?,'pavel','configure',?,?,'queued',?,?,?,?)",
          [`op_${entry.environment}`, application, entry.api, entry.environment, JSON.stringify({ policy: entry.pending, seededUnits: Object.keys(entry.pending) }), AT, AT, entry.environment],
        );
      }
    }
  })();
  old.close();
  const print = console.log;
  console.log = (line: string) => log.push(line);
  try {
    db = openDb(path);
  } finally {
    console.log = print;
  }
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The policy an API is given now, or will be once the change that was waiting has applied. */
function now(entry: Case): Json {
  if (!entry.pending) return effectiveDocument(db, entry.api, entry.environment) as Json;
  const input = JSON.parse(db.query<{ input_json: string }, [string]>("SELECT input_json FROM operation WHERE id = ?").get(`op_${entry.environment}`)!.input_json);
  const before = resourceUnits(db, entry.api, entry.environment);
  db.run("DELETE FROM policy_entry WHERE resource_id = ? AND environment = ?", [entry.api, entry.environment]);
  for (const [unit, value] of Object.entries(input.policy)) {
    db.run("INSERT INTO policy_entry (resource_id, environment, unit_key, value_json, updated_by, updated_at) VALUES (?,?,?,?,'pavel',?)", [entry.api, entry.environment, unit, JSON.stringify(value), AT]);
  }
  expect(before.has("auth.subscriptionKey")).toBe(false);
  return effectiveDocument(db, entry.api, entry.environment) as Json;
}
const rules = (environment: string) => storedRules(db, environment);
const ownOf = (environment: string, api = "rest") => Object.fromEntries(resourceUnits(db, api, environment));
const exceptions = (environment: string, api = "rest") =>
  exceptionsOf(db, api, environment).map(({ rule, kind, value }) => ({ unit: rules(environment).find((entry) => entry.id === rule)!.unit, kind, value }));

test("no API's policy changes", () => {
  const differs: string[] = [];
  for (const entry of CASES) {
    const [before, after] = [was(entry), now(entry)];
    for (const unit of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[unit] === undefined || after[unit] === undefined || !sameEffect(unit, before[unit], after[unit])) {
        differs.push(`${entry.environment} ${unit}: ${JSON.stringify(before[unit])} -> ${JSON.stringify(after[unit])} (global ${JSON.stringify(entry.global)}, own ${JSON.stringify(entry.own)})`);
      }
    }
  }
  expect(differs).toEqual([]);
});

describe("what each kind of row becomes", () => {
  test("every environment has its key rule first, and nothing that was a copy is left", () => {
    expect(rules("copies").map(({ unit, value, ownerMay, enabled }) => ({ unit, value, ownerMay, enabled }))).toEqual([
      { unit: "auth.subscriptionKey", value: KEY, ownerMay: "fixed", enabled: true },
    ]);
    expect(ownOf("copies")).toEqual({ timeoutMs: 4000 });
    expect(exceptions("copies")).toEqual([]);
    for (const { environment } of CASES) expect(rules(environment)[0]!.unit).toBe("auth.subscriptionKey");
  });

  test("an API that was open stays open, by an exception somebody can see", () => {
    expect(exceptions("open")).toEqual([{ unit: "auth.subscriptionKey", kind: "off", value: undefined }]);
    expect(log.join("\n")).toContain("rest v1 in open has an exception from auth.subscriptionKey (switched off)");
  });

  test("a value of its own becomes an exception, and a switched-off unit one that switches off", () => {
    expect(exceptions("query")).toEqual([{ unit: "auth.subscriptionKey", kind: "value", value: { in: "query", name: "k" } }]);
    expect(exceptions("looser")).toEqual([{ unit: "rateLimit", kind: "value", value: limit(100) }]);
    expect(exceptions("off")).toContainEqual({ unit: "rateLimit", kind: "off", value: undefined });
    expect(ownOf("off")).toEqual({});
    // Its own unit, switched off by itself, is still that.
    expect(ownOf("offhere")).toEqual({ cors: { origins: ["*"] }, disabled: ["cors"] });
    expect(rules("alloff").map((rule) => [rule.unit, rule.enabled])).toEqual([["auth.subscriptionKey", true], ["timeoutMs", false]]);
  });

  test("an operation's looser setting keeps working", () => {
    expect(exceptions("operation")).toContainEqual({ unit: "timeoutMs", kind: "off", value: undefined });
    expect(ownOf("operation")).toEqual({ timeoutMs: 5000, 'operations["a"].timeoutMs': 60_000 });
  });

  test("what the platform writes for Kafka is stored nowhere, and no exception is needed for it", () => {
    expect(ownOf("topics", "topic")).toEqual({ rateLimit: limit(10) });
    expect(ownOf("topics", "proxy")).toEqual({});
    expect([exceptions("topics", "topic"), exceptions("topics", "proxy")]).toEqual([[], []]);
  });

  test("the old table is gone and the database is sound", () => {
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'global_policy_entry'").all()).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM global_rule_seed").get()).toEqual({ n: new Set(CASES.map((entry) => entry.environment)).size + seeded() });
  });
});

/** Environments the captured v1 fixture brings of its own. */
function seeded(): number {
  const known = new Set(CASES.map((entry) => entry.environment));
  return db.query<{ environment: string }, []>("SELECT environment FROM global_rule_seed").all().filter((row) => !known.has(row.environment)).length;
}
