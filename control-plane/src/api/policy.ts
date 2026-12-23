import { readSource, type StoredText } from "../revision-source.ts";
import { AUTH_UNITS, lintDocument, POLICY_UNITS, validateDocument } from "../../../shared/policy.ts";
import { canBeStricter } from "../../../shared/policy-effects.ts";
import { defaultOwnerMay, OWNER_MAY, resolvePolicy, type OwnerMay } from "../../../shared/policy-resolve.ts";
import type { AffectedApi, RuleImpact } from "../../../shared/global-rules.ts";
import { writeAudit } from "../audit.ts";
import { can } from "../auth.ts";
import { newId, nowIso } from "../db.ts";
import { displayNames } from "../principals.ts";
import { globalValueErrors, newlySkipped } from "../policy-authority.ts";
import { consumerView, policyView } from "../policy-view.ts";
import {
  exceptionsIn,
  isOpen,
  policyFacts,
  resolveEnvironment,
  resourcesInEnvironment,
  resourceUnits,
  storedRules,
  unitTitle,
  writeException,
  writeRules,
  type ResolvedApi,
  type RuleException,
  type StoredRule,
} from "../globals.ts";
import { boundGatewayNames } from "./fleet.ts";
import { nginxErrors } from "../nginx.ts";
import { admin, badRequest, conflict, HttpError, json, notFound, READ, readJson, Router, type Ctx } from "../router.ts";
import { assertEnvironment, environmentOf, getResource, resourceOwner } from "./common.ts";

/**
 * Global rules and the governance reads that go with them (api-policy-controls).
 *
 * A global rule outranks every API's own policy in its environment, so every write here answers the
 * same question first: what would it change, for which API. `changeRules` resolves the whole
 * environment as it is and as it would be, and everything it reports is the difference between the two.
 *
 *  - a change that would take an API out of service — its document would be refused — is refused;
 *  - one that changes who can call an API, or that cannot run on some, needs `confirm: true` from
 *    somebody who has seen the list. The security decision is the administrator's, and it is made
 *    knowingly rather than prevented;
 *  - `dryRun: true` answers with the list and writes nothing.
 *
 * Rules are never promoted. Copying them between environments is an explicit act of its own, because
 * the two environments differ in exactly the ways a global rule is used to express.
 */

const WHO = admin("global rules are admin-only: they change every API in the environment at once");

interface Confirmation {
  dryRun?: boolean;
  confirm?: boolean;
}

const nameOf = (api: { name: string; api_version: string }) => `${api.name} ${api.api_version}`;
const affected = (api: ResolvedApi): AffectedApi => ({ resourceId: api.id, resourceName: nameOf(api) });
const authentication = (api: ResolvedApi) => {
  const document = api.policy.document as Record<string, unknown>;
  return JSON.stringify(AUTH_UNITS.map((unit) => document[unit] ?? null));
};

