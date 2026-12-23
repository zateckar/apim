import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { platformUnitsFor } from "../../shared/kafka-proxy.ts";
import { activeDocument, parseOperationUnitKey } from "../../shared/policy.ts";
import { defaultOwnerMay, resolvePolicy, sameEffect, type GlobalRule } from "../../shared/policy-resolve.ts";

/**
 * Migration 45: the environment's units become global rules, and what each API stored about them
 * becomes either nothing or an exception (api-policy-controls, "Convert existing global units").
 *
 * The rule is that no API answers differently after the upgrade. Before it, an API's own value beat
 * the environment's; now the environment's wins. So a value equal in effect is dropped and inherited,
 * a different one becomes an exception holding that value, and a unit the API had switched off
 * becomes an exception that switches the rule off. Where an API's setting on one operation, or in
 * another unit, would now lose to a rule, the rule is switched off for that API and its value is kept
 * as the API's own. Every conversion is logged, because each one is a deviation somebody may want to
 * end.
 */

const KEY = "auth.subscriptionKey";
export const DEFAULT_KEY_RULE = { in: "header", name: "X-Api-Key" } as const;
const BY = "migration";
const REASON = "Kept as it was before global rules took priority";

type Json = Record<string, unknown>;

interface Pending {
  id: string;
  input: { policy?: Json; seededUnits?: string[] };
}

