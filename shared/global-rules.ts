/** What a change to an environment's global rules would do, as the API answers it and the screen shows it. */
export interface AffectedApi {
  resourceId: string;
  resourceName: string;
}

export interface RuleImpact {
  /** How many APIs the environment has, and how many would run a different policy. */
  apis: number;
  changed: number;
  /** An API whose policy the gateway would refuse. The change is refused with it. */
  conflicts: Array<AffectedApi & { errors: string[] }>;
  /** An API whose callers must present something else, or nothing at all. */
  callers: Array<AffectedApi & { how: "open" | "changed" }>;
  /** An API a rule cannot run on. The rule is left out there. */
  skipped: Array<AffectedApi & { unit: string; reason: string }>;
  /** An API's own setting that a rule would outrank. It stays stored, and returns when the rule goes. */
  overruled: Array<AffectedApi & { unit: string; label: string; ruleUnit: string; why: "fixed" | "limit" }>;
  /** A global rule, or part of one, that a later rule would decide instead. */
  shadowed: Array<{ unit: string; label: string; by: string | null }>;
  notes: string[];
  needsConfirmation: boolean;
}