function impactOf(
  ctx: Ctx,
  environment: string,
  was: ResolvedApi[],
  now: ResolvedApi[],
  rules: StoredRule[],
): RuleImpact {
  const before = new Map(was.map((api) => [api.id, api]));
  const unitOf = new Map([...storedRules(ctx.app.db, environment), ...rules].map((rule) => [rule.id, rule.unit]));
  const impact: RuleImpact = {
    apis: now.length, changed: 0, conflicts: [], callers: [], skipped: [], overruled: [], shadowed: [], notes: [], needsConfirmation: false,
  };
  const problems = (api: ResolvedApi) =>
    validateDocument(api.policy.document as Record<string, unknown>, { kind: api.kind, resolved: true });
  for (const api of now) {
    const previous = before.get(api.id)!;
    for (const entry of newlySkipped(api.policy, previous.policy)) {
      impact.skipped.push({ ...affected(api), unit: entry.unit, reason: entry.reason });
    }
    const known = new Set(previous.policy.overruled.map((entry) => JSON.stringify([entry.unit, entry.target])));
    for (const entry of api.policy.overruled) {
      if (known.has(JSON.stringify([entry.unit, entry.target]))) continue;
      impact.overruled.push({ ...affected(api), unit: entry.unit, label: entry.label, ruleUnit: entry.ruleUnit, why: entry.why });
    }
    if (JSON.stringify(previous.policy.document) === JSON.stringify(api.policy.document)) continue;
    impact.changed++;
    const { document } = api.policy;
    if (authentication(previous) !== authentication(api)) {
      impact.callers.push({ ...affected(api), how: isOpen(document as Record<string, unknown>) ? "open" : "changed" });
    }
    const standing = new Set(problems(previous));
    const errors = problems(api).filter((problem) => !standing.has(problem));
    if (errors.length === 0) {
      errors.push(...nginxErrors(ctx.app.config, environment, boundGatewayNames(ctx.app.db, api.id, environment), api.kind, document));
    }
    if (errors.length > 0) impact.conflicts.push({ ...affected(api), errors });
  }
  // Between the rules themselves, whatever any API adds.
  const alone = (list: StoredRule[]) => resolvePolicy({ global: list.filter((rule) => rule.enabled), own: {} }).shadowed;
  const stood = new Set(alone(storedRules(ctx.app.db, environment)).map((entry) => JSON.stringify([entry.rule, entry.label, entry.by])));
  for (const entry of alone(rules)) {
    if (stood.has(JSON.stringify([entry.rule, entry.label, entry.by]))) continue;
    impact.shadowed.push({ unit: unitOf.get(entry.rule)!, label: entry.label, by: entry.by === null ? null : unitOf.get(entry.by)! });
  }
  impact.needsConfirmation = impact.callers.length > 0 || impact.skipped.length > 0;
  return impact;
}

const list = (entries: AffectedApi[]) =>
  [...new Set(entries.map((entry) => entry.resourceName))].slice(0, 5).join(", ") +
  (new Set(entries.map((entry) => entry.resourceId)).size > 5 ? " and more" : "");

/** Judges a change to an environment's rules or exceptions, and makes it when it may be made. */
function changeRules(
  ctx: Ctx,
  environment: string,
  asked: Confirmation,
  next: { rules: StoredRule[]; exceptions?: Map<string, RuleException[]>; notes?: string[] },
  write: () => void,
  audit: { action: string; detail: Record<string, unknown> },
  answer: () => Record<string, unknown> = () => ({}),
): Response {
  const { db } = ctx.app;
  const current = exceptionsIn(db, environment);
  const impact = impactOf(
    ctx,
    environment,
    resolveEnvironment(db, environment, storedRules(db, environment), current),
    resolveEnvironment(db, environment, next.rules, next.exceptions ?? current),
    next.rules,
  );
  impact.notes = next.notes ?? [];
  if (asked.dryRun) return json({ environment, impact, applied: false });
  if (impact.conflicts.length > 0) {
    const first = impact.conflicts[0]!;
    throw new HttpError(
      409,
      "Conflict",
      `This would leave ${impact.conflicts.length} API(s) with a policy the gateway refuses, starting with ` +
        `${first.resourceName}: ${first.errors.join("; ")}`,
      { impact },
    );
  }
  if (impact.needsConfirmation && asked.confirm !== true) {
    const open = impact.callers.filter((entry) => entry.how === "open");
    const changed = impact.callers.filter((entry) => entry.how === "changed");
    throw new HttpError(
      409,
      "Conflict",
      [
        open.length > 0 ? `${open.length} API(s) could be called without any credential: ${list(open)}` : null,
        changed.length > 0 ? `${changed.length} API(s) would ask their callers for something else: ${list(changed)}` : null,
        impact.skipped.length > 0 ? `a rule cannot run on ${list(impact.skipped)}: ${impact.skipped[0]!.reason}` : null,
      ].filter(Boolean).join(". ") + ". Confirm to go ahead",
      { impact, confirmable: true },
    );
  }
  db.transaction(() => {
    write();
    writeAudit(db, {
      actor: ctx.user!.id,
      action: audit.action,
      subject: `environment:${environment}`,
      outcome: "ok",
      detail: { environment, ...audit.detail },
    });
  })();
  return json({ environment, impact, applied: true, ...answer() });
}

/** What a rule costs or risks that the list of APIs does not show. The decision stays the administrator's. */
function notesFor(unit: string): string[] {
  if (unit === "backendAuth") {
    return [
      "Every backend in this environment will receive this credential, and an API's owner chooses its backend's address.",
    ];
  }
  if (unit === "rewrite" || unit === "kafkaProduce") {
    return ["This rule writes the path that reaches the backend, so it suits only APIs whose backends share that path."];
  }
  return [];
}

