/**
 * The Health screen's wire contract: the component matrix `GET /api/health/uptime` answers and the
 * availability history `GET /api/health/synthetics` answers.
 *
 * Types only, and deliberately. The control plane builds these in `uptime.ts` and `synthetics.ts`;
 * the UI used to declare its own copy of every one of them in `ui/src/api.ts`, and a copy is a
 * second place for a status or a field to go missing without either compiler noticing. Nothing here
 * may import a runtime — the UI bundles `shared/`, and a type module that pulled in `bun:sqlite` to
 * describe a JSON body would not build.
 */

// ------------------------------------------------------------------ "is it up now" (uptime.ts)

export type ComponentStatus = "up" | "down" | "disabled";

export type ComponentKind =
  | "control-plane"
  | "database"
  | "fleet"
  | "gateway"
  | "log-index"
  | "integration";

export interface HealthItem {
  id: string;
  label: string;
  kind: ComponentKind;
  /** `null` for components that are not per-environment — the control plane, its database. */
  environment: string | null;
  status: ComponentStatus;
  latencyMs: number | null;
  checkedAt: string;
  /** One line: what was observed, or why it could not be. Always set for `down` and `disabled`. */
  message: string | null;
  /** A short capability tag that tells two probes of the same kind apart: `Simulated`, `HTTP`. */
  tag: string | null;
  /** True when nothing was really contacted. The screen marks these, and never counts them as evidence. */
  simulated: boolean;
}

/**
 * One environment's verdict.
 *
 * `unknown` is not a failure to compute — it is the honest answer when an environment has no
 * probeable component at all, which is exactly what a chain stage looks like before a gateway has
 * been registered in it.
 */
export type EnvironmentVerdict = "healthy" | "degraded" | "down" | "unknown";

export interface EnvironmentRollup {
  environment: string;
  status: EnvironmentVerdict;
  up: number;
  down: number;
  disabled: number;
  total: number;
  /** The components that are down, by label — what the hero card lists under its verdict. */
  impact: string[];
  /** Gateways with a live replica that refused its current configuration, by name. It answers, so it is up. */
  refused: string[];
}

export interface HealthSnapshot {
  generatedAt: string;
  /** What the screen should poll at, in milliseconds. The server owns the cadence, not the browser. */
  intervalMs: number;
  summary: { up: number; down: number; disabled: number; total: number };
  environments: EnvironmentRollup[];
  items: HealthItem[];
  /** True while at least one probe has never produced a result — a cold start, not a healthy estate. */
  warming: boolean;
}

// ------------------------------------------------------------------ "has it been up" (synthetics.ts)

/**
 * The ranges the history can be asked for. Spelled out rather than derived from
 * `SYNTHETICS_RANGES`, which is a runtime table this module cannot import; that table is declared
 * `satisfies Record<SyntheticsRange, …>`, so the two cannot drift apart in either direction.
 */
export type SyntheticsRange = "1h" | "6h" | "24h" | "48h";

export interface SyntheticsBucket {
  /** Bucket start, ISO-8601 UTC. */
  at: string;
  status: "up" | "down" | "empty";
  /** Checks that ran in this bucket. Zero is what makes the bucket `empty`. */
  total: number;
  down: number;
  /** Mean check duration over the bucket, rounded to milliseconds. `null` when empty. */
  avgDurationMs: number | null;
}

export interface SyntheticsMonitor {
  id: string;
  /** The gateway's name within its environment — the same word the rest of the portal uses. */
  name: string;
  /** The hostname being checked. Public metadata: a host, never a path or a query. */
  host: string | null;
  buckets: SyntheticsBucket[];
  /** Share of non-empty buckets that were up, 0–1. `null` when nothing was checked at all. */
  availability: number | null;
  /** The last failure's message. Administrators only — the text can name internal hosts. */
  lastError: string | null;
}

export interface SyntheticsSnapshot {
  range: SyntheticsRange;
  intervalMs: number;
  generatedAt: string;
  /** Keyed by environment, in promotion-chain order. An environment with no gateway has none. */
  environments: Array<{ environment: string; monitors: SyntheticsMonitor[] }>;
  simulated: boolean;
}
