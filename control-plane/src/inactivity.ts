import type { App } from "./router.ts";
import { emitIntegration } from "./integrations.ts";
import { writeAudit } from "./audit.ts";
import { publication } from "./publication.ts";
import { newId } from "./db.ts";

export const DAY = 86_400_000;

export interface Activity {
  kind: "api" | "subscription";
  id: string;
  name: string;
  version: string | null;
  owner: string;
  application: string;
  environments: string;
  since_ms: number;
  last_used: number | null;
  warned: number | null;
  suspended: number | null;
  final_notice: number | null;
  deadline: number | null;
  notice_id: string | null;
  observed: number | null;
  verified_ms: number;
  delivered_ms: number | null;
  confirmed_ms: number | null;
  revision_epoch: number;
  matched?: number;
  check_id: number | null;
  checked: number;
  stage: "late-use" | "observing" | "unknown" | "used" | "idle" | "warned" | "suspended" | "final" | "review";
}

// The last continuous segment belongs to a replica. The accumulated credit belongs to the
// subject. Intersect segments across all placements before adding elapsed time exactly once.
const inventory = `WITH coverage AS MATERIALIZED (
  SELECT t.id, max(i.observed_since) AS start,
    CASE WHEN min(coalesce(i.observed_since IS NOT NULL AND i.last_seen_at>=?1 AND NOT t.paused
      AND i.complete_before>=?2-?4 AND i.complete_before<=?2
      AND NOT EXISTS(SELECT 1 FROM usage_hold h WHERE h.target_id=t.id),0))
      THEN min(i.complete_before) END AS finish,
    min(CASE WHEN i.usage_ready AND i.verified_epoch=g.epoch AND i.verified_local=coalesce(l.epoch,0)
      THEN i.usage_checked ELSE -1 END) AS checked
  FROM target t CROSS JOIN gateway_config_epoch g
    LEFT JOIN gateway_local_epoch l ON l.environment=t.environment
    LEFT JOIN gateway_instance i ON i.target_id=t.id AND i.revoked_at IS NULL GROUP BY t.id
), placements AS MATERIALIZED (
  SELECT l.resource_id AS id,l.environment,max(c.start) AS start,min(c.checked) AS checked,
    CASE WHEN min(c.finish IS NOT NULL) THEN min(c.finish) END AS finish
  FROM release l LEFT JOIN route_gateway g ON g.resource_id=l.resource_id AND g.environment=l.environment
    LEFT JOIN coverage c ON c.id=g.target_id WHERE l.state='converged' GROUP BY l.resource_id,l.environment
), products AS MATERIALIZED (
  SELECT m.product_id,p.environment,max(p.start) AS start,min(p.checked) AS checked,
    CASE WHEN min(p.finish IS NOT NULL) THEN min(p.finish) END AS finish
    FROM product_member m JOIN placements p ON p.id=m.resource_id GROUP BY m.product_id,p.environment
), subjects(kind,id,name,version,owner,environments,start,checked,finish) AS (
  SELECT 'api',r.id,r.name,r.api_version,r.application_id,coalesce(group_concat(p.environment,', ' ORDER BY p.environment),''),
    max(p.start),min(p.checked),CASE WHEN min(p.finish IS NOT NULL) THEN min(p.finish) END
    FROM resource r LEFT JOIN placements p ON p.id=r.id
    WHERE r.kind IN ('rest','soap') AND r.platform_role IS NULL AND r.kafka_topic IS NULL AND r.application_id<>'platform'
    GROUP BY r.id
  UNION ALL
  SELECT 'subscription',s.id,b.name,NULL,s.application_id,s.environment,p.start,p.checked,p.finish
    FROM subscription s JOIN product b ON b.id=s.product_id
    LEFT JOIN products p ON p.product_id=s.product_id AND p.environment=s.environment
    WHERE s.state='active' AND s.application_id<>'platform' AND b.application_id<>'platform'
), items AS (
  SELECT u.*,s.name,s.version,s.owner,a.name AS application,s.environments,s.finish,CASE WHEN EXISTS(SELECT 1 FROM usage_affected x WHERE x.kind=u.kind AND x.id=u.id) THEN -1 ELSE s.checked END AS checked,
    CASE WHEN s.finish IS NOT NULL THEN
      max(s.start,u.since_ms,coalesce(u.published_ms,0),coalesce(u.last_used,0)) END AS observed
    FROM subjects s JOIN usage_activity u USING(kind,id) JOIN application a ON a.id=s.owner
    WHERE (s.environments<>'' OR u.suspended IS NOT NULL)
), credit AS (
  SELECT *, quiet_ms+coalesce(max(0,finish-max(observed,through_ms)),0) AS verified_ms,
    grace_ms+coalesce(max(0,finish-max(observed,through_ms,delivered_ms)),0) AS warning_credit
  FROM items
), classified AS (
  SELECT *, CASE
    WHEN suspended IS NOT NULL AND last_used IS NOT warned_last_used THEN 'late-use'
    WHEN final_notice IS NOT NULL THEN CASE WHEN deadline<=?2 AND delivered_ms IS NOT NULL
      AND checked>=0 AND confirmed_ms IS NOT NULL AND finish>=observed AND finish>=deadline THEN 'review' ELSE 'final' END
    WHEN suspended IS NOT NULL THEN 'suspended'
    WHEN warned IS NOT NULL AND last_used IS warned_last_used THEN 'warned'
    WHEN last_used>?3 THEN 'used'
    WHEN checked<0 OR observed IS NULL OR finish<observed THEN 'unknown'
    WHEN verified_ms<?2-?3 THEN 'observing'
    ELSE 'idle' END AS stage FROM credit
)`;

