import { digestOf } from "../../shared/canonical.ts";
import { writeAudit } from "./audit.ts";
import { nowIso } from "./db.ts";
import { emitIntegration } from "./integrations.ts";
import { admin, badRequest, conflict, json, readJson, type App, type Router } from "./router.ts";

interface Missing {
  kind: "metadata" | "subscription.request" | "kafka.request";
  subject: string;
  publisher: string;
  consumer: string | null;
  purpose: string | null;
  environment: string | null;
  parent: string;
}

// A pending row alone is insufficient for a Kafka approval. All members of the request
// must still agree on the topic, principal, purpose and applicant, and none can be decided.
function missing(app: App) {
  return app.db.query<Missing,[]>(`
    WITH wanted AS (
      SELECT 'metadata' kind, id subject, id publisher, NULL consumer, NULL purpose,
        NULL environment, id parent FROM application
      UNION ALL
      SELECT 'subscription.request', s.id, p.application_id, s.application_id, s.purpose,
        s.environment, p.id FROM subscription s JOIN product p ON p.id=s.product_id
        WHERE s.state='pending' AND s.decision_by IS NULL AND s.application_id<>p.application_id
      UNION ALL
      SELECT 'kafka.request', a.request_id, t.application_id, a.application_id, a.purpose, t.environment, t.id
        FROM kafka_access a JOIN kafka_topic t ON a.topic_id=t.id
        WHERE a.request_id IS NOT NULL GROUP BY a.request_id
        HAVING COUNT(*)=SUM(a.state='pending' AND a.decision_by IS NULL AND t.state='ready'
          AND a.application_id<>t.application_id AND a.principal IS NOT NULL)
          AND COUNT(DISTINCT a.application_id)=1 AND COUNT(DISTINCT a.topic_id)=1
          AND COUNT(DISTINCT a.principal)=1 AND COUNT(DISTINCT a.auth_type)=1
          AND COUNT(DISTINCT a.purpose)=1 AND COUNT(DISTINCT a.requested_by)=1
    )
    SELECT w.* FROM wanted w JOIN application p ON p.id=w.publisher
    WHERE NOT EXISTS (SELECT 1 FROM integration_event e WHERE e.subject=w.subject AND e.kind=w.kind
      AND e.integration=CASE WHEN w.kind='metadata' THEN 'leanix' ELSE 'skonet' END)
    ORDER BY w.kind,w.subject LIMIT 51`).all();
}

function inspect(app: App) {
  const rows = missing(app);
  return { at: nowIso(), truncated: rows.length > 50, items: rows.slice(0,50).map(row => ({
    kind: row.kind, subject: row.subject, publisher: row.publisher, environment: row.environment,
    digest: digestOf(row),
  })) };
}

const last = new WeakMap<App, ReturnType<typeof inspect>>();
export function startReconciliation(app: App) {
  const scan = () => {
    try { last.set(app, inspect(app)); }
    catch { last.delete(app); console.error("[cp] Outbox reconciliation unavailable"); }
  };
  scan();
  const timer = setInterval(scan, 60_000);
  return () => clearInterval(timer);
}

export function registerReconciliation(router: Router) {
  const path = "/api/management/admin/reconciliation";
  router.add("GET",path,admin("review integration discrepancies"),ctx => {
    const report = ctx.url.searchParams.get("refresh") === "1" ? inspect(ctx.app) : last.get(ctx.app) ?? inspect(ctx.app);
    last.set(ctx.app,report);
    return json(report);
  });
  router.add("POST",path,admin("repair a missing integration request"),async ctx => {
    const body = await readJson<{digest?:string}>(ctx,2048);
    if (typeof body?.digest !== "string") throw badRequest("Review the missing request first");
    const {app} = ctx;
    const event = app.db.transaction(() => {
      const row = missing(app).slice(0,50).find(r => digestOf(r) === body.digest);
      if (!row) throw conflict("Request changed or already exists. Refresh the report.");
      const meta = row.kind === "metadata";
      const id = emitIntegration(app,row.publisher,meta ? "leanix" : "skonet",row.kind,row.subject,
        meta ? {} : {consumer:row.consumer, publisher:row.publisher, purpose:row.purpose});
      writeAudit(app.db, {actor:ctx.user.id,action:"integration.repair",subject:row.subject,outcome:"ok",
        detail:{ event:id, kind:row.kind, publisher:row.publisher }});
      return id;
    })();
    last.delete(app);
    return json({event});
  });
}
