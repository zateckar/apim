import type { CircuitBreaker } from "../../shared/backend.ts";
import type { ConfigRoute } from "../../shared/config-doc.ts";
import type { ValidateUnit } from "../../shared/policy.ts";
import type { Outcome } from "../../shared/telemetry.ts";
import type { TemplateContext } from "../../shared/template.ts";
import type { ArtifactCache } from "./artifacts.ts";
import type { TokenCache } from "./backend-auth.ts";
import type { ResponseCache } from "./cache.ts";
import type { ConcurrencyGate } from "./concurrency.ts";
import type { IntrospectionCache, JwksCache } from "./identity.ts";
import { Exchange } from "./pipeline/exchange.ts";
import { admit, authenticate, checkPreconditions, limit, templateContextOf } from "./pipeline/inbound.ts";
import { operationLimits, operationPolicy, resolveOperation } from "./pipeline/operation.ts";
import { proxy } from "./pipeline/proxy.ts";
import { cacheLookup, respond } from "./pipeline/response.ts";
import { mayCarryEncoding, outboundRequest, upgradeFor } from "./pipeline/upstream.ts";
import { artifactFor, validateRequest } from "./pipeline/validation.ts";
import type { QuotaCounters } from "./quota.ts";
import type { RateLimiter } from "./ratelimit.ts";
import type { RouteTable } from "./route-table.ts";
import type { StreamRegistry, UpgradeIntent } from "./stream.ts";
import type { BlockingBudget, Sampler, ValidationCounterSet, ValidationPool } from "./validate.ts";

/**
 * Design section 5.2: the pipeline order is part of the contract, and several orderings are
 * constraints rather than conveniences.
 *
 *   1  route match                 · 13  rewrite (or kafkaProduce's path, method and body)
 *   2  trusted-proxy context       · 14  request headers
 *   3  always-on limits            · 15  request transform (none — D21)
 *   4  ipAllow                     · 16  cache lookup
 *   5  CORS preflight              · 17  backend select
 *   6  authenticate                · 18  backend auth
 *   7  authorize                   · 19  proxy (timeout, retries, breaker)
 *   8  rate limit                  · 20  response validation, then response transform
 *   9  quota                       · 21  response headers + CORS
 *  10  preconditions               · 22  backend-auth invalidation
 *  11  operation resolution        · 23  cache store
 *  12  request validation          · 24  telemetry + access log
 *
 * The ones that are load-bearing:
 *  - validation and preconditions sit after authenticate and authorize, so unauthenticated traffic
 *    cannot consume validation CPU or trigger a precondition;
 *  - operation resolution sits at 11 for the same reason: parsing a body is work, and work an
 *    unauthenticated caller can cause is a lever;
 *  - credential stripping (14) precedes backend auth (18), so a route cannot forward the inbound
 *    credential alongside the outbound one;
 *  - response validation (20) precedes the response transform, because the declared schema
 *    describes what the backend sends, not what we hand on.
 *
 * `handleRequest` is that table and nothing else: each stage lives in `pipeline/`, one file per
 * group of steps, and answers either a `Response` — which ends the request — or what the next
 * stage needs. Every stage writes into one `Exchange`, which is the only thing that writes the
 * access line, the telemetry cell and the gateway's own error bodies (24), so a refusal at step 4
 * and a streamed 200 are recorded by the same code. It used to be a single 1,600-line function
 * whose closures shared two dozen `let`s.
 */

export interface TelemetryRecord {
  resourceId: string | null;
  subscriptionId: string | null;
  outcome: Outcome;
  status: number;
  /** Fractional milliseconds. See `roundMs` for why this is not an integer. */
  durationMs: number;
  /** The backend call's own time, or `null` when this gateway answered without making one. */
  backendMs: number | null;
  bytesIn: number;
  bytesOut: number;
}

