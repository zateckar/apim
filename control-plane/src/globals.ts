import { readIndex, type StoredText } from "./revision-source.ts";
import { platformUnitsFor } from "../../shared/kafka-proxy.ts";
import { AUTH_UNITS, operationsFromIndex, UNIT_CATALOGUE, type PolicyDocument, type PolicyOperation } from "../../shared/policy.ts";
import { resolvePolicy, type GlobalRule, type OwnerMay, type ResolvedPolicy } from "../../shared/policy-resolve.ts";
import type { DB } from "./db.ts";
import { DEFAULT_KEY_RULE } from "./migrate-global-rules.ts";

/**
 * The global rules of an environment, the exceptions to them, and the policy each API ends up with
 * (api-policy-controls, "Resolve policy rules by level, then by order").
 *
 * How the levels combine is `shared/policy-resolve.ts`'s to say. This module only reads what each
 * level holds, so a save, a promotion, a screen and the configuration build ask one function about
 * one API and get the document its gateway is given.
 */

export interface StoredRule extends GlobalRule {
  enabled: boolean;
  updatedBy: string;
  updatedAt: string;
}

export interface RuleException {
  rule: string;
  resourceId: string;
  /** `off`: the rule does not apply to this API. `value`: it applies with this value instead. */
  kind: "off" | "value";
  value?: unknown;
  reason: string;
  createdBy: string;
  createdAt: string;
}

/** What the levels need to know about an API. `id` is null for one that is being published. */
export interface ApiIdentity {
  id: string | null;
  kind: string;
  kafka_topic?: string | null;
  platform_role?: string | null;
}

/** An environment's rules in the administrator's order, the switched-off ones included. */
export function storedRules(db: DB, environment: string): StoredRule[] {
  return db
    .query<
      { id: string; unit_key: string; value_json: string; owner_may: string; enabled: number; updated_by: string; updated_at: string },
      [string]
    >(
      `SELECT id, unit_key, value_json, owner_may, enabled, updated_by, updated_at
         FROM global_rule WHERE environment = ? ORDER BY position, id`,
    )
    .all(environment)
    .map((row) => ({
      id: row.id,
      unit: row.unit_key,
      value: JSON.parse(row.value_json) as unknown,
      ownerMay: row.owner_may as OwnerMay,
      enabled: row.enabled === 1,
      updatedBy: row.updated_by,
      updatedAt: row.updated_at,
    }));
}

