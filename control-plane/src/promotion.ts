import { readIndex, type StoredText } from "./revision-source.ts";
import { digestOf } from "../../shared/canonical.ts";
import { activeDocument, operationsFromIndex } from "../../shared/policy.ts";
import type { Blocker, PolicyPlanEntry, ReleasePlan } from "../../shared/promotion.ts";
import { REACHED_FLEET_STATES } from "../../shared/types.ts";
import { nowIso, type DB } from "./db.ts";
import { effectiveOver, inheritedUnits } from "./globals.ts";
import { managedUnitsFor } from "./kafka-proxy.ts";
import { authorizePolicy } from "./policy-authority.ts";
import type { App } from "./router.ts";

/**
 * Promotion (design section 6). Two tiers: the contract is promoted along the chain, everything
 * else is edited in place. This module owns the gate, the plan and the per-unit merge; the data
 * plane never learns that environments have an order.
 */

// The plan's shape — `ReleasePlan`, `Blocker`, `PolicyPlanEntry` — is declared in
// `shared/promotion.ts`: the dry run hands it to the UI verbatim, and the UI's own copy had drifted.

export function predecessorOf(chain: string[], environment: string): string | null {
  const index = chain.indexOf(environment);
  if (index <= 0) return null;
  return chain[index - 1]!;
}

/**
 * Design section 6.2: permitted if the target is the first link, or the revision has **at some
 * point** reached the predecessor. "At some point", not "currently", is what makes rollback work.
 *
 * `superseded` and `withdrawn` are reachable only from `converged` — a trigger enforces it — so
 * those three states together mean "this revision reached the fleet here" (review V2-02).
 */
export function reachedFleet(db: DB, revisionId: string, environment: string): boolean {
  const placeholders = REACHED_FLEET_STATES.map(() => "?").join(", ");
  const row = db
    .query<{ n: number }, string[]>(
      `SELECT COUNT(*) AS n FROM release
        WHERE revision_id = ? AND environment = ? AND state IN (${placeholders})`,
    )
    .get(revisionId, environment, ...REACHED_FLEET_STATES);
  return (row?.n ?? 0) > 0;
}

/** How far along the chain this revision has ever got — what a rejection names. */
export function furthestPoint(db: DB, revisionId: string, chain: string[]): string | null {
  let furthest: string | null = null;
  for (const environment of chain) {
    if (reachedFleet(db, revisionId, environment)) furthest = environment;
  }
  return furthest;
}

function unitsIn(db: DB, resourceId: string, environment: string): Map<string, unknown> {
  const rows = db
    .query<{ unit_key: string; value_json: string }, [string, string]>(
      "SELECT unit_key, value_json FROM policy_entry WHERE resource_id = ? AND environment = ? ORDER BY unit_key",
    )
    .all(resourceId, environment);
  return new Map(rows.map((row) => [row.unit_key, JSON.parse(row.value_json)]));
}

/** A stage's own units with where each came from: set on the stage, or carried by a promotion. */
export function unitsWithOrigin(db: DB, resourceId: string, environment: string): Map<string, StageUnit> {
  const rows = db
    .query<{ unit_key: string; value_json: string; origin: string; seeded_from_env: string | null }, [string, string]>(
      `SELECT unit_key, value_json, origin, seeded_from_env FROM policy_entry
        WHERE resource_id = ? AND environment = ? ORDER BY unit_key`,
    )
    .all(resourceId, environment);
  return new Map(
    rows.map((row) => [
      row.unit_key,
      {
        value: JSON.parse(row.value_json) as unknown,
        origin: row.origin === "seeded" ? ("seeded" as const) : ("local" as const),
        seededFrom: row.seeded_from_env,
      },
    ]),
  );
}

/**
 * The source stage's own units, as a promotion carries them.
 *
 * Its rows, unless an operation there has not been applied yet: then its snapshot, because the rows
 * are written only when it is (`runOperations`), and a promotion queued behind it waits for it. Not
 * the last operation's snapshot regardless — a unit edited on the stage since writes the row and no
 * operation, so a snapshot read then would carry the stage as it was before the edit. From a
 * snapshot, a unit whose value is exactly the environment's is inherited rather than the API's, by
 * the same rule the operation applies when it writes the rows.
 */
export function sourceUnits(
  db: DB,
  resourceId: string,
  environment: string,
  snapshotPolicy: Record<string, unknown>,
): Map<string, unknown> {
  const unapplied = db
    .query("SELECT 1 FROM operation WHERE resource_id = ? AND environment = ? AND state IN ('queued','retrying','blocked') LIMIT 1")
    .get(resourceId, environment);
  if (!unapplied) return unitsIn(db, resourceId, environment);
  const inherited = inheritedUnits(db, environment);
  return new Map(
    Object.entries(snapshotPolicy).filter(
      ([unit, value]) => !(inherited.has(unit) && digestOf(inherited.get(unit)) === digestOf(value)),
    ),
  );
}

