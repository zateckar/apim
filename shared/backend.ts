/**
 * The backend pool (goal G7): several backends per API, a load-balancing rule, and a circuit
 * breaker per instance per backend.
 *
 * Design section 5.3 puts backends in `binding`, per environment, never in policy — an owner names
 * a pool and a rule, and the URLs pass the egress check at write time. What lives here is the
 * shape both planes agree on and the selection rules, so "which backend does this request go to"
 * has one answer written once.
 */
import type { BackendEntry } from "./config-doc.ts";

export const MAX_POOL_SIZE = 8;
export const MAX_WEIGHT = 10;

export interface BackendPool {
  pool: BackendEntry[];
  rule: "round-robin" | "failover";
  clientCertRef?: string;
}

/**
 * Reads a `binding.backend_json` of either shape. v2 wrote `{"urls":[…]}`; v3 writes a pool. The
 * migration is at read time rather than in SQL, so an unreleased environment does not need a data
 * migration to keep serving, and the first v3 write stores the new shape.
 */
export function readBackendPool(raw: unknown): BackendPool {
  const value = (raw ?? {}) as Record<string, unknown>;
  if (Array.isArray(value.pool)) {
    const pool = value.pool
      .map((entry) => {
        const e = (entry ?? {}) as Record<string, unknown>;
        const url = typeof e.url === "string" ? e.url : "";
        const weight = typeof e.weight === "number" ? e.weight : undefined;
        return url ? { url, ...(weight === undefined ? {} : { weight }) } : null;
      })
      .filter((e): e is BackendEntry => e !== null);
    return {
      pool,
      rule: value.rule === "round-robin" ? "round-robin" : "failover",
      ...(typeof value.clientCertRef === "string" ? { clientCertRef: value.clientCertRef } : {}),
    };
  }
  const urls = Array.isArray(value.urls) ? value.urls.filter((u): u is string => typeof u === "string") : [];
  // A v2 binding is a pool of one — or, where somebody wrote several, an ordered failover list,
  // which is the reading that changes no behaviour for the first entry.
  return { pool: urls.map((url) => ({ url })), rule: "failover" };
}
