import type { SessionCtx } from "../router.ts";
import { notFound } from "../router.ts";
import { healthFor } from "./fleet.ts";

interface Event {
  at: string;
  source: string;
  id: string;
  label: string;
}

/** Only durable identities join an event to a command. An unrelated operation at the same
 * address, even one accepted within the same millisecond, is not part of this history. */
export function timeline(ctx: SessionCtx) {
  const db = ctx.app.db;
  const id = ctx.params.id!;
  const op = db.query<{
    environment: string; created_at: string; updated_at: string; state: string;
    resource_id: string; result_json: string | null;
  }, [string]>("SELECT environment,created_at,updated_at,state,resource_id,result_json FROM operation WHERE id=?").get(id);
  if (!op) throw notFound("No such operation");
  const release = op.result_json ? JSON.parse(op.result_json).releaseId ?? null : null;
  const events: Event[] = [
    { at: op.created_at, source: "Operation", id, label: "queued" },
    ...db.query<Event, [string]>(`SELECT updated_at at, integration source, id, kind || ' · ' || state label
      FROM integration_event WHERE subject=? ORDER BY updated_at DESC LIMIT 50`).all(id),
  ];
  const schedule = db.query<{ id: string; application_id: string },string[]>(
    "SELECT id,application_id FROM promotion_schedule WHERE operation_id=? AND resource_id=? AND environment=?",
  ).get(id, op.resource_id, op.environment);
  if (schedule) {
    events.push(...db.query<Event,string[]>(`SELECT created_at at, 'Calendar' source, id, kind || ' · ' || state label
      FROM integration_event WHERE subject=? ORDER BY created_at LIMIT 50`)
      .all(schedule.id + ":" + schedule.application_id));
  }
  if (op.state !== "queued") events.push({ at: op.updated_at, source: "Operation", id, label: op.state });
  if (release) {
    const row = db.query<{released_at: string},string[]>("SELECT released_at FROM release WHERE id=? AND resource_id=? AND environment=?")
      .get(release, op.resource_id, op.environment);
    if (row) events.push({ at: row.released_at, source: "Release", id: release, label: "recorded" });
    events.push(...db.query<Event,[string]>(`SELECT updated_at at, 'Job' source, id, kind || ' · ' || state label
      FROM job WHERE CASE WHEN json_valid(payload) THEN json_extract(payload,'$.releaseId') END=?
      ORDER BY updated_at DESC LIMIT 50`).all(release));
  }
  if (ctx.user.isAdmin) {
    events.push(...db.query<Event,(string|null)[]>(`SELECT at, 'Audit' source, id, action || ' · ' || outcome label
      FROM audit WHERE subject=? AND CASE WHEN json_valid(detail) THEN
        json_extract(detail,'$.operationId')=? OR json_extract(detail,'$.releaseId')=? END
      ORDER BY at DESC LIMIT 50`).all("resource:" + op.resource_id, id, release));
  }
  const fleet = healthFor(ctx, op.environment);
  return { events: events.sort((a,b) => a.at.localeCompare(b.at)),
    fleet: fleet?.gateways.map(({ name, expectedReplicas, behindReplicas, inSync, paused }) =>
      ({ name, expectedReplicas, behindReplicas, inSync, paused })) ?? [] };
}
