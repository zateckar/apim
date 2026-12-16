/**
 * One access-log line and one histogram bucket, as `GET /api/logs` and `GET /api/logs/histogram`
 * carry them.
 *
 * Types only. The control plane reads these out of the log index in `control-plane/src/logs.ts`,
 * and the Logs tab renders them; the UI used to hold its own copy of both, which is a second place
 * for a field to be renamed without either compiler noticing. The envelopes around them — the
 * echoed window, the provider, the cursor — are added by the handler and are still described on
 * the UI side (`LogPage`, `LogHistogram` in `ui/src/api.ts`).
 */

/** One access-log line, in this system's vocabulary rather than the index's. */
export interface LogEntry {
  outcome: import("./telemetry.ts").Outcome | null;
  apiVersion: string | null;
  revision: number | null;
  backendStatus: number | null;
  id: string;
  /** ISO-8601, UTC. */
  at: string;
  environment: string;
  /** The gateway's name within its environment, e.g. `managed`. */
  gateway: string;
  /** The replica that served it. Present when the index carries it. */
  instance: string | null;
  resourceId: string;
  resourceName: string;
  /** The matched operation, when the gateway could match one. `null` is a real answer: a 404 on an
   * unmatched path is exactly the line somebody is looking for. */
  operationId: string | null;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  /** Time spent upstream. `durationMs` minus this is roughly what the gateway itself cost. */
  backendMs: number | null;
  subscriptionId: string | null;
  consumerApplicationId: string | null;
  clientIp: string | null;
  /** The `x-request-id` the gateway assigned, which is what a consumer quotes in a ticket. */
  requestId: string;
  /** Set when the gateway refused or the backend failed; the reason, in the gateway's words. */
  error: string | null;
}

export interface HistogramBucket {
  /** Bucket start, ISO-8601 UTC. */
  at: string;
  total: number;
  ok: number;
  clientError: number;
  serverError: number;
  /** Mean over the bucket, rounded. `null` when the bucket is empty. */
  p50Ms: number | null;
  p95Ms: number | null;
}
