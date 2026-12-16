import { metricsDb, metricsPartial } from "./metrics-store.ts";
import { readBackendPool } from "../../shared/backend.ts";
import { QUALITY_ACTIONS, type Check, type Consumer, type Impact, type Integration, type IntegrationPage, type TopicDependencies } from "../../shared/integrations.ts";
import { observation } from "./topic-observer.ts";
import { certificateUsable } from "./kafka-proxy.ts";
import { kafkaSimulated } from "./kafka-broker.ts";
import { policyFor } from "./config-build.ts";
import { credentialRefsIn } from "./credentials.ts";
import type { DB } from "./db.ts";
import type { App } from "./router.ts";

const PAGE = 20;
const LIMIT = 100;

export function enabledChecks(db: DB): Check[] {
  const saved = db.query<{ checks_json: string }, []>("SELECT checks_json FROM quality_profile WHERE id=1").get();
  return saved ? JSON.parse(saved.checks_json) : Object.keys(QUALITY_ACTIONS) as Check[];
}

export function evidenceStart(app: App) {
  return new Date(Date.now() - Math.min(24, app.config.telemetryRetentionHours) * 3600000).toISOString();
}

// An announcement stops following a resource when either end changes hands. A previous owner
// cannot direct a new owner's subscribers to an arbitrary replacement.
export function latestNotice(db: DB, id: string, environment: string) {
  return db.query<NonNullable<Impact["notice"]>, string[]>(`SELECT n.id, n.successor_id successorId,
    s.name || ' ' || s.api_version name, n.target_date targetDate
    FROM migration_notice n JOIN resource r ON r.id=n.resource_id AND r.application_id=n.publisher
    JOIN resource s ON s.id=n.successor_id AND s.application_id=n.publisher AND s.lifecycle='active'
    JOIN release l ON l.resource_id=s.id AND l.environment=n.environment AND l.state='converged'
    WHERE n.resource_id=? AND n.environment=? ORDER BY n.created_at DESC, n.rowid DESC LIMIT 1`).get(id, environment);
}

/** Subscription identity is only meaningful together with its resource and environment.
 * A missing bucket is unknown, even when some other subscriber sent traffic. */
export function impact(db: DB, id: string, environment: string, since: string, consumer: string | null = null): Impact {
  const notice = latestNotice(db, id, environment);
  const evidence = metricsPartial(db) ? [] : metricsDb(db).query(`
    SELECT subscription_id, SUM(count) requests, MAX(window_start) lastWindow
    FROM telemetry_rollup WHERE resource_id=? AND environment=? AND window_start>=? AND window_start<=?
    GROUP BY subscription_id`).all(id,environment,since,new Date().toISOString());
  const rows = db.query<Omit<Consumer, "acknowledged" | "successorAccess"> & { acknowledged: number; successorAccess: number }, (string | null)[]>(`
    WITH evidence AS (
      SELECT value->>'subscription_id' subscription_id, value->>'requests' requests,
             value->>'lastWindow' lastWindow FROM json_each(?)
    )
    SELECT s.id, a.id applicationId, a.name, p.name product, s.state, e.requests, e.lastWindow,
      EXISTS(SELECT 1 FROM migration_receipt WHERE application_id=a.id AND notice_id=?) acknowledged,
      EXISTS(SELECT 1 FROM product_member pm JOIN subscription next ON next.product_id=pm.product_id
        WHERE pm.resource_id=? AND next.environment=s.environment AND next.application_id=a.id
        AND next.state='active') successorAccess
    FROM product_member m JOIN product p ON p.id=m.product_id JOIN subscription s ON s.product_id=p.id
    JOIN application a ON a.id=s.application_id LEFT JOIN evidence e ON e.subscription_id=s.id
    WHERE m.resource_id=? AND s.environment=? AND s.state IN ('active','activating','pending','revoking')
      AND (? IS NULL OR a.id=?) ORDER BY s.state='active' DESC, e.requests DESC, a.name, s.id LIMIT ${LIMIT+1}`)
    .all(JSON.stringify(evidence), notice?.id ?? null, notice?.successorId ?? null,
      id, environment, consumer, consumer);
  return { since, notice, truncated: rows.length > LIMIT, consumers: rows.slice(0, LIMIT).map(row => ({
    ...row, acknowledged: !!row.acknowledged, successorAccess: !!row.successorAccess,
  })) };
}

interface Resource {
  id: string; kind: string; name: string; publisher: string; owner: string; sourceId: string | null;
  topic: string | null; lifecycle: string; documented: number; staffed: number; live: number;
  routed: number; backend: string | null;
}