export interface StageUnit {
  value: unknown;
  origin: "local" | "seeded";
  seededFrom: string | null;
}

export interface PolicyMerge {
  create: PolicyPlanEntry[];
  update: PolicyPlanEntry[];
  keep: PolicyPlanEntry[];
  localOnly: PolicyPlanEntry[];
  remove: PolicyPlanEntry[];
  /** The stage's own units once the promotion has run, each with the origin it is written with. */
  units: Map<string, StageUnit>;
}

/**
 * The one rule for what a promotion does to the target's policy, per unit (api-versioning-and-stage,
 * "Merge policy per unit on promotion"). Both promotion paths — the release plan below and the spine's
 * `promoteResource` — and the promotion preview call this, because they used to answer differently:
 * the spine took the source's whole document or kept the target's whole document, the release path
 * never updated or removed anything, and the preview had to say which of the two it was showing.
 *
 * The deciding fact is each target unit's origin. A `seeded` unit is one a promotion carried and
 * nobody on the stage has touched since, so it follows its predecessor: it takes a changed value and
 * goes when the predecessor drops it. A `local` unit was set on the stage, so a promotion never
 * changes or removes it. "A removal never propagates" was the rule while removals were silent; the
 * plan and the preview both list them now, before anything is confirmed.
 */
export function mergePromotedPolicy(
  source: Map<string, unknown>,
  target: Map<string, StageUnit>,
  from: string | null,
  to: string,
): PolicyMerge {
  const merge: PolicyMerge = { create: [], update: [], keep: [], localOnly: [], remove: [], units: new Map() };
  for (const [unit, value] of source) {
    const here = target.get(unit);
    if (!here) {
      merge.create.push({ unit, value, from: from! });
      merge.units.set(unit, { value, origin: "seeded", seededFrom: from });
    } else if (here.origin === "local") {
      merge.keep.push({ unit, value: here.value, reason: `set in ${to}` });
      merge.units.set(unit, here);
    } else if (digestOf(here.value) !== digestOf(value)) {
      merge.update.push({ unit, value, from: from! });
      merge.units.set(unit, { value, origin: "seeded", seededFrom: from });
    } else {
      merge.keep.push({ unit, value: here.value, reason: `same as ${from}` });
      merge.units.set(unit, here);
    }
  }
  for (const [unit, here] of target) {
    if (source.has(unit)) continue;
    if (here.origin === "seeded" && from) {
      merge.remove.push({ unit, value: here.value, reason: `no longer in ${from}` });
    } else {
      merge.localOnly.push({ unit, value: here.value, reason: from ? `set in ${to}, absent in ${from}` : "no predecessor" });
      merge.units.set(unit, here);
    }
  }
  return merge;
}

export interface PlanInput {
  resource: {
    id: string;
    name: string;
    api_version: string;
    kind: string;
    application_id: string;
    /** A topic's API carries the platform's units (kafka-rest-proxy), so the plan judges them too. */
    kafka_topic?: string | null;
  };
  revision: { id: string; rev: number };
  environment: string;
  skipChain?: boolean;
}