function readRule(ctx: Ctx, unit: string, body: { value?: unknown; ownerMay?: unknown }, was?: StoredRule): Pick<StoredRule, "value" | "ownerMay"> {
  const value = body.value === undefined ? was?.value : body.value;
  const errors = globalValueErrors(ctx.app, { unit, value });
  if (errors.length > 0) throw badRequest(errors.join("; "));
  const ownerMay = body.ownerMay === undefined ? (was?.ownerMay ?? defaultOwnerMay(unit)) : body.ownerMay;
  if (!OWNER_MAY.includes(ownerMay as OwnerMay)) throw badRequest(`ownerMay: ${OWNER_MAY.join(", ")}`);
  if (ownerMay === "stricter" && !canBeStricter(unit)) {
    throw badRequest(`ownerMay: no value of ${unit} is stricter than another, so it is fixed or may be replaced`);
  }
  return { value, ownerMay: ownerMay as OwnerMay };
}

function ruleOf(ctx: Ctx): { environment: string; rules: StoredRule[]; rule: StoredRule } {
  const row = ctx.app.db
    .query<{ environment: string }, [string]>("SELECT environment FROM global_rule WHERE id = ?")
    .get(ctx.params.ruleId!);
  if (!row) throw notFound("This global rule no longer exists");
  const rules = storedRules(ctx.app.db, row.environment);
  return { environment: row.environment, rules, rule: rules.find((entry) => entry.id === ctx.params.ruleId)! };
}

const flags = (ctx: Ctx): Confirmation => ({
  dryRun: ctx.url.searchParams.get("dryRun") === "1",
  confirm: ctx.url.searchParams.get("confirm") === "1",
});

/** `"false"` is a true value: read as one, a rule asked to be off was stored as on. */
function assertFlag(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== "boolean") throw badRequest(`${field}: expected true or false`);
}

