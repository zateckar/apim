import {metricsPartial} from "../metrics-store.ts";
import { objective, prometheus } from "../../../shared/objectives.ts";
import { backupHealth } from "../backup-schedule.ts";
import { CONFIG_VERSION, DIAGNOSTIC_POLL_VERSION } from "../../../shared/config-doc.ts";
import { evidenceStart } from "../integration-map.ts";
import { pollRollout, type RolloutMode } from "../poll-rollout.ts";
import { writeAudit } from "../audit.ts";
import { admin, badRequest, conflict, json, readJson, Router, type Ctx } from "../router.ts";
import { assertEnvironment } from "./common.ts";
import { healthFor } from "./fleet.ts";
import { emptyTotals, fold, MAX_SCANNED_ROWS, rowsFor, summarise } from "./telemetry.ts";

function blockers(ctx: Ctx, environment: string, fleet: ReturnType<typeof healthFor>) {
  const issues: string[] = [];
  if (!fleet?.inSync) issues.push("Replica convergence incomplete");
  if (fleet?.configErrors) issues.push("Configuration errors");
  if (fleet?.paused) issues.push("Gateway paused");
  if (fleet?.instances.some(i => !i.revoked && i.activationBlocked)) issues.push("Replica activation blocked");
  if (ctx.app.db.query(`SELECT 1 FROM subscription WHERE environment=? AND state='revoking'
    UNION ALL SELECT 1 FROM kafka_access a JOIN kafka_topic t ON a.topic_id=t.id
    WHERE t.environment=? AND a.state='revoking' LIMIT 1`).get(environment,environment)) issues.push("Revocations outstanding");
  return issues;
}