export function computePlan(app: App, input: PlanInput): ReleasePlan {
  const { db } = app;
  const chain = app.config.promotionChain;
  const to = input.environment;
  const from = predecessorOf(chain, to);
  const blockers: Blocker[] = [];
  const warnings: string[] = [];

  // Route and binding are NOT seeded from the predecessor: design section 6.1 puts them in the
  // edited-in-place tier, and a TEST backend guessed from DEV is the mistake that tier prevents.
  const hasRoute = db
    .query("SELECT 1 FROM route WHERE resource_id = ? AND environment = ?")
    .get(input.resource.id, to);
  if (!hasRoute) {
    blockers.push({ code: "no-route", detail: `${to} has no route (host and base path)` });
  }
  const hasBinding = db
    .query("SELECT 1 FROM binding WHERE resource_id = ? AND environment = ?")
    .get(input.resource.id, to);
  if (!hasBinding) blockers.push({ code: "no-binding", detail: `${to} has no backend binding` });

  const target = db.query("SELECT 1 FROM target WHERE environment = ?").get(to);
  if (!target) blockers.push({ code: "no-target", detail: `no gateway for ${to}` });

  if (from && !input.skipChain && !reachedFleet(db, input.revision.id, from)) {
    const furthest = furthestPoint(db, input.revision.id, chain);
    blockers.push({
      code: "chain",
      detail:
        `revision ${input.revision.rev} has not reached ${from}, which precedes ${to} in ` +
        `PROMOTION_CHAIN (${chain.join(" -> ")}). Furthest point so far: ${furthest ?? "nowhere"}.`,
    });
  }

  // The predecessor's rows: a release needs the revision to have reached it, so nothing there is
  // waiting to be written.
  const carried = from ? unitsIn(db, input.resource.id, from) : new Map<string, unknown>();
  const { units, ...lists } = mergePromotedPolicy(carried, unitsWithOrigin(db, input.resource.id, to), from, to);
  const { create } = lists;

  const own: Record<string, unknown> = Object.fromEntries([...units].map(([unit, entry]) => [unit, entry.value]));
  // The operations the release carries: the policy is checked against the API it is released with.
  const revisionIndex = db
    .query<{ index_json: StoredText | null }, [string]>("SELECT index_json FROM revision WHERE id = ?")
    .get(input.revision.id);
  // The plan judges what the gateway will be given: the destination's globals under the carried units,
  // with the platform's units laid over them, as a configuration build does. Judging the rows alone
  // refused a rate limit that the environment's subscription key satisfies (review 2026-12-11 §P3).
  // `isAdmin` because a plan checks the document, not who may write it; the owner rules were applied
  // when each unit was written, and the carried units are the predecessor's own.
  const managed = managedUnitsFor({ kafka_topic: input.resource.kafka_topic ?? null });
  const refusal = authorizePolicy(
    db,
    { isAdmin: true },
    {
      ownerApplicationId: input.resource.application_id,
      environment: to,
      kind: input.resource.kind,
      operations: operationsFromIndex(readIndex(revisionIndex?.index_json)),
      own,
      managed,
      served: null,
      defaults: {},
    },
  );
  if (refusal) {
    blockers.push({
      code: "invalid-merge",
      detail: `the merged policy document would be invalid: ${refusal.detail}`,
    });
  }
  const served = activeDocument(effectiveOver(db, to, new Map(Object.entries({ ...own, ...(managed ?? {}) }))));
  if (served["auth.subscriptionKey"] === undefined) {
    warnings.push(
      `no authentication policy attached in ${to}: this route is open to anyone who can reach the gateway`,
    );
  }

  const live = db
    .query<{ rev: number }, [string, string]>(
      `SELECT rev.rev FROM release rel JOIN revision rev ON rev.id = rel.revision_id
        WHERE rel.resource_id = ? AND rel.environment = ? AND rel.state = 'converged'`,
    )
    .get(input.resource.id, to);
  const isRollback = live !== null && live !== undefined && live.rev > input.revision.rev;
  if (isRollback && create.length + lists.update.length + lists.remove.length > 0 && from) {
    warnings.push(
      `this is a rollback to revision ${input.revision.rev}, but the merge still seeds policy from ` +
        `${from} as it is today — not as it was when that revision was current`,
    );
  }

  return {
    resourceId: input.resource.id,
    resourceName: input.resource.name,
    apiVersion: input.resource.api_version,
    revisionId: input.revision.id,
    rev: input.revision.rev,
    from,
    to,
    isRollback,
    skipChain: input.skipChain === true,
    blockers,
    policy: lists,
    warnings,
  };
}

/**
 * The decided content of the plan and nothing volatile, so a second dry run a minute later
 * matches while a policy, route, binding or revision change does not (review V1-04).
 */
export function planDigest(plan: ReleasePlan): string {
  return digestOf({
    resourceId: plan.resourceId,
    revisionId: plan.revisionId,
    from: plan.from,
    to: plan.to,
    create: plan.policy.create.map((e) => ({ unit: e.unit, value: e.value })),
    // Absent from plans stored before updates and removals were planned; read as empty.
    update: (plan.policy.update ?? []).map((e) => ({ unit: e.unit, value: e.value })),
    keep: plan.policy.keep.map((e) => ({ unit: e.unit, value: e.value })),
    localOnly: plan.policy.localOnly.map((e) => e.unit),
    remove: (plan.policy.remove ?? []).map((e) => e.unit),
    blockers: plan.blockers.map((b) => b.code),
  });
}

/**
 * Writes the seeded units. Called by the reconcile job inside the same transaction that moves
 * `release.state`, so a release that fails or goes stale changes no policy at all (review V1-03).
 */
