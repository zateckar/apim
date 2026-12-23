import { readSource, type StoredText } from "../revision-source.ts";
import { POLICY_UNITS } from "../../../shared/policy.ts";
import { withoutRepeats } from "../../../shared/policy-resolve.ts";
import type { ReleaseDryRun, ReleasePlan } from "../../../shared/promotion.ts";
import { diffModels } from "../../../shared/diff.ts";
import { digestOf } from "../../../shared/canonical.ts";
import type { ApiModel } from "../../../shared/types.ts";
import { can } from "../auth.ts";
import { impact, evidenceStart } from "../integration-map.ts";
import { writeAudit } from "../audit.ts";
import { newId, nowIso } from "../db.ts";
import { enqueueJob, runDueJobs } from "../jobs.ts";
import {
  computePlan,
  divergence,
  furthestPoint,
  mergePromotedPolicy,
  sourceUnits,
  planDigest,
  predecessorOf,
  reachedFleet,
  unitsWithOrigin,
} from "../promotion.ts";
import {
  badRequest,
  conflict,
  forbidden,
  json,
  notFound,
  owner,
  READ,
  readJson,
  Router,
  type Ctx,
} from "../router.ts";
import { assertEnvironment, getResource, resourceOwner, type ResourceRow } from "./common.ts";
import { latestOperations } from "./resources.ts";
import { currentSnapshot, promotionFingerprint } from "../operations.ts";
import { assertNothingPending, assertNoWithdrawal } from "../withdrawal.ts";
import { boundGatewayNames, gatewaysIn } from "./fleet.ts";
import { nginxErrors } from "../nginx.ts";
import { topicApiBinding } from "../kafka-proxy.ts";
import { effectiveDocument, globalRulesFor, resolveApi, resourceUnits, unitTitle } from "../globals.ts";
import { authorizePolicy, refused } from "../policy-authority.ts";

/**
 * Promotion endpoints (design section 6.2, 6.3, 6.4).
 *
 * The release path lives here rather than beside the other resource routes because promotion is
 * the thing that gives a release its meaning: the gate, the plan and the per-unit merge are one
 * decision, and splitting them across files is how they drift.
 */
function revisionFor(ctx: Ctx, resourceId: string, rev?: number) {
  const db = ctx.app.db;
  const revision = rev
    ? db
        .query<{ id: string; rev: number; version_digest: string; pruned_at: string | null }, [string, number]>(
          "SELECT id, rev, version_digest, pruned_at FROM revision WHERE resource_id = ? AND rev = ?",
        )
        .get(resourceId, rev)
    : db
        .query<{ id: string; rev: number; version_digest: string; pruned_at: string | null }, [string]>(
          `SELECT id, rev, version_digest, pruned_at FROM revision
            WHERE resource_id = ? ORDER BY rev DESC LIMIT 1`,
        )
        .get(resourceId);
  if (!revision) throw notFound(`no revision ${rev ?? "(latest)"} for this resource`);
  // A tombstone (plan §7.4): the row is here so releases and audit still resolve, but there is no
  // definition to publish. Refusing here is the difference between a clear conflict and a
  // gateway serving a route with no operations.
  if (revision.pruned_at) {
    throw conflict(
      `revision ${revision.rev} was pruned on ${revision.pruned_at} — its definition is no longer ` +
        "stored, so it cannot be released. Release a newer revision, or upload the definition again",
    );
  }
  return revision;
}

