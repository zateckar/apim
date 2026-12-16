import type { DB } from "./db.ts";

export type RolloutMode = "automatic" | "paused" | "rollback";

export function pollRollout(db: DB, environment: string) {
  return db.query<{revision:number;mode:RolloutMode;pinned_json:string}, [string]>(
    "SELECT revision,mode,pinned_json FROM poll_rollout WHERE environment=?",
  ).get(environment) ?? {revision:0, mode:"automatic" as const, pinned_json:"[]"};
}

export function offerDiagnostics(db: DB, environment: string, instance: string) {
  const policy = pollRollout(db,environment);
  return policy.mode === "automatic" ||
    (policy.mode === "paused" && (JSON.parse(policy.pinned_json) as string[]).includes(instance));
}