function describe(db: DB, row: Resource, environment: string, since: string, scope: string | null, checks: Check[]): Integration {
  const managed = !scope || row.owner === scope;
  const { id, kind, name, publisher, owner, topic, sourceId } = row;
  const base = { id, kind, name, publisher, owner, managed, ...impact(db, id, environment, since, managed ? null : scope) };
  if (!managed) return { ...base, topic: null, sourceId: null, origins: [], references: [], products: [], quality: null };

  const pool = readBackendPool(JSON.parse(row.backend ?? "{}"));
  const origins = pool.pool.map(entry => {
    try { return new URL(entry.url).origin; } catch { return "Invalid backend"; }
  });
  const policy = policyFor(db, id, environment);
  const references = credentialRefsIn(policy).map(ref => "Credential " + ref);
  if (pool.clientCertRef) references.push("Certificate " + pool.clientCertRef);
  const products = db.query<{name: string}, [string]>(`SELECT p.name FROM product p
    JOIN product_member m ON p.id=m.product_id WHERE m.resource_id=? AND p.lifecycle='active'
    ORDER BY p.name LIMIT ${LIMIT+1}`).all(id);
  const errors = metricsPartial(db) ? null : metricsDb(db).query<{ failures: number | null }, string[]>(`SELECT SUM(CASE WHEN status>=500 THEN count ELSE 0 END) failures
    FROM telemetry_rollup WHERE resource_id=? AND environment=? AND window_start>=? AND window_start<=?`)
    .get(id, environment, since, new Date().toISOString())?.failures;
  const results: Record<Check, boolean | null> = {
    ownership: !!row.staffed, documentation: !!row.documented, contract: !!row.live,
    policy: Object.keys(policy).length > 0, reliability: errors == null ? null : errors === 0,
    operations: !!row.routed && origins.length > 0, lifecycle: row.lifecycle === "active", consumers: products.length > 0,
  };
  return { ...base, sourceId, topic, origins, references, products: products.slice(0, LIMIT).map(p => p.name),
    truncated: base.truncated || products.length > LIMIT,
    quality: { passed: checks.filter(k => results[k]).length, total: checks.length,
      findings: checks.filter(k => results[k] === false), unknown: checks.filter(k => results[k] === null) } };
}

export function integrationPage(app: App, scope: string | null, environment: string, page: number): IntegrationPage {
  const db = app.db;
  const checks = enabledChecks(db);
  const since = evidenceStart(app);
  const rows = db.query<Resource, (string | number | null)[]>(`SELECT r.id, r.kind, r.name || ' ' || r.api_version name,
    r.application_id owner, a.name publisher, json_extract(r.generated_from,'$.resourceId') sourceId, r.kafka_topic topic, r.lifecycle,
    length(trim(coalesce(r.docs_url,'') || coalesce(r.description,'')))>0 documented,
    EXISTS(SELECT 1 FROM membership WHERE application_id=a.id) staffed,
    EXISTS(SELECT 1 FROM release WHERE resource_id=r.id AND environment=? AND state='converged') live,
    EXISTS(SELECT 1 FROM route WHERE resource_id=r.id AND environment=?) routed, b.backend_json backend
    FROM resource r JOIN application a ON a.id=r.application_id
    LEFT JOIN binding b ON b.resource_id=r.id AND b.environment=?
    WHERE (? IS NULL OR a.id=? OR EXISTS(SELECT 1 FROM product_member m JOIN subscription s ON s.product_id=m.product_id
      WHERE m.resource_id=r.id AND s.application_id=? AND s.environment=? AND s.state IN ('pending','activating','active','revoking')))
    ORDER BY r.name, r.id LIMIT ? OFFSET ?`)
    .all(environment, environment, environment, scope, scope, scope, environment, PAGE+1, page*PAGE);
  const topics = db.query<Omit<TopicDependencies,"grants"|"truncated"|"simulated"|"observation"|"certificateUsable"> & { owner: string }, (string | number | null)[]>(`
    SELECT t.id, t.name, a.name publisher, t.state, t.partitions, t.application_id owner, t.certificate_id certificate
    FROM kafka_topic t JOIN application a ON a.id=t.application_id
    WHERE t.environment=? AND t.state<>'deleted' AND (? IS NULL OR a.id=? OR EXISTS(
      SELECT 1 FROM kafka_access g WHERE g.topic_id=t.id AND g.application_id=? AND g.state IN ('pending','activating','active','revoking')))
    ORDER BY t.name, t.id LIMIT ? OFFSET ?`).all(environment, scope, scope, scope, PAGE+1, page*PAGE);
  return { checks, environment, more: rows.length > PAGE || topics.length > PAGE,
    resources: rows.slice(0, PAGE).map(r => describe(db, r, environment, since, scope, checks)),
    topics: topics.slice(0, PAGE).map(({owner, ...t}) => {
      const managed = !scope || owner === scope;
      const grants = db.query<TopicDependencies["grants"][number], (string | null)[]>(`SELECT a.name, g.operation, g.state
        FROM kafka_access g JOIN application a ON a.id=g.application_id WHERE g.topic_id=? AND (? IS NULL OR a.id=?)
        AND g.state IN ('pending','activating','active','revoking') ORDER BY a.name, g.operation, g.id LIMIT ${LIMIT+1}`)
        .all(t.id, managed ? null : scope, scope);
      return { ...t, certificate: managed ? t.certificate : null, simulated: kafkaSimulated(app,environment),
        certificateUsable: managed ? certificateUsable(db,t.certificate,{ application_id: owner, environment }) : null,
        observation: managed ? observation(app,t.id) : null, grants: grants.slice(0,LIMIT), truncated: grants.length > LIMIT };
    }) };
}
