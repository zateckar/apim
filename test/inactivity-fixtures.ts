import type { TestCp } from "./helpers.ts";
import { DAY, runInactivity } from "../control-plane/src/inactivity.ts";

// Model a known continuous reporting interval and a successful relay at a chosen time.
// Protocol and transport failure tests exercise real polls and the outbox separately.
export function coverage(cp: TestCp, now: number, start?: number) {
  cp.app.db.run(
    `UPDATE gateway_instance SET observed_since=coalesce(?,observed_since,?),last_seen_at=?,
    complete_before=?,usage_ready=1,usage_checked=(SELECT generation FROM usage_generation),verified_epoch=(SELECT epoch FROM gateway_config_epoch),
    verified_local=coalesce((SELECT l.epoch FROM gateway_local_epoch l JOIN target t ON t.environment=l.environment
      WHERE t.id=gateway_instance.target_id),0)`,
    [start ?? null, Date.now(), new Date(now).toISOString(), now],
  );
}

export function history(cp: TestCp, start: number) {
  cp.app.db.run("UPDATE usage_activity SET since_ms=?,published_ms=CASE WHEN kind='api' THEN ? END", [
    start,
    start,
  ]);
  coverage(cp, Date.now(), start);
}

export function handoff(cp: TestCp, now: number) {
  const policy = cp.app.config.inactivity;
  cp.app.db.run(
    `UPDATE usage_activity SET delivered_ms=?, deadline=CASE
    WHEN final_notice IS NOT NULL THEN ? WHEN suspended IS NULL THEN ? ELSE deadline END
    WHERE notice_id IS NOT NULL AND delivered_ms IS NULL`,
    [now, now + policy.finalDays * DAY, now + policy.warningDays * DAY],
  );
}

export function sweep(cp: TestCp, now: number) {
  coverage(cp, now);
  const count = checkedSweep(cp, now);
  handoff(cp, now);
  return count;
}

export function checkedSweep(cp: TestCp, now: number) {
  const count = runInactivity(cp.app, now);
  if (!cp.app.db.query("SELECT 1 FROM usage_activity WHERE check_id IS NOT NULL").get()) return count;
  coverage(cp, now);
  return count + runInactivity(cp.app, now);
}
