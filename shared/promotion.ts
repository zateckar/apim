/**
 * A release plan (design section 6), as `POST /api/resources/:id/releases?dryRun=1` answers it and
 * as `release_plan.plan_json` stores it.
 *
 * Types only. `control-plane/src/promotion.ts` computes the plan and the job recomputes it from the
 * stored copy; the UI shows it before a release is confirmed. The UI's own copy of this type had
 * drifted — it lacked `resourceId`, `revisionId` and `skipChain` — and the rollback card declared a
 * third one that read `warnings` and `blockers` off the dry-run envelope instead of off the plan
 * inside it, so it never showed either. One declaration is the fix for both.
 */

export interface PolicyPlanEntry {
  unit: string;
  value?: unknown;
  from?: string;
  reason?: string;
}

export interface Blocker {
  code: "no-route" | "no-binding" | "chain" | "no-target" | "invalid-merge";
  detail: string;
}

export interface ReleasePlan {
  resourceId: string;
  resourceName: string;
  apiVersion: string;
  revisionId: string;
  rev: number;
  from: string | null;
  to: string;
  isRollback: boolean;
  /** Recorded so the job recomputes the plan the same way it was first computed. */
  skipChain: boolean;
  blockers: Blocker[];
  /**
   * Per unit, by the target unit's origin (`mergePromotedPolicy`): `create` and `update` are carried
   * from the predecessor, `remove` is a carried unit the predecessor no longer has, `keep` and
   * `localOnly` are left as they are. `update` and `remove` are optional only because plans stored
   * before they existed lack them.
   */
  policy: {
    create: PolicyPlanEntry[];
    update?: PolicyPlanEntry[];
    keep: PolicyPlanEntry[];
    localOnly: PolicyPlanEntry[];
    remove?: PolicyPlanEntry[];
  };
  warnings: string[];
}

/**
 * The dry run's answer. The plan is stored and named so the confirmation can quote it back: a
 * confirmation carrying `planId` is refused if somebody released in between and the plan it was
 * shown is no longer the one that would run.
 */
export interface ReleaseDryRun {
  planId: string;
  /** Over the plan's decided content only, so two dry runs a minute apart match (spec: api-versioning-and-stage). */
  planDigest: string;
  plan: ReleasePlan;
}