type ExceptionRow = {
  rule_id: string; resource_id: string; kind: string; value_json: string | null; reason: string; created_by: string; created_at: string;
};
const EXCEPTION_COLUMNS = "e.rule_id, e.resource_id, e.kind, e.value_json, e.reason, e.created_by, e.created_at";
const toException = (row: ExceptionRow): RuleException => ({
  rule: row.rule_id,
  resourceId: row.resource_id,
  kind: row.kind as RuleException["kind"],
  ...(row.value_json === null ? {} : { value: JSON.parse(row.value_json) as unknown }),
  reason: row.reason,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

/** Every exception to an environment's rules, by the API it is for. */
export function exceptionsIn(db: DB, environment: string): Map<string, RuleException[]> {
  const out = new Map<string, RuleException[]>();
  for (const row of db
    .query<ExceptionRow, [string]>(
      `SELECT ${EXCEPTION_COLUMNS} FROM global_rule_exception e JOIN global_rule g ON g.id = e.rule_id WHERE g.environment = ?`,
    )
    .all(environment)) {
    const held = out.get(row.resource_id);
    if (held) held.push(toException(row));
    else out.set(row.resource_id, [toException(row)]);
  }
  return out;
}

export function exceptionsOf(db: DB, resourceId: string, environment: string): RuleException[] {
  return db
    .query<ExceptionRow, [string, string]>(
      `SELECT ${EXCEPTION_COLUMNS} FROM global_rule_exception e JOIN global_rule g ON g.id = e.rule_id
        WHERE e.resource_id = ? AND g.environment = ?`,
    )
    .all(resourceId, environment)
    .map(toException);
}

/** The rules as one API meets them: the switched-off ones gone, its exceptions applied. */
export function withExceptions(rules: StoredRule[], exceptions: RuleException[]): GlobalRule[] {
  const by = new Map(exceptions.map((entry) => [entry.rule, entry]));
  return rules
    .filter((rule) => rule.enabled && by.get(rule.id)?.kind !== "off")
    .map(({ id, unit, value, ownerMay }) => {
      const exception = by.get(id);
      return { id, unit, value: exception?.kind === "value" ? exception.value : value, ownerMay };
    });
}

export function globalRulesFor(db: DB, resourceId: string | null, environment: string): GlobalRule[] {
  const rules = storedRules(db, environment);
  return withExceptions(rules, resourceId === null ? [] : exceptionsOf(db, resourceId, environment));
}

/** The units an API stores about itself, as its owner wrote them. */
export function resourceUnits(db: DB, resourceId: string, environment: string): Map<string, unknown> {
  const rows = db
    .query<{ unit_key: string; value_json: string }, [string, string]>(
      "SELECT unit_key, value_json FROM policy_entry WHERE resource_id = ? AND environment = ? ORDER BY unit_key",
    )
    .all(resourceId, environment);
  return new Map(rows.map((row) => [row.unit_key, JSON.parse(row.value_json)]));
}

/** The operations of the definition an API serves in a stage, or of its newest one where it serves none. */
function operationsServed(db: DB, resourceId: string, environment: string): PolicyOperation[] {
  const row = db
    .query<{ index_json: StoredText | null }, [string, string, string]>(
      `SELECT index_json FROM revision WHERE id = COALESCE(
         (SELECT revision_id FROM release WHERE resource_id = ? AND environment = ? AND state = 'converged'),
         (SELECT id FROM revision WHERE resource_id = ? ORDER BY rev DESC LIMIT 1))`,
    )
    .get(resourceId, environment, resourceId);
  return operationsFromIndex(readIndex(row?.index_json ?? null));
}

export interface ResolveInput {
  own: Record<string, unknown>;
  /** Left out, they are read when something in the policy depends on them. */
  operations?: PolicyOperation[];
  rules?: GlobalRule[];
}

/** One API's policy in one environment, for whatever units of its own the caller is asking about. */
export function resolveApi(db: DB, api: ApiIdentity, environment: string, input: ResolveInput): ResolvedPolicy {
  const global = input.rules ?? globalRulesFor(db, api.id, environment);
  // Only `kafkaProduce` is checked against an API's operations, and an index is tens of kilobytes.
  const operations =
    input.operations ??
    (api.id !== null && (input.own.kafkaProduce !== undefined || global.some((rule) => rule.unit === "kafkaProduce"))
      ? operationsServed(db, api.id, environment)
      : undefined);
  return resolvePolicy({ platform: platformUnitsFor(api), global, own: input.own, kind: api.kind, operations });
}

function identityOf(db: DB, resourceId: string): ApiIdentity {
  return (
    db
      .query<ApiIdentity, [string]>("SELECT id, kind, kafka_topic, platform_role FROM resource WHERE id = ?")
      .get(resourceId) ?? { id: resourceId, kind: "rest" }
  );
}

/** The policy an API runs as it is stored, with where each part of it came from. */
export function resolvedFor(db: DB, resourceId: string, environment: string): ResolvedPolicy {
  return resolveApi(db, identityOf(db, resourceId), environment, {
    own: Object.fromEntries(resourceUnits(db, resourceId, environment)),
  });
}

/** The document the gateway is given. */
export function effectiveDocument(db: DB, resourceId: string, environment: string): PolicyDocument {
  return resolvedFor(db, resourceId, environment).document;
}

/** Whether a document asks a caller who they are. */
export const isOpen = (document: Record<string, unknown>) => !AUTH_UNITS.some((unit) => document[unit] !== undefined);

/** What a rule of this type is called on the screens, for a message that has to name one. */
export function unitTitle(unit: string): string {
  return UNIT_CATALOGUE.find((entry) => entry.key === unit)?.title ?? unit;
}

export interface ResolvedApi {
  id: string;
  name: string;
  api_version: string;
  kind: string;
  application_id: string;
  kafka_topic: string | null;
  platform_role: string | null;
  own: Record<string, unknown>;
  policy: ResolvedPolicy;
}

/**
 * Every API in an environment with the policy it would run under `rules` and `exceptions` — what a
 * change to a global rule reaches. Reads the environment once rather than once per API.
 */
export function resolveEnvironment(
  db: DB,
  environment: string,
  rules: StoredRule[],
  exceptions: Map<string, RuleException[]>,
): ResolvedApi[] {
  const own = new Map<string, Record<string, unknown>>();
  for (const row of db
    .query<{ resource_id: string; unit_key: string; value_json: string }, [string]>(
      "SELECT resource_id, unit_key, value_json FROM policy_entry WHERE environment = ? ORDER BY resource_id, unit_key",
    )
    .all(environment)) {
    const units = own.get(row.resource_id) ?? {};
    units[row.unit_key] = JSON.parse(row.value_json);
    own.set(row.resource_id, units);
  }
  return resourcesInEnvironment(db, environment).map((resource) => {
    const units = own.get(resource.id) ?? {};
    return {
      ...resource,
      own: units,
      policy: resolveApi(db, resource, environment, {
        own: units,
        rules: withExceptions(rules, exceptions.get(resource.id) ?? []),
      }),
    };
  });
}

/** What the governance rules ask of one API's policy, without keeping the document itself. */
export interface PolicyFacts {
  open: boolean;
  uncapped: boolean;
  /** `validate.request`, where the policy that runs sets it to something that does not reject. */
  downgraded: { request: string; response?: string; reason?: string; rule: string | null } | null;
  /** How many of the API's own settings a global rule outranks, by rule. */
  overruled: Map<string, number>;
  skipped: ResolvedPolicy["skipped"];
  cnOnly: boolean;
}

const factsKept = new WeakMap<DB, Map<string, { version: string; facts: Map<string, PolicyFacts> }>>();

/**
 * The facts for every API in an environment, by resource. The dashboard, the attention rules and the
 * governance lists read these rather than the stored rows: a unit an API stores may be overruled, and
 * one it does not store may come from a global rule. Kept until the configuration's epoch moves, which
 * every table read here moves by a trigger.
 */
export function policyFacts(db: DB, environment: string): Map<string, PolicyFacts> {
  const at = db
    .query<{ epoch: number; local: number }, [string]>(
      `SELECT g.epoch, coalesce(l.epoch, 0) local FROM gateway_config_epoch g
         LEFT JOIN gateway_local_epoch l ON l.environment = ? WHERE singleton = 1`,
    )
    .get(environment)!;
  const version = `${at.epoch}:${at.local}`;
  let kept = factsKept.get(db);
  if (!kept) factsKept.set(db, (kept = new Map()));
  const held = kept.get(environment);
  // Inside a transaction that may still roll back, an epoch can be used again for something else.
  if (held?.version === version && !db.inTransaction) return held.facts;

  const facts = new Map<string, PolicyFacts>();
  for (const api of resolveEnvironment(db, environment, storedRules(db, environment), exceptionsIn(db, environment))) {
    const { document, parts, overruled, skipped } = api.policy;
    const { validate } = document;
    const mtls = document["auth.mtls"];
    const counts = new Map<string, number>();
    for (const entry of overruled) counts.set(entry.rule, (counts.get(entry.rule) ?? 0) + 1);
    facts.set(api.id, {
      open: isOpen(document),
      uncapped: document.concurrency === undefined,
      downgraded:
        validate?.request !== undefined && validate.request !== "blocking"
          ? {
              request: validate.request,
              response: validate.response,
              reason: validate.downgradeReason,
              rule: parts.find((part) => part.unit === "validate" && !part.api)?.rules[0] ?? null,
            }
          : null,
      overruled: counts,
      skipped,
      cnOnly: mtls?.acknowledgeCnOnly === true,
    });
  }
  if (!db.inTransaction) kept.set(environment, { version, facts });
  return facts;
}

/** Every resource that has any per-environment state in this environment — what a global rule affects. */
export function resourcesInEnvironment(
  db: DB,
  environment: string,
): Array<Omit<ResolvedApi, "own" | "policy">> {
  return db
    .query<Omit<ResolvedApi, "own" | "policy">, [string, string, string]>(
      `SELECT DISTINCT r.id, r.name, r.kind, r.api_version, r.application_id, r.kafka_topic, r.platform_role
         FROM resource r
        WHERE EXISTS (SELECT 1 FROM route      t WHERE t.resource_id = r.id AND t.environment = ?)
           OR EXISTS (SELECT 1 FROM policy_entry p WHERE p.resource_id = r.id AND p.environment = ?)
           OR EXISTS (SELECT 1 FROM release    l WHERE l.resource_id = r.id AND l.environment = ?)
        ORDER BY r.name, r.api_version`,
    )
    .all(environment, environment, environment);
}

/** Writes an environment's rules in the order given. Their exceptions stay with the rules that stay. */
export function writeRules(db: DB, environment: string, rules: StoredRule[]): void {
  const stay = new Set(rules.map((rule) => rule.id));
  const stored = new Map(storedRules(db, environment).map((rule, position) => [rule.id, { rule, position }]));
  for (const id of stored.keys()) if (!stay.has(id)) db.run("DELETE FROM global_rule WHERE id = ?", [id]);
  rules.forEach((rule, position) => {
    const was = stored.get(rule.id);
    // Only what moved is written: an untouched rule keeps its author, and the fleet its configuration.
    if (was && was.position === position && JSON.stringify(was.rule) === JSON.stringify(rule)) return;
    db.run(
      `INSERT INTO global_rule (id, environment, position, unit_key, value_json, owner_may, enabled, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET position = excluded.position, value_json = excluded.value_json,
         owner_may = excluded.owner_may, enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      [rule.id, environment, position, rule.unit, JSON.stringify(rule.value), rule.ownerMay, rule.enabled ? 1 : 0, rule.updatedBy, rule.updatedAt],
    );
  });
}

export function writeException(db: DB, entry: RuleException): void {
  db.run(
    `INSERT INTO global_rule_exception (rule_id, resource_id, kind, value_json, reason, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (rule_id, resource_id) DO UPDATE SET kind = excluded.kind, value_json = excluded.value_json,
       reason = excluded.reason, created_by = excluded.created_by, created_at = excluded.created_at`,
    [entry.rule, entry.resourceId, entry.kind, entry.kind === "value" ? JSON.stringify(entry.value) : null, entry.reason, entry.createdBy, entry.createdAt],
  );
}

/**
 * Gives each environment its subscription-key rule, once (api-publish-flow, "Require a subscription
 * key by default"). An environment that has been given one keeps whatever an administrator did to it,
 * its removal included.
 */
export function seedKeyRules(db: DB, environments: readonly string[], id: () => string): void {
  const at = new Date().toISOString();
  for (const environment of environments) {
    db.transaction(() => {
      const { changes } = db.run(
        "INSERT INTO global_rule_seed (environment, seeded_at) VALUES (?, ?) ON CONFLICT (environment) DO NOTHING",
        [environment, at],
      );
      if (changes === 0) return;
      const rules = storedRules(db, environment);
      if (rules.some((rule) => rule.unit === "auth.subscriptionKey")) return;
      writeRules(db, environment, [
        { id: id(), unit: "auth.subscriptionKey", value: { ...DEFAULT_KEY_RULE }, ownerMay: "fixed", enabled: true, updatedBy: "system", updatedAt: at },
        ...rules,
      ]);
    })();
  }
}