export interface PipelineDeps {
  table: RouteTable;
  limiter: RateLimiter;
  quota: QuotaCounters;
  artifacts: ArtifactCache;
  jwks: JwksCache;
  introspection: IntrospectionCache;
  tokens: TokenCache;
  breaker: CircuitBreaker;
  cache: ResponseCache;
  sampler: Sampler;
  pool: ValidationPool;
  counters: ValidationCounterSet;
  budget: BlockingBudget;
  streams: StreamRegistry;
  maxBodyBytes: number;
  /**
   * The address policy matches against: the socket peer, or — behind a trusted proxy — the caller
   * that proxy reported. Resolved by the caller, because only it knows the trust boundary.
   */
  clientIp: string;
  /**
   * The socket peer, when it differs from `clientIp`. This is what goes on the outbound
   * `X-Forwarded-For` chain, since a proxy appends the address it received from.
   */
  peerIp?: string;
  requestId: string;
  /**
   * The parsed request URL. The server has already built one — it has to, to tell `/healthz` from
   * traffic — so it travels rather than being parsed again here: `new URL` is not free at the rate
   * the rejection paths answer (`reports/perf-report.md`), and two parses of one string cannot
   * disagree usefully.
   */
  url: URL;
  /** This gateway and this replica, so a log line identifies itself without the shipper's help. */
  gatewayName: string;
  runId: string;
  /** True only when the peer is inside TRUSTED_PROXY_CIDRS (design section 8.1). */
  trustedPeer: boolean;
  clientCertHeaders: { dn: string; issuer: string; verify: string; fingerprint: string; san: string };
  /**
   * Whether every response carries `Server-Timing` (the `serverTiming` gateway setting).
   *
   * What it is for: a caller measuring this gateway's overhead has no other way to separate it from
   * the network, and the difference is not small — a rig measuring across a WAN attributes two
   * round trips to the proxy sitting between them. The gateway is the only party holding a clock
   * with no wire in it, so it is the only party that can answer.
   */
  serverTiming: boolean;
  log?: (record: Record<string, unknown>) => void;
  /** Returns a handle for the response bytes, which are only known once the body has streamed. */
  record?: (record: TelemetryRecord) => { addBytesOut: (bytes: number) => void };
  /** Absent means unbounded in-flight upstream work, which is what the bulkhead exists to prevent. */
  gate?: ConcurrencyGate;
  setSocketTimeout?: (seconds: number) => void;
  fetchImpl?: typeof fetch;
}

/** Either a response to write, or an instruction to the server to upgrade the connection. */
export type PipelineResult = Response | UpgradeIntent;

export async function handleRequest(req: Request, deps: PipelineDeps): Promise<PipelineResult> {
  const ex = new Exchange(req, deps);

  // 1–5 — route match, trusted-proxy context, always-on limits, ipAllow, CORS preflight
  const route = admit(ex);
  if (route instanceof Response) return route;

  // 6–7 — authenticate, authorize
  const unauthenticated = await authenticate(ex, route);
  if (unauthenticated) return unauthenticated;

  // 8–9 — rate limit, quota
  const limited = limit(ex, route);
  if (limited) return limited;

  // 10 — preconditions
  const ctx = templateContextOf(ex, route);
  const failed = checkPreconditions(ex, route, ctx);
  if (failed) return failed;

  try {
    return await forward(ex, route, ctx);
  } finally {
    ex.releaseRequestBuffer();
  }
}

async function forward(ex: Exchange, route: ConfigRoute, ctx: TemplateContext): Promise<PipelineResult> {
  const { deps } = ex;
  const { policy } = route;
  // 11 — operation resolution, the first stage that may read the body
  ex.openBody();
  const unresolved = await resolveOperation(ex, route, ctx);
  if (unresolved) return unresolved;

  // Per-operation policy is resolved here and overrides the route's for the units that may be
  // overridden. `auth.*` is not among them: route authentication already ran at step 6, so an
  // override could only re-authenticate or loosen the route (plan [R2-04]).
  const opPolicy = operationPolicy(policy, ex.operation?.id ?? null);
  const overLimit = operationLimits(ex, route, opPolicy);
  if (overLimit) return overLimit;

  // 12 — request validation
  const validate: ValidateUnit = { ...(policy.validate ?? {}), ...(opPolicy.validate ?? {}) };
  const artifact = artifactFor(deps, route);
  const invalid = await validateRequest(ex, route, validate, artifact);
  if (invalid) return invalid;
  const uncaptured = await ex.captureRequest();
  if (uncaptured) return uncaptured;

  // 13–14 — rewrite, request headers; then the WebSocket hand-over
  const cacheUnit = opPolicy.cache ?? policy.cache;
  const passCompressed = mayCarryEncoding(ex, route, validate, cacheUnit);
  const outbound = outboundRequest(ex, route, ctx, validate, passCompressed);
  if (outbound instanceof Response) return outbound;
  const upgrade = upgradeFor(ex, route, outbound, opPolicy.timeoutMs);
  if (upgrade) return upgrade;

  // 16 — cache lookup
  const cached = cacheLookup(ex, route, cacheUnit, ctx);
  if (cached.hit) return cached.hit;

  // 17–19 — backend select, backend auth, proxy
  const upstream = await proxy(ex, route, outbound, opPolicy, passCompressed);
  ex.releaseRequestBuffer();
  if (upstream instanceof Response) return upstream;

  // 20–23 — response validation and transform, response headers, backend-auth invalidation, cache store
  try {
    return await respond(ex, route, upstream, {
      ctx,
      validate,
      artifact,
      cacheKey: cached.key,
      cacheUnit,
      passCompressed,
    });
  } finally {
    upstream.release?.();
  }
}
