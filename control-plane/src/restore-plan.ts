import { digestOf } from "../../shared/canonical.ts";
import { readBackendPool } from "../../shared/backend.ts";
import { etagOf, getResource } from "./api/common.ts";
import { boundGatewayNames } from "./api/fleet.ts";
import { globalRulesFor, resolveApi, resourceUnits } from "./globals.ts";
import { sameEffect } from "../../shared/policy-resolve.ts";
import { conflict, forbidden, notFound, type SessionCtx } from "./router.ts";
import { assertNoWithdrawal } from "./withdrawal.ts";

// A historical snapshot contains far more authority than it is safe to replay. Admit only
// operating limits with no identities, addresses, payloads, access grants or credentials.
const TUNING = ["timeoutMs", "concurrency", "circuitBreaker"] as const;

export function restorePlan(ctx: SessionCtx) {
  const operationId = ctx.params.id!;
  const db = ctx.app.db;
  const source = db.query<{ resource_id: string; application_id: string; environment: string; input_json: string }, [string]>(
    "SELECT resource_id,application_id,environment,input_json FROM operation WHERE id=? AND state='complete'",
  ).get(operationId);
  if (!source) throw notFound("A completed change is required");
  const { resource_id: id, environment } = source;
  const row = getResource(ctx, id);
  assertNoWithdrawal(db,id,environment);
  if (row.application_id !== source.application_id) throw forbidden("The publisher has changed");
  if (row.platform_role || row.kafka_topic) throw conflict("Generated Kafka routes are managed through the topic");
  if (db.query(`SELECT 1 FROM operation WHERE resource_id=? AND environment=? AND state NOT IN ('complete','superseded')`)
    .get(id,environment)) throw conflict("Wait for the current change to settle");
  const current = db.query<{revisionId: string; host: string; basePath: string; backend: string},string[]>(`
    SELECT r.revision_id revisionId, t.host, t.base_path basePath, b.backend_json backend
    FROM release r JOIN route t USING(resource_id, environment) JOIN binding b USING(resource_id, environment)
    WHERE r.resource_id=? AND r.environment=? AND r.state='converged'`).get(id,environment);
  if (!current) throw conflict("Only a live resource can have its settings restored");
  const prior = JSON.parse(source.input_json).policy as Record<string, unknown>;
  const own = Object.fromEntries(resourceUnits(db,id,environment));
  const policy: Record<string,unknown> = { ...own };
  const rules = globalRulesFor(db, id, environment);
  // Only what the owner may still set here. A limit a global rule decides now is not the owner's to
  // bring back, and one it already gives the API needs no restoring.
  const theirs = (unit: string, value: unknown) =>
    !rules.some(rule => rule.unit === unit && sameEffect(unit, rule.value, value)) &&
    !resolveApi(db, row, environment, { own: { ...policy, [unit]: value }, rules }).overruled.some(entry => entry.unit === unit);
  const changes = [];
  for (const unit of TUNING) {
    if (!Object.hasOwn(prior, unit) || !theirs(unit, prior[unit]) || digestOf([prior[unit]]) === digestOf([policy[unit]])) continue;
    changes.push({ unit, before: policy[unit] ?? null, after: prior[unit] });
    policy[unit] = prior[unit];
  }
  const backend = readBackendPool(JSON.parse(current.backend));
  const gateways = boundGatewayNames(db,id,environment);
  if (!gateways.length || !backend.pool.length) throw conflict("The live binding is incomplete");
  const snapshot = { revisionId: current.revisionId, host: current.host, basePath: current.basePath,
    backend: { ...backend }, gateways, policy: own };
  const etag = etagOf(row);
  const digest = digestOf({ operationId, environment, etag, snapshot, changes, rules });
  return { row, snapshot, body: { environment, policy, pool: backend.pool, rule: backend.rule, gateways },
    preview: { digest, etag, environment, changes } };
}