export function registerPolicyRoutes(router: Router): void {
  // ---------------------------------------------------------------- global rules

  router.add("GET", "/api/policy/global", READ, (ctx) => {
    const { db } = ctx.app;
    const environment = environmentOf(ctx);
    const rules = storedRules(db, environment);
    const exceptions = [...exceptionsIn(db, environment).values()].flat();
    const facts = policyFacts(db, environment);
    const apis = new Map(resourcesInEnvironment(db, environment).map((api) => [api.id, nameOf(api)]));
    const nameFor = (id: string) => {
      const known = apis.get(id);
      if (known) return known;
      const row = db.query<{ name: string; api_version: string }, [string]>("SELECT name, api_version FROM resource WHERE id = ?").get(id);
      return row ? nameOf(row) : id;
    };
    // Resolved here because a member may read this screen and may not read the directory, so the
    // browser has no way to turn an id into a person (`[P2-03]`, as the audit log does).
    const names = displayNames(db, [...rules.map((rule) => rule.updatedBy), ...exceptions.map((entry) => entry.createdBy)]);
    const alone = resolvePolicy({ global: rules.filter((rule) => rule.enabled), own: {} });
    return json({
      environment,
      rules: rules.map((rule) => ({
        id: rule.id,
        unit: rule.unit,
        value: rule.value,
        ownerMay: rule.ownerMay,
        enabled: rule.enabled,
        updatedByName: names.get(rule.updatedBy) ?? rule.updatedBy,
        updatedAt: rule.updatedAt,
        // Whether the rule does what it says: what it holds down, and where it does not reach.
        overrules: [...facts.values()].filter((entry) => entry.overruled.has(rule.id)).length,
        skipped: [...facts].flatMap(([id, entry]) =>
          entry.skipped.filter((skip) => skip.rule === rule.id).map((skip) => ({ resourceId: id, resourceName: nameFor(id), reason: skip.reason })),
        ),
        shadowed: alone.shadowed
          .filter((entry) => entry.rule === rule.id)
          .map((entry) => ({ label: entry.label, by: rules.find((other) => other.id === entry.by)?.unit ?? null })),
        exceptions: exceptions
          .filter((entry) => entry.rule === rule.id)
          .map((entry) => ({
            resourceId: entry.resourceId,
            resourceName: nameFor(entry.resourceId),
            kind: entry.kind,
            value: entry.value,
            reason: entry.reason,
            createdByName: names.get(entry.createdBy) ?? entry.createdBy,
            createdAt: entry.createdAt,
          })),
      })),
      affectedResources: apis.size,
      types: POLICY_UNITS.map((unit) => ({ unit, canBeStricter: canBeStricter(unit), ownerMay: defaultOwnerMay(unit) })),
      warnings: lintDocument(alone.document as Record<string, unknown>, { environment }),
      canEdit: ctx.user?.isAdmin === true,
    });
  });

  router.add("POST", "/api/policy/global/rules", WHO, async (ctx) => {
    const environment = environmentOf(ctx);
    const body = await readJson<Confirmation & { unit?: string; value?: unknown; ownerMay?: unknown; enabled?: boolean }>(ctx);
    const unit = body.unit ?? "";
    assertFlag(body.enabled, "enabled");
    if (!POLICY_UNITS.includes(unit as never)) throw badRequest(`unit: unknown policy "${unit}" (known: ${POLICY_UNITS.join(", ")})`);
    const rule: StoredRule = {
      id: newId("rule"), unit, ...readRule(ctx, unit, body), enabled: body.enabled !== false, updatedBy: ctx.user.id, updatedAt: nowIso(),
    };
    // At the end, where it wins over every rule already there. The administrator moves it if it should not.
    const rules = [...storedRules(ctx.app.db, environment), rule];
    return changeRules(
      ctx, environment, body, { rules, notes: notesFor(unit) },
      () => writeRules(ctx.app.db, environment, rules),
      { action: "global-rule.add", detail: { rule: rule.id, unit, value: rule.value, ownerMay: rule.ownerMay } },
      () => ({ rule }),
    );
  });

  router.add("PUT", "/api/policy/global/rules/:ruleId", WHO, async (ctx) => {
    const body = await readJson<Confirmation & { value?: unknown; ownerMay?: unknown; enabled?: boolean }>(ctx);
    assertFlag(body.enabled, "enabled");
    const { environment, rules, rule } = ruleOf(ctx);
    const next: StoredRule = {
      ...rule, ...readRule(ctx, rule.unit, body, rule), enabled: body.enabled ?? rule.enabled, updatedBy: ctx.user.id, updatedAt: nowIso(),
    };
    const after = rules.map((entry) => (entry === rule ? next : entry));
    return changeRules(
      ctx, environment, body, { rules: after, notes: notesFor(rule.unit) },
      () => writeRules(ctx.app.db, environment, after),
      {
        action: "global-rule.set",
        detail: { rule: rule.id, unit: rule.unit, value: next.value, ownerMay: next.ownerMay, enabled: next.enabled },
      },
      () => ({ rule: next }),
    );
  });

  router.add("DELETE", "/api/policy/global/rules/:ruleId", WHO, (ctx) => {
    const { environment, rules, rule } = ruleOf(ctx);
    const after = rules.filter((entry) => entry !== rule);
    return changeRules(
      ctx, environment, flags(ctx), { rules: after },
      () => writeRules(ctx.app.db, environment, after),
      { action: "global-rule.delete", detail: { rule: rule.id, unit: rule.unit, value: rule.value } },
    );
  });

  /** The order decides which of two rules wins where they touch the same thing: the later one. */
  router.add("POST", "/api/policy/global/order", WHO, async (ctx) => {
    const environment = environmentOf(ctx);
    const body = await readJson<Confirmation & { rules?: string[] }>(ctx);
    const rules = storedRules(ctx.app.db, environment);
    const ids = Array.isArray(body.rules) ? body.rules : [];
    const after = ids.flatMap((id) => rules.find((rule) => rule.id === id) ?? []);
    if (after.length !== rules.length || new Set(ids).size !== rules.length) {
      throw conflict("The global rules have changed. Refresh and order them again");
    }
    return changeRules(
      ctx, environment, body, { rules: after },
      () => writeRules(ctx.app.db, environment, after),
      { action: "global-rule.order", detail: { order: after.map((rule) => rule.unit) } },
    );
  });

  /**
   * One rule, one API: switched off or given another value, with a reason. Kept apart from the API's
   * own policy, so its owner cannot edit it and a promotion cannot carry it.
   */
  router.add("PUT", "/api/policy/global/rules/:ruleId/exceptions/:id", WHO, async (ctx) => {
    const body = await readJson<Confirmation & { kind?: string; value?: unknown; reason?: string }>(ctx);
    const { environment, rules, rule } = ruleOf(ctx);
    const resource = getResource(ctx, ctx.params.id!);
    if (body.kind !== "off" && body.kind !== "value") throw badRequest('kind: "off" or "value"');
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!reason || reason.length > 500) throw badRequest("reason: say why this API is different, in up to 500 characters");
    if (body.kind === "value") {
      const errors = globalValueErrors(ctx.app, { unit: rule.unit, value: body.value }, resource.application_id);
      if (errors.length > 0) throw badRequest(errors.join("; "));
    }
    const entry: RuleException = {
      rule: rule.id, resourceId: resource.id, kind: body.kind, ...(body.kind === "value" ? { value: body.value } : {}),
      reason, createdBy: ctx.user.id, createdAt: nowIso(),
    };
    const exceptions = exceptionsIn(ctx.app.db, environment);
    exceptions.set(resource.id, [...(exceptions.get(resource.id) ?? []).filter((other) => other.rule !== rule.id), entry]);
    return changeRules(
      ctx, environment, body, { rules, exceptions },
      () => writeException(ctx.app.db, entry),
      { action: "global-rule.exception", detail: { rule: rule.id, unit: rule.unit, resource: resource.id, kind: entry.kind, value: entry.value, reason } },
    );
  });

  router.add("DELETE", "/api/policy/global/rules/:ruleId/exceptions/:id", WHO, (ctx) => {
    const { environment, rules, rule } = ruleOf(ctx);
    const resourceId = ctx.params.id!;
    const exceptions = exceptionsIn(ctx.app.db, environment);
    const held = exceptions.get(resourceId) ?? [];
    if (!held.some((entry) => entry.rule === rule.id)) throw notFound("This API has no exception from that rule");
    exceptions.set(resourceId, held.filter((entry) => entry.rule !== rule.id));
    return changeRules(
      ctx, environment, flags(ctx), { rules, exceptions },
      () => ctx.app.db.run("DELETE FROM global_rule_exception WHERE rule_id = ? AND resource_id = ?", [rule.id, resourceId]),
      { action: "global-rule.exception-end", detail: { rule: rule.id, unit: rule.unit, resource: resourceId } },
    );
  });

  /**
   * One environment's rules in another. The first rule of a type there replaces the first of that type
   * here, the second the second, and what is left over is added at the end. A rule only this environment
   * has is left alone, and so are the exceptions: a copy is not a synchronisation, and silently deleting
   * somebody's PROD-only rule would be the worse default.
   */
  router.add("POST", "/api/policy/global/copy-from", WHO, async (ctx) => {
    const environment = environmentOf(ctx);
    const body = await readJson<Confirmation & { from?: string }>(ctx);
    const from = assertEnvironment(ctx.app.config, body.from ?? "");
    if (from === environment) throw badRequest("from: must be a different environment");
    const after = [...storedRules(ctx.app.db, environment)];
    const used = new Set<string>();
    const changes: Array<{ unit: string; before: unknown; after: unknown }> = [];
    for (const source of storedRules(ctx.app.db, from)) {
      const at = after.findIndex((rule) => rule.unit === source.unit && !used.has(rule.id));
      const here = after[at];
      const same = here && JSON.stringify([here.value, here.ownerMay, here.enabled]) === JSON.stringify([source.value, source.ownerMay, source.enabled]);
      const rule = same ? here : { ...source, id: here?.id ?? newId("rule"), updatedBy: ctx.user.id, updatedAt: nowIso() };
      used.add(rule.id);
      if (same) continue;
      changes.push({ unit: source.unit, before: here?.value, after: source.value });
      if (here) after[at] = rule;
      else after.push(rule);
    }
    const response = changeRules(
      ctx, environment, body, { rules: after },
      () => writeRules(ctx.app.db, environment, after),
      { action: "global-rule.copy", detail: { from, units: changes.map((change) => change.unit) } },
    );
    return json({ ...((await response.json()) as object), from, changes });
  });

  // ---------------------------------------------------------------- one API's policy

  router.add("GET", "/api/resources/:id/policy/effective", READ, (ctx) => {
    const row = getResource(ctx, ctx.params.id!);
    const environment = environmentOf(ctx);
    const view = policyView(ctx.app.db, row, environment, Object.fromEntries(resourceUnits(ctx.app.db, row.id, environment)));
    return json({ environment, ...(can(ctx.user, row.application_id) ? view : consumerView(view)) });
  });

  // ---------------------------------------------------------------- validation governance

  /**
   * Every API in the estate that is not validating at the default, with the reason its owner gave. The
   * list design section 5.1 asks for: a downgrade is allowed, and being on this list is the price. It
   * lists what runs, so an API a global rule keeps blocking is not on it, and one a global rule
   * downgrades is.
   */
  router.add("GET", "/api/validation/downgrades", READ, (ctx) => {
    const { db } = ctx.app;
    const asked = ctx.url.searchParams.get("environment");
    const items = (asked === null ? ctx.app.config.promotionChain : [assertEnvironment(ctx.app.config, asked)]).flatMap((environment) => {
      const facts = policyFacts(db, environment);
      const rules = new Map(storedRules(db, environment).map((rule) => [rule.id, rule]));
      return resourcesInEnvironment(db, environment).flatMap((resource) => {
        const { downgraded } = facts.get(resource.id) ?? {};
        if (!downgraded) return [];
        const own = db
          .query<{ updated_by: string; updated_at: string }, [string, string]>(
            "SELECT updated_by, updated_at FROM policy_entry WHERE resource_id = ? AND environment = ? AND unit_key = 'validate'",
          )
          .get(resource.id, environment);
        const rule = downgraded.rule === null ? undefined : rules.get(downgraded.rule);
        return [{
          resourceId: resource.id,
          resourceName: nameOf(resource),
          kind: resource.kind,
          environment,
          request: downgraded.request,
          response: downgraded.response ?? "disabled",
          downgradeReason: downgraded.reason ?? null,
          global: rule !== undefined,
          updatedBy: rule?.updatedBy ?? own?.updated_by ?? "",
          updatedAt: rule?.updatedAt ?? own?.updated_at ?? "",
        }];
      });
    });
    const names = displayNames(db, items.map((item) => item.updatedBy));
    // Operations that cannot be validated at all, whatever the state — an unsupported schema
    // keyword or a WSDL construct outside the implemented subset. Different from a downgrade
    // somebody chose, and listed separately for that reason (plan `[R1-14]`, `[R1-15]`).
    //
    // One row per (API, operation), from that API's **newest** revision. It used to join every
    // revision, so an API edited three times listed the same unvalidatable operation three times
    // with nothing on the row to tell the copies apart (finding 12) — and the older copies were
    // stale anyway: whether an operation can be validated is a fact about the definition in force,
    // and a fixed contract should leave this list rather than sit in it beside its own fix.
    const unvalidatable = ctx.app.db
      .query<
        { resource_id: string; resource_name: string; api_version: string; index_json: StoredText },
        []
      >(
        `SELECT v.resource_id, r.name AS resource_name, r.api_version, v.index_json
           FROM revision v JOIN resource r ON r.id = v.resource_id
          WHERE v.index_json IS NOT NULL
            AND v.rev = (SELECT MAX(rev) FROM revision WHERE resource_id = v.resource_id)
          ORDER BY r.name, r.api_version`,
      )
      .all()
      .flatMap((row) => {
        let operations: Array<{ id: string; schemaState: string }>;
        try {
          operations = JSON.parse(readSource(row.index_json));
        } catch {
          return [];
        }
        return operations
          .filter((operation) => operation.schemaState !== "ok")
          .map((operation) => ({
            resourceId: row.resource_id,
            resourceName: `${row.resource_name} ${row.api_version}`,
            operationId: operation.id,
            schemaState: operation.schemaState,
          }));
      });

    return json({ items: items.map((item) => ({ ...item, updatedByName: names.get(item.updatedBy) ?? item.updatedBy })), unvalidatable });
  });
}
