import { SERVED_OUTCOMES, type PollRequest, type UsageBatch } from "../../shared/telemetry.ts";
import { badRequest, type App } from "./router.ts";
import { newId } from "./db.ts";
import { activities, checkpointUsage, recordAction, restoreActivity } from "./inactivity.ts";

export function validateUsage(batch?: UsageBatch) {
  if (batch === undefined) return;
  const id = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 256;
  if (
    !batch ||
    !Number.isSafeInteger(batch.seq) ||
    batch.seq < 1 ||
    !Number.isSafeInteger(batch.check) ||
    batch.check < 0 ||
    typeof batch.more !== "boolean" ||
    typeof batch.lost !== "boolean" ||
    !Array.isArray(batch.calls) ||
    batch.calls.length > 1024 ||
    batch.calls.some(
      (c) =>
        !id(c?.api) ||
        !((c.subscription === undefined && c.product === undefined) || (id(c.subscription) && id(c.product))),
    )
  )
    throw badRequest("Invalid gateway usage batch");
}

// Upgrade compatibility only. Chart data cannot establish silence or authorize restoration.
function legacyHits(body: PollRequest, now: number) {
  const hits: [string, string, number, null][] = [];
  for (const window of body.telemetry?.windows ?? []) {
    const at = Date.parse(window.windowStart);
    if (!(at <= now)) continue;
    for (const s of window.series)
      if (
        s.resourceId &&
        s.count > 0 &&
        s.outcome !== "overflow" &&
        !(s.outcome === "ok" && s.status === 204 && !s.backendCount) &&
        (s.outcome === "upstream-error" || SERVED_OUTCOMES.includes(s.outcome) || (s.backendCount ?? 0) > 0)
      )
        hits.push([s.resourceId, s.subscriptionId ?? "", at, null]);
  }
  return hits;
}

function applyHits(app: App, target: string, env: string, hits: unknown[], dedicated: boolean, now: number) {
  if (!hits.length) return;
  // Validate both current and retired associations. Never infer a grant from a product alone.
  const changed = app.db
    .query<{ kind: string; id: string; suspended: number | null }, string[]>(
      `
    WITH calls AS MATERIALIZED (
      SELECT value->>0 AS api,value->>1 AS sub,value->>2 AS at,value->>3 AS product,
        EXISTS(SELECT 1 FROM route_gateway g WHERE g.resource_id=value->>0 AND g.target_id=?2 AND g.environment=?3) AS live
        FROM json_each(?1)
    ), hits(kind,id,at) AS (
      SELECT 'api',api,max(at) FROM calls c WHERE live OR EXISTS(
        SELECT 1 FROM usage_history h WHERE h.target_id=?2 AND h.environment=?3 AND h.api=c.api)
        GROUP BY api
      UNION ALL
      SELECT 'subscription',s.id,max(c.at) FROM calls c JOIN subscription s ON s.id=c.sub
        WHERE s.environment=?3 AND s.state='active' AND (c.product IS NULL OR c.product=s.product_id)
        AND ((live AND EXISTS(SELECT 1 FROM product_member m WHERE m.resource_id=c.api AND m.product_id=s.product_id))
        OR EXISTS(SELECT 1 FROM usage_history h WHERE h.target_id=?2 AND h.environment=?3 AND h.api=c.api AND h.product=s.product_id))
        GROUP BY s.id
    )
    UPDATE usage_activity AS u SET last_used=h.at FROM hits h
     WHERE u.kind=h.kind AND u.id=h.id AND (u.last_used IS NULL OR u.last_used<h.at)
     RETURNING kind,id,suspended`,
    )
    .all(JSON.stringify(hits), target, env);
  if (!dedicated || !changed.some((r) => r.suspended !== null)) return;
  for (const row of activities(app, now, "WHERE stage='late-use' AND last_used=?", [now])) {
    if (!changed.some((r) => r.kind === row.kind && r.id === row.id) || !row.environments) continue;
    try {
      app.db.transaction(() => restoreActivity(app, row, now, "inactivity", "late-use-restored"))();
    } catch {
      // The nested savepoint rolled back an invalid publication. Preserve the positive
      // receipt and the late-use block on all further destructive transitions.
      recordAction(app, row, "late-use-held", "inactivity");
    }
  }
}

export function observeUsage(
  app: App,
  instance: { id: string; environment: string; targetId: string },
  body: PollRequest,
  processJson: string,
  now: number,
) {
  const { db, config } = app;
  const { environment, targetId, id } = instance;
  const {
    usage,
    instance: { runId, activeDigest, activationBlocked },
  } = body;
  return db
    .transaction(() => {
      const usageCheck = db
        .query<{ generation: number }, []>("SELECT generation FROM usage_generation")
        .get()!.generation;
      let fresh = false;
      if (usage) {
        const prior =
          db
            .query<{ seq: number }, [string, string]>(
              "SELECT seq FROM usage_receipt WHERE instance_id=? AND run=?",
            )
            .get(id, runId)?.seq ?? 0;
        fresh = usage.seq > prior;
        if (fresh) {
          if (
            !prior &&
            db
              .query(
                "SELECT 1 FROM gateway_instance WHERE id=? AND observed_since IS NOT NULL AND complete_before>observed_since",
              )
              .get(id)
          )
            checkpointUsage(app, now);
          db.run("INSERT OR REPLACE INTO usage_receipt VALUES(?,?,?)", [id, runId, usage.seq]);
          if (usage.lost || usage.seq !== prior + 1)
            db.run("INSERT OR REPLACE INTO usage_hold VALUES(?,?,?)", [targetId, newId("loss"), now]);
          applyHits(
            app,
            targetId,
            environment,
            usage.calls.map((c) => [c.api, c.subscription ?? "", now, c.product ?? null]),
            true,
            now,
          );
        }
      } else applyHits(app, targetId, environment, legacyHits(body, now), false, now);

      // Checkpoint using server time. Chart watermarks and projection generation changes
      // have no bearing on the interval. A retry never extends a completed round.
      const healthy = !!usage && !!activeDigest && !activationBlocked && !usage.lost;
      const complete = healthy && fresh && !usage.more;
      const stale = new Date(now - config.instanceStaleAfterSec * 1000).toISOString();
      const pollSeq = db
        .query<{ poll_seq: number }, (string | number | null)[]>(
          `
      UPDATE gateway_instance SET
        observed_since=CASE WHEN NOT ?1 THEN NULL
          WHEN observed_since IS NULL OR last_seen_at IS NULL OR last_seen_at<?2
            OR NOT json_valid(process_json) OR process_json->>'runId' IS NOT ?3 THEN ?4 ELSE observed_since END,
        complete_before=CASE WHEN ?5 THEN ?4 WHEN ?1 AND json_valid(process_json) AND process_json->>'runId'=?3 THEN complete_before END,
        usage_ready=?5,usage_checked=CASE WHEN ?5 AND ?6<=usage_offered THEN ?6 ELSE 0 END,
        usage_offered=?7,last_seen_at=?8,config_digest=?9,process_json=?10,
        poll_seq=poll_seq+1,verified_epoch=NULL,verified_local=NULL
      WHERE id=?11 RETURNING poll_seq`,
        )
        .get(
          Number(healthy),
          stale,
          runId,
          now,
          Number(complete),
          usage?.check ?? 0,
          usageCheck,
          new Date(now).toISOString(),
          activeDigest ?? null,
          processJson,
          id,
        )!.poll_seq;
      return { pollSeq, usageCheck };
    })
    .immediate();
}