export function registerObjectives(router: Router) {
  router.add("PUT", "/api/management/admin/poll-rollout", admin("change the poll rollout"), async ctx => {
    const body = await readJson<{mode?:RolloutMode; revision?:number}>(ctx,2048);
    const environment = assertEnvironment(ctx.app.config, ctx.url.searchParams.get("environment") ?? "");
    const mode = body?.mode;
    if (mode !== "automatic" && mode !== "paused" && mode !== "rollback") throw badRequest("Choose a rollout mode");
    const db = ctx.app.db;
    return db.transaction(() => {
      const current = pollRollout(db,environment);
      if (current.revision !== body.revision) throw conflict("Rollout changed. Refresh first.");
      if (current.mode === mode) return json({mode, revision: current.revision});
      const fleet = healthFor(ctx,environment);
      const issues = blockers(ctx,environment,fleet);
      if (mode === "automatic" && issues.length) throw conflict(issues.join(", "));
      const pinned = mode === "paused" && current.mode !== "rollback" ? fleet?.instances
        .filter(i => !i.revoked && i.process?.offeredPollVersion === DIAGNOSTIC_POLL_VERSION)
        .map(i => i.id) ?? [] : [];
      const revision = current.revision + 1;
      db.run("INSERT OR REPLACE INTO poll_rollout(environment,revision,mode,pinned_json) VALUES(?,?,?,?)",
        [environment,revision,mode,JSON.stringify(pinned)]);
      writeAudit(db,{actor:ctx.user.id,action:"gateway.rollout",subject:"environment:"+environment,
        outcome:"ok",detail:{mode,revision,previous:current.mode,pinned:pinned.length}});
      return json({mode, revision});
    })();
  });
  router.add("GET", "/api/management/admin/objectives", admin("inspect service objectives and rollout readiness"), ctx => {
    const environment = assertEnvironment(ctx.app.config, ctx.url.searchParams.get("environment") ?? "");
    const candidate = Number(ctx.url.searchParams.get("candidateWire") ?? CONFIG_VERSION);
    if (!Number.isSafeInteger(candidate) || candidate < 1) throw badRequest("Expected a positive gateway wire version");
    const db = ctx.app.db;
    const since = evidenceStart(ctx.app);
    const now = new Date().toISOString();
    const rows = rowsFor(ctx,environment,since,now);
    const traffic = summarise(rows.reduce(fold, emptyTotals()));
    const partial = metricsPartial(db) || rows.length >= MAX_SCANNED_ROWS;
    const serverErrors = rows.reduce((sum,r) => sum + (r.status >= 500 ? r.count : 0), 0);
    const changes = db.query<{ completed: number; total: number; promotions: number; promoted: number; meanMs: number | null },string[]>(`
      SELECT COUNT(*) total, COUNT(*) FILTER(WHERE state='complete') completed,
        COUNT(*) FILTER(WHERE kind='promote') promotions, COUNT(*) FILTER(WHERE kind='promote' AND state='complete') promoted,
        ROUND(AVG((julianday(updated_at)-julianday(created_at))*86400000) FILTER(WHERE state='complete' AND updated_at>=created_at)) meanMs
      FROM operation WHERE environment=? AND created_at>=? AND created_at<?`).get(environment,since,now)!;
    const access = db.query<{ revoking: number; meanDecisionMs: number|null },string[]>(`
      SELECT COUNT(*) FILTER(WHERE state='revoking') revoking,
        ROUND(AVG((julianday(decision_at)-julianday(created_at))*86400000)
          FILTER(WHERE decision_at>=created_at AND decision_at>=? AND decision_at<?)) meanDecisionMs
      FROM subscription WHERE environment=?`).get(since,now,environment)!;
    const kafkaRevoking = db.query<{ n: number },string[]>(`SELECT COUNT(*) n FROM kafka_access a
      JOIN kafka_topic t ON a.topic_id=t.id WHERE t.environment=? AND a.state='revoking'`).get(environment)!.n;
    // Some outbox events have no stage. Never label their queue age as a single stage's latency.
    const integrations = db.query<{integration: string; waiting: number; oldest: string},[]>(`
      SELECT integration, COUNT(*) waiting, MIN(created_at) oldest FROM integration_event
      WHERE state IN ('queued','retrying') GROUP BY integration ORDER BY oldest`).all();
    const fleet = healthFor(ctx,environment);
    const {mode,revision} = pollRollout(db,environment);
    const issues = blockers(ctx,environment,fleet);
    if (candidate === DIAGNOSTIC_POLL_VERSION && mode !== "automatic") issues.push("Diagnostic rollout restricted");
    if (candidate !== CONFIG_VERSION && candidate !== DIAGNOSTIC_POLL_VERSION) issues.push("Unsupported wire version");
    const replicas = fleet?.instances.filter(i => !i.revoked).map(i => ({
      offered: i.process?.offeredPollVersion ?? null, name: i.name, gateway: i.gateway, lastSeenAt: i.lastSeenAt, stale: i.stale, blocked: !!i.activationBlocked,
      current: i.configDigest === fleet.gateways.find(g => g.name === i.gateway)?.configDigest,
    })) ?? [];
    const availability = !partial && traffic.requests ? 100 * (1 - serverErrors/traffic.requests) : null;
    const latest = partial ? null : rows.at(-1)?.window_start ?? null;
    const age = (time: string) => Math.floor((Date.parse(now) - Date.parse(time)) / 1000);
    const recovery = backupHealth(ctx.app);
    const p95Ms = partial || !traffic.requests ? null : traffic.p95Ms;
    const objectives = [
      objective("availability","Non-5xx share","percent",99.9,availability,"at least"),
      objective("request_p95","Request p95","milliseconds",500,p95Ms),
      objective("telemetry_age","Latest telemetry window age","seconds",300,latest ? age(latest) : null),
      objective("change_time","Mean time to complete a change","milliseconds",60000,changes.meanMs),
      objective("promotion_completion","Promotions completed in window","percent",99,
        changes.promotions ? changes.promoted * 100 / changes.promotions : null,"at least"),
      objective("access_decision","Mean subscription decision time","milliseconds",86400000,access.meanDecisionMs),
      objective("pending_revocations","Pending access revocations","count",0,access.revoking + kafkaRevoking),
      objective("replicas_behind","Replicas behind","count",0,fleet?.expectedInstances ? fleet.behindInstances : null),
      objective("integration_age","Oldest pending integration across all stages","seconds",300,
        integrations.length ? age(integrations[0]!.oldest) : 0),
      objective("backup_age","Verified recovery point age across all stages","seconds",
        ctx.app.config.backupIntervalSec * 2,recovery?.ageSec ?? null),
      objective("drill_time","Database drill duration across all stages","milliseconds",60000,recovery?.drillMs ?? null),
    ];
    if (ctx.url.searchParams.get("format") === "prometheus") {
      return new Response(prometheus(environment, objectives), {
        headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" },
      });
    }
    return json({ environment, since, now, recovery, objectives, traffic: { requests: traffic.requests, partial, availability,
      p95Ms, latest },
      changes, access: { ...access, kafkaRevoking }, integrations,
      upgrade: { mode, revision, wire: CONFIG_VERSION, candidate, ready: issues.length === 0, issues, replicas } });
  });
}