export function convertGlobalRules(db: Database, log: (line: string) => void = (line) => console.log(line)): void {
  const at = new Date().toISOString();
  const id = () => `rule_${randomBytes(8).toString("hex")}`;
  const environments = db
    .query<{ environment: string }, []>(
      `SELECT environment FROM target UNION SELECT environment FROM route UNION SELECT environment FROM release
       UNION SELECT environment FROM policy_entry UNION SELECT environment FROM global_policy_entry
       UNION SELECT environment FROM operation WHERE environment IS NOT NULL ORDER BY environment`,
    )
    .all()
    .map((row) => row.environment);

  for (const environment of environments) {
    const stored = new Map(
      db
        .query<{ unit_key: string; value_json: string; updated_by: string; updated_at: string }, [string]>(
          "SELECT unit_key, value_json, updated_by, updated_at FROM global_policy_entry WHERE environment = ? ORDER BY unit_key",
        )
        .all(environment)
        .map((row) => [row.unit_key, { ...row, value: JSON.parse(row.value_json) as unknown }]),
    );
    const off = (stored.get("disabled")?.value ?? []) as string[];
    const old = Object.fromEntries([...stored].map(([unit, row]) => [unit, row.value]));
    const rules: GlobalRule[] = [];
    let position = 0;
    const add = (unit: string, value: unknown, enabled: boolean, by: string, when: string) => {
      const rule: GlobalRule = { id: id(), unit, value, ownerMay: unit === KEY ? "fixed" : defaultOwnerMay(unit) };
      db.run(
        `INSERT INTO global_rule (id, environment, position, unit_key, value_json, owner_may, enabled, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [rule.id, environment, position++, unit, JSON.stringify(value), rule.ownerMay, enabled ? 1 : 0, by, when],
      );
      if (enabled) rules.push(rule);
      log(`Global rules: ${environment} ${unit} is a global rule${enabled ? "" : ", switched off"}`);
    };
    // The key first: a limit counts by the subscription the key resolves to. The backend's credential
    // last, because the gateway writes it last: it used to win over a header or query rule for the same
    // name, and the later rule wins now. By name, `cors` comes before `headers.response` for that reason.
    const place = (unit: string) => (unit === KEY ? 0 : unit === "backendAuth" ? 2 : 1);
    if (!stored.has(KEY)) add(KEY, DEFAULT_KEY_RULE, true, BY, at);
    for (const [unit, row] of [...stored].sort(([a], [b]) => place(a) - place(b))) {
      if (unit !== "disabled") add(unit, row.value, !off.includes(unit), row.updated_by, row.updated_at);
    }
    db.run("INSERT INTO global_rule_seed (environment, seeded_at) VALUES (?, ?)", [environment, at]);

    const apis = db
      .query<{ id: string; name: string; api_version: string; kind: string; kafka_topic: string | null; platform_role: string | null }, string[]>(
        `SELECT r.id, r.name, r.api_version, r.kind, r.kafka_topic, r.platform_role FROM resource r
          WHERE EXISTS (SELECT 1 FROM route t WHERE t.resource_id = r.id AND t.environment = ?)
             OR EXISTS (SELECT 1 FROM policy_entry p WHERE p.resource_id = r.id AND p.environment = ?)
             OR EXISTS (SELECT 1 FROM release l WHERE l.resource_id = r.id AND l.environment = ?)
             OR EXISTS (SELECT 1 FROM operation o WHERE o.resource_id = r.id AND o.environment = ?
                          AND o.state IN ('queued','retrying','blocked'))
          ORDER BY r.name, r.api_version`,
      )
      .all(environment, environment, environment, environment);
    for (const api of apis) convertApi(db, api, environment, rules, old, at, log);
  }
  db.exec("DROP TABLE global_policy_entry");
}

function convertApi(
  db: Database,
  api: { id: string; name: string; api_version: string; kind: string; kafka_topic: string | null; platform_role: string | null },
  environment: string,
  rules: GlobalRule[],
  old: Json,
  at: string,
  log: (line: string) => void,
): void {
  const name = `${api.name} ${api.api_version} in ${environment}`;
  const platform = platformUnitsFor(api) ?? {};
  const rows = Object.fromEntries(
    db
      .query<{ unit_key: string; value_json: string }, [string, string]>(
        "SELECT unit_key, value_json FROM policy_entry WHERE resource_id = ? AND environment = ?",
      )
      .all(api.id, environment)
      .map((row) => [row.unit_key, JSON.parse(row.value_json) as unknown]),
  );
  // A change accepted before the upgrade and not applied yet carries a whole document of its own. The
  // newest is what the API is about to run, so the exceptions are for that one.
  const pending: Pending[] = db
    .query<{ id: string; input_json: string }, [string, string]>(
      "SELECT id, input_json FROM operation WHERE resource_id = ? AND environment = ? AND state IN ('queued','retrying','blocked') ORDER BY rowid",
    )
    .all(api.id, environment)
    .map((row) => ({ id: row.id, input: JSON.parse(row.input_json) as Pending["input"] }));
  const own: Json = { ...(pending.at(-1)?.input.policy ?? rows) };
  for (const unit of Object.keys(platform)) delete own[unit];

  const before = activeDocument({ ...old, ...own, ...platform });
  // An API that named nothing itself took the environment's list, for its own units too.
  const offIn = (document: Json) => (document.disabled ?? old.disabled ?? []) as string[];
  const ownOff = offIn(own);
  const exceptions = new Map<string, { kind: "off" } | { kind: "value"; value: unknown }>();
  const applied: GlobalRule[] = [];
  for (const rule of rules) {
    if (platform[rule.unit] !== undefined) {
      applied.push(rule);
      continue;
    }
    // Before, a unit was on when either tier had it and the API had not switched it off.
    if (before[rule.unit] === undefined) exceptions.set(rule.id, { kind: "off" });
    else if (own[rule.unit] === undefined || sameEffect(rule.unit, own[rule.unit], rule.value)) applied.push(rule);
    else {
      exceptions.set(rule.id, { kind: "value", value: own[rule.unit] });
      applied.push({ ...rule, value: own[rule.unit] });
    }
  }
  // An API with a list of its own did not take the environment's, so a unit switched off there ran here.
  const revived = Object.keys(old).filter((unit) => offIn(old).includes(unit) && own[unit] === undefined && before[unit] !== undefined);
  /** What stays the API's own: not a value a rule or its exception now holds, unless it is switched off. */
  const keeps = new Map<string, unknown>(revived.filter((unit) => platform[unit] === undefined).map((unit) => [unit, old[unit]]));
  const strip = (document: Json): Json => {
    const out: Json = {};
    for (const [unit, value] of Object.entries(document)) {
      if (platform[unit] !== undefined || unit === "disabled") continue;
      if (rules.some((rule) => rule.unit === unit) && !ownOff.includes(unit)) continue;
      out[unit] = value;
    }
    for (const [unit, value] of keeps) out[unit] = value;
    // A name with no value left behind it said "switch the environment's off", which the exception says now.
    const still = offIn(document).filter((unit) => out[unit] !== undefined && !keeps.has(unit));
    if (still.length > 0) out.disabled = still;
    return out;
  };

  // The rest that would change: an operation's setting, or a unit of another type, that a rule now
  // outranks. The rule steps aside for this API, and its value becomes the API's.
  let standing = applied;
  for (let round = 0; round <= rules.length; round++) {
    const next = resolvePolicy({ platform, global: standing, own: strip(own), kind: api.kind });
    const losing = new Set(next.overruled.map((entry) => entry.rule));
    if (losing.size === 0) break;
    for (const rule of standing.filter((entry) => losing.has(entry.id))) {
      exceptions.set(rule.id, { kind: "off" });
      if (!parseOperationUnitKey(rule.unit)) keeps.set(rule.unit, rule.value);
    }
    standing = standing.filter((rule) => !losing.has(rule.id));
  }

  for (const [rule, exception] of exceptions) {
    db.run(
      `INSERT INTO global_rule_exception (rule_id, resource_id, kind, value_json, reason, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [rule, api.id, exception.kind, exception.kind === "value" ? JSON.stringify(exception.value) : null, REASON, BY, at],
    );
    const unit = rules.find((entry) => entry.id === rule)!.unit;
    log(`Global rules: ${name} has an exception from ${unit} (${exception.kind === "off" ? "switched off" : "its own value"})`);
  }

  const kept = strip(rows);
  for (const [unit, value] of Object.entries(rows)) {
    if (kept[unit] === undefined) {
      db.run("DELETE FROM policy_entry WHERE resource_id = ? AND environment = ? AND unit_key = ?", [api.id, environment, unit]);
      log(`Global rules: ${name} no longer stores its own ${unit}`);
    } else if (JSON.stringify(kept[unit]) !== JSON.stringify(value)) {
      db.run("UPDATE policy_entry SET value_json = ? WHERE resource_id = ? AND environment = ? AND unit_key = ?", [
        JSON.stringify(kept[unit]), api.id, environment, unit,
      ]);
    }
  }
  for (const [unit, value] of Object.entries(kept)) {
    if (rows[unit] !== undefined) continue;
    db.run(
      `INSERT INTO policy_entry (resource_id, environment, unit_key, value_json, origin, updated_by, updated_at)
       VALUES (?, ?, ?, ?, 'local', ?, ?)`,
      [api.id, environment, unit, JSON.stringify(value), BY, at],
    );
  }
  for (const operation of pending) {
    if (!operation.input.policy) continue;
    const policy = strip(operation.input.policy);
    db.run("UPDATE operation SET input_json = ? WHERE id = ?", [
      JSON.stringify({
        ...operation.input,
        policy,
        ...(operation.input.seededUnits ? { seededUnits: operation.input.seededUnits.filter((unit) => policy[unit] !== undefined) } : {}),
      }),
      operation.id,
    ]);
  }
}
