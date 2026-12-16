import { nowIso, type DB } from "./db.ts";
import { conflict } from "./router.ts";

// Withdrawal can wait for an unpaused gateway. A later write must not race the retry.
export function assertNoWithdrawal(db: DB, id: string, environment: string) {
  const removing = db.query(`SELECT 1 FROM job WHERE kind='reconcile' AND state IN ('queued','running')
    AND json_extract(payload,'$.intent')='remove' AND json_extract(payload,'$.resourceId')=?
    AND COALESCE(json_extract(payload,'$.environment'),
      (SELECT environment FROM target WHERE id=json_extract(payload,'$.targetId')))=? LIMIT 1`).get(id,environment);
  if (removing) throw conflict("Wait for the withdrawal to finish before changing this stage");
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
