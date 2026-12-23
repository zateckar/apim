import { nowIso, type DB } from "./db.ts";
import { conflict } from "./router.ts";

// Withdrawal can wait for an unpaused gateway. A later write must not race the retry.
export function assertNoWithdrawal(db: DB, id: string, environment: string) {
  const removing = db.query(`SELECT 1 FROM job WHERE kind='reconcile' AND state IN ('queued','running')
    AND json_extract(payload,'$.intent')='remove' AND json_extract(payload,'$.resourceId')=?
    AND COALESCE(json_extract(payload,'$.environment'),
      (SELECT environment FROM target WHERE id=json_extract(payload,'$.targetId')))=? LIMIT 1`).get(id,environment);
  if (removing) throw conflict("Wait for the withdrawal to finish before changing this stage", { retryable: true });
}

/**
 * A change to one part of an API's stage — a unit, the backend, the route, a copied policy, a release
 * of another revision — is refused while a whole-document change to it has not been applied. The pending one carries a copy taken when it was
 * submitted and replaces every row with it, so the edit would be answered 200 and then undone: a
 * tightened limit went back to the old one with nothing said (review 2026-12-23 §H4). Called with no
 * `await` between it and the write.
 */
export function assertNothingPending(db: DB, id: string, environment: string) {
  const pending = db.query<{ id: string; state: string }, [string, string]>(`SELECT id, state FROM operation
    WHERE resource_id=? AND environment=? AND state IN ('queued','retrying','blocked') ORDER BY rowid LIMIT 1`)
    .get(id, environment);
  if (!pending) return;
  throw conflict(
    pending.state === "queued"
      ? `An earlier change to this API in ${environment.toUpperCase()} is still being applied. Try again in a moment`
      : `An earlier change to this API in ${environment.toUpperCase()} could not be applied yet. Wait for it, or cancel it in Activity, then try again`,
    { code: "operation_pending", operationId: pending.id },
  );
}

/**
 * Give up on an operation that has not been applied (review 2026-12-23 §M4). A blocked one retries for
 * ever and holds back every later one for the same API and stage, and nothing could end it. The
 * promotions captured from it go with it, since they wait for a completion that cannot come. So does
 * every later change to the same stage: it started from the pending snapshot (`currentSnapshot`) and
 * carries all of it, so letting it run would apply the very change that was given up (round 2 §F1).
 *
 * The `WHERE` is the guard: an operation whose snapshot is already written is not undone by this.
 */
export function cancelOperation(db: DB, id: string, actor: string): string[] {
  const cancelled: string[] = [];
  const at = nowIso();
  const queue = [id];
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { changes } = db.run(`UPDATE operation SET state='superseded', error=?, next_attempt_at=NULL, updated_at=?
      WHERE id=? AND state IN ('queued','retrying','blocked')`,
      [next === id ? `Cancelled by ${actor}` : `Cancelled with the earlier change it was built on (${id})`, at, next]);
    if (!changes) continue;
    cancelled.push(next);
    queue.push(...db.query<{ id: string }, [string, string]>(
      `SELECT o.id FROM operation o JOIN operation base ON base.id=?
        WHERE o.state IN ('queued','retrying','blocked') AND (json_extract(o.input_json,'$.sourceOperationId')=?
          OR (o.resource_id=base.resource_id AND o.environment=base.environment AND o.rowid>base.rowid))
        ORDER BY o.rowid`,
    ).all(next, next).map((row) => row.id));
  }
  return cancelled;
}

// Called inside the transaction accepting withdrawal, before runDueJobs can process an
// operation or send a completion email. The parent of a promotion always has a lower rowid.
// A configure after a cancelled promotion also inherits its snapshot, even without a parent id.
export function supersedeOperations(db: DB, resource: string, environment?: string) {
  const rows = db.query<{ id: string; environment: string; parent: string | null }, [string]>(`
    SELECT id, environment, json_extract(input_json,'$.sourceOperationId') parent
    FROM operation WHERE resource_id=? AND state NOT IN ('complete','superseded') ORDER BY rowid`).all(resource);
  const stages = new Set([environment]);
  const cancelled = new Set<string>();
  const at = nowIso();
  for (const row of rows) {
    if (environment && !stages.has(row.environment) && !(row.parent && cancelled.has(row.parent))) continue;
    stages.add(row.environment);
    cancelled.add(row.id);
    db.run(`UPDATE operation SET state='superseded', error=?, next_attempt_at=NULL, updated_at=?
      WHERE id=? AND state NOT IN ('complete','superseded')`,
      [environment ? "Superseded by withdrawal from " + environment : "Resource deleted", at, row.id]);
  }
}
