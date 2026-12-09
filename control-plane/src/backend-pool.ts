import { badRequest } from "./router.ts";
import { checkEgress, type EgressScope } from "./egress.ts";
import { MAX_POOL_SIZE, MAX_WEIGHT } from "../../shared/backend.ts";
import type { BackendEntry } from "../../shared/config-doc.ts";

export interface PoolInput {
  /** The shape that can carry weights. */
  pool?: unknown;
  /** An ordered `failover` pool, which is what a single-backend binding already means. */
  urls?: unknown;
  rule?: unknown;
}
export interface ReadPool {
  pool: BackendEntry[];
  rule: "failover" | "round-robin";
}

/**
 * A client identity is presented to a backend only over HTTPS. The gateway refuses a route that would
 * present one over plain HTTP (data-plane-rust config.rs, "backend client identity requires HTTPS"),
 * and a refused route answers every call with 503 — so the refusal belongs at the write, where the
 * person who set the identity can see which origin to change (rust-gateway-qualification, "A client
 * identity over an origin that is not HTTPS"). Applied to the effective pool, so a pool edited later
 * is held to the same rule as one set with its identity.
 */
export function assertIdentityOverHttps(pool: ReadonlyArray<{ url: string }>, clientCertRef: string | undefined): void {
  if (clientCertRef === undefined) return;
  const plain = pool.find((entry) => !/^https:\/\//i.test(entry.url));
  if (plain) {
    throw badRequest(
      `clientCertRef: a client identity is presented only over HTTPS, and ${plain.url} is not; ` +
        "put the backend behind https, or bind it without a client certificate",
    );
  }
}

/**
 * One reader for the two write paths that set a backend pool — `PUT /api/resources/:id/binding` and
 * the native `configure`/`promote` commands. They validated the same thing separately once, which
 * is how a pool set through one and a pool set through the other came to mean slightly different
 * things; a caller should not be able to reach a state through one door that the other refuses.
 *
 * Every URL passes the egress check at write time (design section 5.3, `egress-governance`) —
 * the denied ranges and the administrator's deny rules — because a pool is exactly as safe as its
 * least-checked member. `scope.environment` is the one the binding is for, so an
 * environment-scoped rule applies where it was meant to and nowhere else.
 */
export async function readPool(
  body: PoolInput,
  scope: EgressScope,
): Promise<ReadPool | null> {
  const pool: BackendEntry[] = [];
  if (Array.isArray(body.pool)) {
    for (const [index, raw] of body.pool.entries()) {
      const entry = (raw ?? {}) as Record<string, unknown>;
      if (typeof entry.url !== "string" || entry.url.length === 0)
        throw badRequest(`pool[${index}].url: expected a backend URL`);
      if (entry.weight !== undefined) {
        const weight = Number(entry.weight);
        if (!Number.isInteger(weight) || weight < 1 || weight > MAX_WEIGHT)
          throw badRequest(
            `pool[${index}].weight: expected an integer from 1 to ${MAX_WEIGHT}`,
          );
      }
      pool.push({
        url: entry.url,
        ...(entry.weight === undefined ? {} : { weight: Number(entry.weight) }),
      });
    }
  } else if (Array.isArray(body.urls)) {
    for (const url of body.urls) pool.push({ url: String(url) });
  } else if (body.rule === undefined) return null;

  if (pool.length === 0) throw badRequest("expected a non-empty `pool` or `urls` array");
  if (pool.length > MAX_POOL_SIZE)
    throw badRequest(
      `a pool may hold at most ${MAX_POOL_SIZE} backends. Past that, the breaker's per-backend ` +
        "state and the retry budget stop being reasonable to reason about; put a load balancer behind one URL",
    );
  const seen = new Set<string>();
  for (const entry of pool) {
    if (seen.has(entry.url))
      throw badRequest(`${entry.url} appears twice; use \`weight\` instead`);
    seen.add(entry.url);
    const errors = await checkEgress(entry.url, "pool", scope);
    if (errors.length > 0) throw badRequest(errors.join("; "));
  }

  // `failover` is the default because it is what a single-backend binding already means, so an
  // unchanged caller gets unchanged behaviour.
  const rule = body.rule === undefined ? "failover" : String(body.rule);
  if (rule !== "failover" && rule !== "round-robin")
    throw badRequest('rule: expected "failover" (primary first) or "round-robin"');
  if (rule === "failover" && pool.some((entry) => entry.weight !== undefined))
    throw badRequest(
      "weights only mean something under round-robin: failover tries the pool in the order it is " +
        "written, so a weight would be silently ignored",
    );
  return { pool, rule };
}