function persistPlan(ctx: Ctx, plan: ReleasePlan, actor: string): { id: string; digest: string } {
  const id = newId("plan");
  const digest = planDigest(plan);
  ctx.app.db.run(
    `INSERT INTO release_plan (id, resource_id, revision_id, environment, plan_json, plan_digest,
                               computed_by, computed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, plan.resourceId, plan.revisionId, plan.to, JSON.stringify(plan), digest, actor, nowIso()],
  );
  return { id, digest };
}

/**
 * What a promotion into `environment` would change, computed the way `POST /api/resources/:id/promote`
 * would queue it and never queued (api-versioning-and-stage, "Show what a promotion changes first").
 *
 * It reads the same things the spine reads: the predecessor's snapshot is what is carried, the
 * target's own snapshot is what it is compared with, and the policy follows `promoteResource`'s rule.
 * It deliberately does not repeat the refusals the promotion makes (a route another API already
 * holds, a path a pending operation reserves): those are answered when the promotion is sent, and
 * repeating them here would be a second copy of rules that can drift. A Kafka-topic API's backend
 * is read through `topicApiBinding`, so a topic the stage does not have is refused here too.
 *
 * The policy is `mergePromotedPolicy`'s, the rule `/promote` and the release plan share, so what
 * the preview lists as removed is a carried unit the predecessor dropped and never one set here.
 */
export function promotionPreview(ctx: Ctx, row: ResourceRow, environment: string) {
  const db = ctx.app.db;
  const chain = ctx.app.config.promotionChain;
  const index = chain.indexOf(environment);
  if (index < 1) {
    throw badRequest(`nothing is promoted into ${environment.toUpperCase()}: it is the first stage of the chain`);
  }
  const sourceEnvironment = chain[index - 1]!;
  const source = currentSnapshot(ctx, row.id, sourceEnvironment);
  if (!source) throw conflict(`publish to ${sourceEnvironment.toUpperCase()} first`);
  const target = currentSnapshot(ctx, row.id, environment);
  const first = target === null;

  // The one per-unit rule both promotion paths apply (`mergePromotedPolicy`), under this stage's global
  // rules. What one of them outranks is carried and stored but does not run, so it is listed.
  const merge = mergePromotedPolicy(
    sourceUnits(db, row.id, sourceEnvironment, source.policy),
    unitsWithOrigin(db, row.id, environment),
    sourceEnvironment,
    environment,
  );
  const carried = Object.fromEntries([...merge.units].map(([unit, entry]) => [unit, entry.value]));
  const resolved = resolveApi(db, row, environment, { own: carried });
  const nextPolicy = resolved.document as Record<string, unknown>;
  const servedPolicy = effectiveDocument(db, row.id, environment) as Record<string, unknown>;
  const policy = {
    added: [] as PreviewUnit[],
    removed: [] as PreviewUnit[],
    changed: [] as PreviewUnit[],
    overruled: resolved.overruled.map((entry) => ({
      unit: entry.unit, title: unitTitle(entry.unit), label: entry.label, rule: unitTitle(entry.ruleUnit), why: entry.why,
    })),
  };
  for (const unit of [...new Set([...Object.keys(servedPolicy), ...Object.keys(nextPolicy)])].sort()) {
    const was = servedPolicy[unit];
    const now = nextPolicy[unit];
    const named = { unit, title: unitTitle(unit) };
    if (was === undefined && now !== undefined) policy.added.push(named);
    else if (was !== undefined && now === undefined) policy.removed.push(named);
    else if (digestOf(was) !== digestOf(now)) policy.changed.push(named);
  }

  // The definition: the predecessor's revision is what gets carried, so that is the "after" side.
  const revisionOf = (id: string) =>
    db
      .query<{ id: string; rev: number; model: StoredText; pruned_at: string | null }, [string]>(
        "SELECT id, rev, model, pruned_at FROM revision WHERE id = ?",
      )
      .get(id);
  const carriedRevision = revisionOf(source.revisionId);
  if (!carriedRevision) throw notFound(`no revision ${source.revisionId} for ${sourceEnvironment.toUpperCase()}`);
  const servedRevision = target ? revisionOf(target.revisionId) : null;
  let definition: PreviewDefinition;
  if (servedRevision && servedRevision.id === carriedRevision.id) {
    definition = { comparable: true, summary: NO_CHANGE, operations: [], metadata: [] };
  } else if (servedRevision?.pruned_at || carriedRevision.pruned_at) {
    // The tombstone rule from `GET /api/revisions/:id/diff`: an empty answer would be a lie here.
    const pruned = servedRevision?.pruned_at ? servedRevision : carriedRevision;
    definition = {
      comparable: false,
      reason: `revision ${pruned.rev} was pruned, so its definition is no longer stored and cannot be compared`,
      summary: NO_CHANGE,
      operations: [],
      metadata: [],
    };
  } else {
    // A stage that has never had the API compares with nothing, so every operation arrives.
    const diff = diffModels(
      servedRevision ? (JSON.parse(readSource(servedRevision.model)) as ApiModel) : EMPTY_MODEL,
      JSON.parse(readSource(carriedRevision.model)) as ApiModel,
    );
    definition = {
      comparable: true,
      summary: diff.summary,
      operations: diff.operations.map((op) => ({
        operationId: op.operationId,
        change: op.change,
        breaking: op.breaking,
        rule: op.rule,
        method: op.method,
        path: op.path,
        tooLargeToDiff: op.tooLargeToDiff,
      })),
      metadata: first ? [] : diff.metadata.map((entry) => entry.field),
    };
  }

  // Routing: the target keeps its own host, base path and backend, and a first promotion takes the
  // predecessor's address and asks for a backend. A Kafka-topic API's backend is its topic's proxy.
  const backend = row.kafka_topic
    ? {
        current: target ? poolUrls(target.backend) : null,
        after: topicApiBinding(db, row, environment).urls,
        enteredBelow: false,
      }
    : {
        current: target ? poolUrls(target.backend) : null,
        // Null here means "the URL entered on the dialog", which the server cannot know.
        after: target ? poolUrls(target.backend) : null,
        enteredBelow: true,
      };
  const routing = {
    host: { current: target?.host ?? null, after: target?.host ?? source.host },
    basePath: { current: target?.basePath ?? null, after: target?.basePath ?? source.basePath },
    backend,
  };

  const differs =
    first ||
    !definition.comparable ||
    definition.operations.length > 0 ||
    definition.metadata.length > 0 ||
    policy.added.length + policy.removed.length + policy.changed.length > 0 ||
    routing.host.current !== routing.host.after ||
    routing.basePath.current !== routing.basePath.after ||
    (!backend.enteredBelow && digestOf(backend.current) !== digestOf(backend.after));

  const managed = can(ctx.user, row.application_id);
  return {
    environment,
    from: sourceEnvironment,
    reviewDigest: managed ? promotionFingerprint(ctx,row.id,sourceEnvironment,environment) : null,
    impact: managed ? impact(db, row.id, environment, evidenceStart(ctx.app)) : null,
    firstPromotion: first,
    rev: { current: servedRevision?.rev ?? null, after: carriedRevision.rev },
    definition,
    policy,
    routing: managed ? routing : {
      ...routing, backend: { enteredBelow: backend.enteredBelow, current: null, after: null, redacted: true },
    },
    // The picker below decides the gateways, so the server only says where the API is now.
    gateways: { current: target?.gateways ?? null },
    nginxConflicts: managed ? gatewaysIn(db, environment).flatMap(({ name }) =>
      nginxErrors(ctx.app.config, environment, [name], row.kind, nextPolicy)
        .map(detail => ({ gateway: name, detail })),
    ) : [],
    // Whether anything the server can see differs. The dialog adds a backend URL typed on it and a
    // gateway picked on it before it says "nothing differs".
    differs,
  };
}

interface PreviewUnit {
  unit: string;
  title: string;
}

interface PreviewDefinition {
  comparable: boolean;
  reason?: string;
  summary: { added: number; removed: number; changed: number; breaking: number };
  operations: Array<{
    operationId: string;
    change: string;
    breaking: boolean;
    rule?: string;
    method?: string;
    path?: string;
    tooLargeToDiff?: boolean;
  }>;
  metadata: string[];
}

const NO_CHANGE = { added: 0, removed: 0, changed: 0, breaking: 0 };
const EMPTY_MODEL = { operations: [] } as unknown as ApiModel;

/** The URLs a backend binding points at, in the order its pool lists them; null when it has none. */
function poolUrls(backend: Record<string, unknown> | undefined): string[] | null {
  const pool = backend?.pool;
  if (!Array.isArray(pool)) return null;
  const urls = pool.map((member) => String((member as { url?: unknown }).url ?? "")).filter(Boolean);
  return urls.length > 0 ? urls : null;
}

export function registerPromotionRoutes(router: Router): void {
  /** The chain at a glance: what is live where, and how far this revision has travelled. */
  router.add("GET", "/api/resources/:id/promotion", READ, (ctx) => {
    const row = getResource(ctx, ctx.params.id!);
    const chain = ctx.app.config.promotionChain;
    const db = ctx.app.db;

    const latest = db
      .query<{ id: string; rev: number }, [string]>(
        "SELECT id, rev FROM revision WHERE resource_id = ? ORDER BY rev DESC LIMIT 1",
      )
      .get(row.id);

    return json({
      chain,
      latestRev: latest?.rev ?? null,
      furthest: latest ? furthestPoint(db, latest.id, chain) : null,
      items: chain.map((environment) => {
        const live = db
          .query<{ rev: number; released_at: string; state: string }, [string, string]>(
            `SELECT rev.rev, rel.released_at, rel.state
               FROM release rel JOIN revision rev ON rev.id = rel.revision_id
              WHERE rel.resource_id = ? AND rel.environment = ? AND rel.state = 'converged'`,
          )
          .get(row.id, environment);
        const hasRoute = Boolean(
          db.query("SELECT 1 FROM route WHERE resource_id = ? AND environment = ?").get(row.id, environment),
        );
        const hasBinding = Boolean(
          db.query("SELECT 1 FROM binding WHERE resource_id = ? AND environment = ?").get(row.id, environment),
        );
        return {
          environment,
          predecessor: predecessorOf(chain, environment),
          liveRev: live?.rev ?? null,
          releasedAt: live?.released_at ?? null,
          hasRoute,
          hasBinding,
          // Whether the *latest* revision could go here right now, which is what the button asks.
          eligible: latest
            ? predecessorOf(chain, environment) === null ||
              reachedFleet(db, latest.id, predecessorOf(chain, environment)!)
            : false,
        };
      }),
    });
  });

  /**
   * What `POST …/promote` would change in the stage `to`, read before the publisher confirms it.
   * A GET because it is a read: it persists nothing, unlike the dry run `?dryRun=1` on releases,
   * which writes a `release_plan` row. Every application may read every API, so no owner rule.
   */
  router.add("GET", "/api/resources/:id/promotion-preview", READ, (ctx) => {
    const row = getResource(ctx, ctx.params.id!);
    const to = ctx.url.searchParams.get("to");
    if (!to) throw badRequest("to: name the environment this would promote into");
    return json(promotionPreview(ctx, row, assertEnvironment(ctx.app.config, to)));
  });

  router.add("GET", "/api/resources/:id/divergence", READ, (ctx) => {
    const row = getResource(ctx, ctx.params.id!);
    const managed = can(ctx.user, row.application_id);
    const db = ctx.app.db;
    const revision = db.query<{rev:number},[string,string]>(`
      SELECT v.rev FROM release r JOIN revision v ON v.id=r.revision_id
      WHERE r.resource_id=? AND r.environment=? AND r.state='converged'`);
    const environments = divergence(ctx.app, row.id).map(stage => {
      const { environment, predecessor, route, units } = stage;
      const address = {
        environment, predecessor, route,
        liveRev: revision.get(row.id,environment)?.rev ?? null,
        gateways: boundGatewayNames(db,row.id,environment),
      };
      if (managed) return { ...stage, ...address };
      // Keep classification useful without leaking a pool or a full header/credential policy
      // through the comparison when the individual reads are redacted.
      return { ...address, redacted: true, binding: null,
        units: units.map(({ unit, category, warning }) => ({ unit, category, warning })) };
    });
    return json({ resourceId: row.id, environments });
  });

  router.add("POST", "/api/resources/:id/releases", owner("publish this resource", resourceOwner), async (ctx) => {
    const user = ctx.user;

    const body = await readJson<{
      revision?: number;
      environment?: string;
      planId?: string;
      skipChain?: boolean;
      reason?: string;
    }>(ctx);
    const environment = assertEnvironment(
      ctx.app.config,
      body.environment ?? ctx.url.searchParams.get("environment") ?? ctx.app.config.promotionChain[0]!,
    );
    const row = getResource(ctx, ctx.params.id!);
    assertNoWithdrawal(ctx.app.db, row.id, environment);
    // A pending configure or promotion carries the revision it was built on and would put it back over
    // this release when it applied, with nothing said (round 2 §F3). Nothing below awaits.
    assertNothingPending(ctx.app.db, row.id, environment);
    const revision = revisionFor(ctx, row.id, body.revision);
    const db = ctx.app.db;

    // Break-glass is admin-only and recorded, both in the release and in the audit log.
    if (body.skipChain) {
      if (!user.isAdmin) throw forbidden("skipChain is admin-only (design section 6.2 break-glass)");
      if (!body.reason || body.reason.trim().length === 0) {
        throw badRequest("skipChain requires a reason, which is recorded on the release and audited");
      }
    }

    const plan = computePlan(ctx.app, {
      resource: row,
      revision,
      environment,
      skipChain: body.skipChain === true,
    });

    if (ctx.url.searchParams.get("dryRun") === "1") {
      const stored = persistPlan(ctx, plan, user.id);
      // Typed, because the console reads this envelope and not the bare plan (`shared/promotion.ts`).
      const answer: ReleaseDryRun = { planId: stored.id, planDigest: stored.digest, plan };
      return json(answer);
    }

    if (plan.blockers.length > 0) {
      throw conflict(plan.blockers.map((b) => b.detail).join("; "), { blockers: plan.blockers });
    }

    /**
     * One transaction, from the plan's single-use check to the queued job — the `request` step of
     * `formal/Formal/Release.lean`, which has always modelled it as one. It was separate statements:
     * a crash after the insert left a `pending` release with no job to ever settle it, and two
     * control planes on one database could both find the same plan unused and both confirm it.
     */
    const { releaseId, jobId, planId } = db.transaction(() => {
      // A promotion must be confirmed against a plan someone saw; the first link has no merge, so
      // it may release without one and gets a freshly computed plan instead.
      let planId = body.planId;
      if (!planId) {
        if (plan.from !== null && !body.skipChain) {
          throw badRequest(
            `releasing into ${environment} promotes from ${plan.from}, so it needs a planId: ` +
              `POST this endpoint with ?dryRun=1 first and confirm the plan you were shown`,
          );
        }
        planId = persistPlan(ctx, plan, user.id).id;
      } else {
        const stored = db
          .query<
            { id: string; resource_id: string; revision_id: string; environment: string },
            [string]
          >("SELECT id, resource_id, revision_id, environment FROM release_plan WHERE id = ?")
          .get(planId);
        if (!stored) throw notFound(`no release plan ${planId}`);
        if (
          stored.resource_id !== row.id ||
          stored.environment !== environment ||
          stored.revision_id !== revision.id
        ) {
          throw badRequest("that plan was computed for a different resource, revision or environment");
        }
        // Single-use: a plan already confirmed cannot be replayed (review V2-03).
        const used = db
          .query<{ id: string; state: string }, [string]>(
            "SELECT id, state FROM release WHERE plan_id = ? AND state <> 'stale'",
          )
          .get(planId);
        if (used) throw conflict(`plan ${planId} has already been confirmed by release ${used.id}`);
      }

      // Any of the environment's gateways as the job's handle; the reconciler puts the release on
      // every gateway the resource is bound to, or on all of them when nothing has said otherwise.
      const target = db
        .query<{ id: string }, [string]>("SELECT id FROM target WHERE environment = ? ORDER BY name")
        .get(environment);
      if (!target) throw conflict(`no gateway is configured for ${environment}`);

      const releaseId = newId("rel");
      db.run(
        `INSERT INTO release (id, resource_id, revision_id, environment, state, reason, version_digest,
                              released_by, released_at, plan_id)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
        [
          releaseId,
          row.id,
          revision.id,
          environment,
          body.skipChain ? `skipChain: ${body.reason}` : null,
          revision.version_digest,
          user.id,
          nowIso(),
          planId,
        ],
      );
      // A revision freezes on its first release to any environment (design section 4).
      db.run("UPDATE revision SET frozen_at = COALESCE(frozen_at, ?) WHERE id = ?", [
        nowIso(),
        revision.id,
      ]);

      const jobId = enqueueJob(
        db,
        "reconcile",
        { targetId: target.id, resourceId: row.id, releaseId, planId, intent: "apply", environment },
        `reconcile:apply:${target.id}:${releaseId}`,
      );
      writeAudit(db, {
        actor: user.id,
        action: body.skipChain ? "release.skipChain" : "release.request",
        subject: `resource:${row.id}`,
        outcome: "ok",
        detail: {
          environment,
          rev: revision.rev,
          releaseId,
          planId,
          from: plan.from,
          reason: body.reason ?? null,
        },
      });
      return { releaseId, jobId, planId };
    })();

    // Event-driven first (design section 7): the runner is in-process, so kick it now.
    runDueJobs(ctx.app);

    const state = db
      .query<{ state: string; reason: string | null }, [string]>(
        "SELECT state, reason FROM release WHERE id = ?",
      )
      .get(releaseId);

    return json(
      {
        releaseId,
        jobId,
        planId,
        rev: revision.rev,
        environment,
        from: plan.from,
        isRollback: plan.isRollback,
        seededUnits: plan.policy.create.map((e) => e.unit),
        updatedUnits: (plan.policy.update ?? []).map((e) => e.unit),
        removedUnits: (plan.policy.remove ?? []).map((e) => e.unit),
        state: state?.state ?? "pending",
        reason: state?.reason ?? null,
        warnings: plan.warnings,
      },
      { status: 202 },
    );
  });

  /**
   * Design section 6.3: aligning environments is always an explicit act. Without a unit list
   * this would be "copy everything", which is how an environment gets silently flattened.
   */
  router.add("POST", "/api/resources/:id/policy/copy-from", owner("edit policy for this resource", resourceOwner), async (ctx) => {
    const user = ctx.user;
    const row = getResource(ctx, ctx.params.id!);

    const body = await readJson<{ fromEnvironment?: string; environment?: string; units?: string[]; dryRun?: boolean }>(ctx);
    const from = assertEnvironment(ctx.app.config, body.fromEnvironment ?? "");
    const to = assertEnvironment(ctx.app.config, body.environment ?? "");
    if (from === to) throw badRequest("fromEnvironment and environment must differ");
    const units = body.units ?? [];
    if (!Array.isArray(units) || units.length === 0) {
      throw badRequest(
        "units: name the units to copy; copying everything is how an environment gets flattened",
      );
    }
    for (const unit of units) {
      if (!POLICY_UNITS.includes(unit as never)) throw badRequest(`unknown policy unit "${unit}"`);
    }

    assertNothingPending(ctx.app.db, row.id, to);
    // The API's own units only. What the source stage's global rules add is that stage's to decide, and
    // copying it would turn a rule there into the owner's setting here.
    const source = Object.fromEntries(resourceUnits(ctx.app.db, row.id, from));
    const here = Object.fromEntries(resourceUnits(ctx.app.db, row.id, to));
    const before = effectiveDocument(ctx.app.db, row.id, to);
    const own: Record<string, unknown> = { ...here };
    for (const unit of units) {
      const value = withoutRepeats({ [unit]: source[unit] }, globalRulesFor(ctx.app.db, row.id, to))[unit];
      if (value === undefined) delete own[unit];
      else own[unit] = value;
    }
    const operations = latestOperations(ctx.app.db, row.id);
    const refusal = authorizePolicy(ctx.app, user, {
      api: row,
      ownerApplicationId: row.application_id,
      environment: to,
      gateways: boundGatewayNames(ctx.app.db, row.id, to),
      operations,
      own,
      before: here,
    });
    if (refusal) throw refusal.status === 400 ? conflict(`the result would be invalid: ${refusal.detail}`) : refused(refusal);
    const after = resolveApi(ctx.app.db, row, to, { own, operations }).document;

    // What would change, before anything does (api-policy-controls).
    if (body.dryRun === true) return json({ from, to, units, before, after, dryRun: true });

    const at = nowIso();
    const write = ctx.app.db.transaction(() => {
      for (const unit of units) {
        if (own[unit] === undefined) {
          ctx.app.db.run(
            "DELETE FROM policy_entry WHERE resource_id = ? AND environment = ? AND unit_key = ?",
            [row.id, to, unit],
          );
          continue;
        }
        ctx.app.db.run(
          `INSERT INTO policy_entry (resource_id, environment, unit_key, value_json, origin,
                                     updated_by, updated_at)
           VALUES (?, ?, ?, ?, 'local', ?, ?)
           ON CONFLICT (resource_id, environment, unit_key) DO UPDATE SET
             value_json = excluded.value_json, origin = 'local',
             updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
          [row.id, to, unit, JSON.stringify(own[unit]), user.id, at],
        );
      }
      writeAudit(ctx.app.db, {
        actor: user.id,
        action: "policy.copyFrom",
        subject: `resource:${row.id}`,
        outcome: "ok",
        detail: { from, to, units },
      });
    });
    write();
    // An explicit act, so everything it writes is `local` and will never be overwritten by a merge.
    return json({ from, to, units, before, after });
  });
}