export function applySeededUnits(db: DB, plan: ReleasePlan, actor: string): number {
  const at = nowIso();
  for (const entry of plan.policy.create) {
    db.run(
      `INSERT INTO policy_entry
         (resource_id, environment, unit_key, value_json, origin, seeded_from_env, updated_by, updated_at)
       VALUES (?, ?, ?, ?, 'seeded', ?, ?, ?)
       ON CONFLICT (resource_id, environment, unit_key) DO NOTHING`,
      [plan.resourceId, plan.to, entry.unit, JSON.stringify(entry.value), entry.from ?? null, actor, at],
    );
  }
  // Only ever a `seeded` row: the plan was recomputed inside this transaction, but the guard keeps a
  // unit set on the stage out of reach of a promotion even if that ever stopped being true.
  for (const entry of plan.policy.update ?? []) {
    db.run(
      `UPDATE policy_entry SET value_json = ?, seeded_from_env = ?, updated_by = ?, updated_at = ?
        WHERE resource_id = ? AND environment = ? AND unit_key = ? AND origin = 'seeded'`,
      [JSON.stringify(entry.value), entry.from ?? null, actor, at, plan.resourceId, plan.to, entry.unit],
    );
  }
  for (const entry of plan.policy.remove ?? []) {
    db.run(
      `DELETE FROM policy_entry WHERE resource_id = ? AND environment = ? AND unit_key = ? AND origin = 'seeded'`,
      [plan.resourceId, plan.to, entry.unit],
    );
  }
  return plan.policy.create.length + (plan.policy.update?.length ?? 0) + (plan.policy.remove?.length ?? 0);
}

// ------------------------------------------------------------------------ divergence (section 6.4)

export type DivergenceCategory = "pending" | "local-addition" | "value-drift" | "aligned";

export interface DivergenceUnit {
  unit: string;
  category: DivergenceCategory;
  here?: unknown;
  there?: unknown;
  origin?: string;
  updatedBy?: string;
  updatedAt?: string;
  /** An auth unit present upstream and absent here means less protection than what was tested. */
  warning?: string;
}

export interface DivergenceEnvironment {
  environment: string;
  predecessor: string | null;
  units: DivergenceUnit[];
  route: { here: unknown; there: unknown } | null;
  binding: { here: unknown; there: unknown } | null;
}

export function divergence(app: App, resourceId: string): DivergenceEnvironment[] {
  const { db } = app;
  const chain = app.config.promotionChain;

  const meta = db
    .query<
      { environment: string; unit_key: string; origin: string; updated_by: string; updated_at: string },
      [string]
    >(
      "SELECT environment, unit_key, origin, updated_by, updated_at FROM policy_entry WHERE resource_id = ?",
    )
    .all(resourceId);
  const metaFor = new Map(meta.map((m) => [`${m.environment}|${m.unit_key}`, m]));

  const routeOf = (environment: string) =>
    db
      .query<{ host: string; base_path: string }, [string, string]>(
        "SELECT host, base_path FROM route WHERE resource_id = ? AND environment = ?",
      )
      .get(resourceId, environment) ?? null;
  const bindingOf = (environment: string) => {
    const row = db
      .query<{ backend_json: string }, [string, string]>(
        "SELECT backend_json FROM binding WHERE resource_id = ? AND environment = ?",
      )
      .get(resourceId, environment);
    return row ? (JSON.parse(row.backend_json) as unknown) : null;
  };

  return chain.map((environment) => {
    const predecessor = predecessorOf(chain, environment);
    const here = unitsIn(db, resourceId, environment);
    const there = predecessor ? unitsIn(db, resourceId, predecessor) : new Map<string, unknown>();
    const units: DivergenceUnit[] = [];

    for (const unit of new Set([...here.keys(), ...there.keys()])) {
      const info = metaFor.get(`${environment}|${unit}`);
      const common = {
        unit,
        origin: info?.origin,
        updatedBy: info?.updated_by,
        updatedAt: info?.updated_at,
      };
      if (!here.has(unit)) {
        units.push({
          ...common,
          category: "pending",
          there: there.get(unit),
          warning: unit.startsWith("auth.")
            ? `${environment} is less protected than ${predecessor}: ${unit} is absent here`
            : undefined,
        });
      } else if (!there.has(unit)) {
        units.push({ ...common, category: "local-addition", here: here.get(unit) });
      } else if (digestOf(here.get(unit)) !== digestOf(there.get(unit))) {
        units.push({ ...common, category: "value-drift", here: here.get(unit), there: there.get(unit) });
      } else {
        units.push({ ...common, category: "aligned", here: here.get(unit) });
      }
    }
    units.sort((a, b) => a.unit.localeCompare(b.unit));

    return {
      environment,
      predecessor,
      units,
      // Host and backend differences are expected between environments and are shown greyed.
      route: predecessor ? { here: routeOf(environment), there: routeOf(predecessor) } : null,
      binding: predecessor ? { here: bindingOf(environment), there: bindingOf(predecessor) } : null,
    };
  });
}