function bindings(app: App, now: number) {
  const stale = app.config.instanceStaleAfterSec * 1000;
  return [new Date(now - stale).toISOString(), now, now - app.config.inactivity.idleDays * DAY, stale];
}

export function activities(
  app: App,
  now: number,
  clause: string,
  args: (string | number)[] = [],
  count = false,
) {
  return app.db
    .query<Activity, (string | number)[]>(
      inventory + (count ? " SELECT *,count(*) OVER() matched" : " SELECT *") + " FROM classified " + clause,
    )
    .all(...bindings(app, now), ...args);
}

export function recordAction(
  app: App,
  item: Activity,
  action: string,
  actor: string,
  deadline: number | null = null,
) {
  writeAudit(app.db, {
    actor,
    action: "inactivity." + action,
    subject: (item.kind === "api" ? "resource:" : "subscription:") + item.id,
    outcome: "ok",
    detail: {
      name: item.name,
      owner: item.owner,
      environments: item.environments,
      lastUsed: item.last_used,
      deadline,
    },
  });
}

function advance(app: App, item: Activity, now: number) {
  const {
    db,
    config: { inactivity: policy },
  } = app;
  const api = item.kind === "api";
  const label = api ? item.name + " " + item.version : "Subscription to " + item.name;
  const scope = item.environments.toUpperCase() || "all environments";
  const stage = item.suspended !== null ? "final" : item.warned !== null ? "suspended" : "warning";
  const days = stage === "warning" ? policy.warningDays : policy.finalDays;
  const subject =
    label +
    " (" +
    scope +
    ") " +
    (stage === "warning"
      ? "is unused and will be suspended"
      : stage === "suspended"
        ? "is being suspended for inactivity"
        : "is scheduled for deletion review");
  // A retry can take days. Promise a minimum duration, never an obsolete absolute date.
  const body =
    stage === "warning"
      ? `No use observed for at least ${policy.idleDays} days. Use it or choose Keep active in Usage to prevent suspension. You have at least ${days} days after email handoff.`
      : stage === "suspended"
        ? "Choose Reactivate in Usage to restore access." +
          (api ? ` Final notice can follow ${policy.suspendedDays} days after gateways confirm removal.` : "")
        : `An administrator can permanently delete this API after at least ${days} days from email handoff. Choose Reactivate in Usage to cancel deletion.`;
  const notice = emitIntegration(app, item.owner, "email", "inactivity." + stage, newId("idle"), {
    subject,
    body,
    kind: item.kind,
    id: item.id,
    environment: api ? null : item.environments,
    graceDays: stage === "suspended" ? null : days,
  });
  db.run(
    `UPDATE usage_activity SET warned=?,suspended=?,final_notice=?,deadline=NULL,notice_id=?,
      warned_last_used=last_used,delivered_ms=NULL,grace_ms=0 WHERE kind=? AND id=?`,
    [
      item.warned ?? now,
      stage === "suspended" ? now : item.suspended,
      stage === "final" ? now : null,
      notice,
      item.kind,
      item.id,
    ],
  );
  recordAction(app, item, stage, "inactivity");
}

export function restoreActivity(app: App, item: Activity, now: number, actor: string, action: string) {
  app.db.run(
    `UPDATE usage_activity SET since_ms=?,warned=NULL,suspended=NULL,confirmed_ms=NULL,delivered_ms=NULL,
    quiet_ms=0,grace_ms=0,through_ms=0,final_notice=NULL,deadline=NULL,notice_id=NULL WHERE kind=? AND id=?`,
    [now, item.kind, item.id],
  );
  if (item.suspended && item.kind === "api") {
    for (const env of item.environments.split(", ").filter(Boolean))
      publication(app, env, ({ validate }) => validate(item.id));
  }
  recordAction(app, item, action, actor);
}

// Called inside the sweep or ingestion transaction. Save the previous intersection
// before replacing a process, even if its entire lifetime fell between timer ticks.
export function checkpointUsage(app: App, now: number) {
  app.db.run(
    inventory +
      `
    UPDATE usage_activity AS u SET quiet_ms=c.verified_ms,grace_ms=c.warning_credit,through_ms=c.finish
    FROM credit c WHERE u.kind=c.kind AND u.id=c.id AND c.suspended IS NULL
      AND c.finish>c.through_ms`,
    bindings(app, now),
  );
}

export function runInactivity(app: App, now = Date.now()) {
  const policy = app.config.inactivity;
  return app.db
    .transaction(() => {
      checkpointUsage(app, now);
      if (!policy.enabled) return 0;
      const rows = activities(
        app,
        now,
        `WHERE stage='idle'
        OR (warned IS NOT NULL AND suspended IS NULL AND (stage<>'warned' OR
          (deadline+120000<=?2 AND checked>=coalesce(check_id,0) AND finish>=observed AND finish>=deadline AND warning_credit>=deadline-delivered_ms+120000
            AND verified_ms>=?2-?3)))
        OR (stage='suspended' AND kind='api' AND checked>=0 AND finish>=observed AND finish>=suspended AND
          (confirmed_ms IS NULL OR (deadline<=finish AND delivered_ms IS NOT NULL)))
        ORDER BY deadline NULLS LAST,kind,id LIMIT 128`,
      );
      let generation: number | undefined;
      let transitions = 0;
      for (const row of rows) {
        if (row.stage === "warned" && row.check_id === null) {
          // This challenge can only be echoed by a new round begun after grace elapsed.
          generation ??= app.db
            .query<{ generation: number }, []>(
              "UPDATE usage_generation SET generation=generation+1 RETURNING generation",
            )
            .get()!.generation;
          app.db.run("UPDATE usage_activity SET check_id=? WHERE kind=? AND id=?", [
            generation,
            row.kind,
            row.id,
          ]);
          continue;
        }
        transitions++;
        if (row.warned !== null && row.suspended === null && row.stage !== "warned") {
          app.db.run(
            "UPDATE usage_activity SET warned=NULL,deadline=NULL,notice_id=NULL,delivered_ms=NULL,grace_ms=0 WHERE kind=? AND id=?",
            [row.kind, row.id],
          );
          recordAction(app, row, "cancelled", "inactivity");
        } else if (row.suspended !== null && row.confirmed_ms === null) {
          // A transferred or upgraded suspension has no current mail for this owner.
          if (!row.notice_id) {
            const notice = emitIntegration(app, row.owner, "email", "inactivity.suspended", newId("idle"), {
              subject: row.name + " " + row.version + " is suspended for inactivity",
              body: "Choose Reactivate in Usage to restore access.",
              id: row.id,
              kind: row.kind,
              graceDays: null,
            });
            app.db.run("UPDATE usage_activity SET notice_id=? WHERE kind='api' AND id=?", [notice, row.id]);
          }
          const deadline = now + policy.suspendedDays * DAY;
          app.db.run("UPDATE usage_activity SET confirmed_ms=?,deadline=? WHERE kind='api' AND id=?", [
            now,
            deadline,
            row.id,
          ]);
          recordAction(app, row, "confirmed", "inactivity", deadline);
        } else advance(app, row, now);
      }
      return transitions;
    })
    .immediate();
}
