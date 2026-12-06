import { rewriteCard } from "../../../shared/a2a.ts";
import type { ConfigRoute, ConfigSubscription } from "../../../shared/config-doc.ts";
import { hashSubscriptionKey } from "../../../shared/keys.ts";
import { ipInCidr } from "../../../shared/net.ts";
import {
  PATTERN_VALUE_MAX_BYTES,
  type ErrorFormatUnit,
  type PreconditionRule,
  type QuotaUnit,
  type RateLimitUnit,
  type RequireHeaderCheck,
  type RequireQueryCheck,
} from "../../../shared/policy.ts";
import { regexFor } from "../../../shared/regex.ts";
import { stripBasePath } from "../../../shared/routing.ts";
import { mediaTypeOf } from "../../../shared/soap.ts";
import { baseContext, render, renderDeep, type TemplateContext } from "../../../shared/template.ts";
import { constantTimeEquals } from "../../../shared/timing.ts";
import { bearerToken, readClientCertificate, secretMatches, verifyBasic, verifyJwt, verifyMtls } from "../identity.ts";
import type { PipelineDeps } from "../pipeline.ts";
import type { RateVerdict } from "../ratelimit.ts";
import { DEFAULT_ERROR_FORMAT, gatewayError, STATUS_TITLES } from "../respond.ts";
import type { Exchange } from "./exchange.ts";
import { matchesMedia } from "./wire.ts";

/**
 * Steps 1 to 10: everything the gateway decides about a request from its line and its headers,
 * before any byte of its body is read. The order inside is the contract's (see `pipeline.ts`).
 */

// ------------------------------------------------------------ 1–5: route, limits, ipAllow, CORS

/** Steps 1 to 5. The route, or the response that ends the request before authentication. */
export function admit(ex: Exchange): Response | ConfigRoute {
  const { req, deps, url } = ex;

  // 1 — route match
  const route = deps.table.match(req.headers.get("host"), url.pathname);
  if (!route) {
    return ex.deny(404, "no published route matches this host and path", "no-route");
  }
  ex.route = route;
  ex.relativePath = stripBasePath(url.pathname, route.basePath);
  const policy = route.policy;
  ex.format = policy.errorFormat ?? DEFAULT_ERROR_FORMAT;
  ex.keyParamName = policy["auth.subscriptionKey"]?.in === "query"
    ? policy["auth.subscriptionKey"].name
    : null;
  /*
   * The body window (design section 5.1's sibling): bodies are captured only while an
   * administrator has asked for them on this API, and the instance stops on its own clock the
   * moment the window closes — a control-plane outage cannot hold one open. The window arrives in
   * the configuration document, so turning it on is an act somebody performed on the control
   * plane, against one API, with an audit row behind it.
   */
  ex.captureBodies =
    route.logBodiesUntil !== undefined && Date.parse(route.logBodiesUntil) > Date.now();
  const validate = policy.validate ?? {};
  ex.corsOut = corsHeaders(route, req.headers.get("origin"));

  // 2 — trusted-proxy context (the effective client IP is resolved by the caller)
  ex.clientCertificate = deps.trustedPeer
    ? readClientCertificate(req.headers, deps.clientCertHeaders)
    : null;

  // 3 — always-on limits. Checked at header time from Content-Length *and* enforced while
  // streaming, because a chunked request declares no length.
  ex.maxBody = Math.min(validate.always?.maxBodyBytes ?? deps.maxBodyBytes, deps.maxBodyBytes);
  const declaredLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > ex.maxBody) {
    return ex.deny(
      413,
      `body larger than ${ex.maxBody} bytes (${
        ex.maxBody === deps.maxBodyBytes ? "this gateway's ceiling" : "this route's validate.always ceiling"
      })`,
      "body-too-large",
    );
  }

  const allowedTypes = validate.always?.contentType;
  if (ex.hasBody && allowedTypes && allowedTypes.length > 0) {
    const media = mediaTypeOf(req.headers.get("content-type"));
    if (!matchesMedia(media, allowedTypes)) {
      return ex.deny(
        415,
        `this route accepts only ${allowedTypes.join(" or ")} (got "${media || "nothing"}")`,
        "content-type",
      );
    }
  }

  // 4 — ipAllow, against the EFFECTIVE client IP: behind a proxy every request would otherwise
  // appear to come from the proxy, so the allowlist would admit everyone or nobody (plan [R2-23]).
  if (policy.ipAllow && policy.ipAllow.length > 0) {
    if (!policy.ipAllow.some((cidr) => ipInCidr(deps.clientIp, cidr))) {
      return ex.deny(403, "this client address is not allowed to call this API", "ip-denied");
    }
  }

  // 5 — CORS preflight short-circuit, and the A2A agent card when it is public
  const preflight = preflightResponse(route, req, deps.requestId);
  if (preflight) return ex.finish(preflight, "ok");

  if (asksForAgentCard(ex, route) && route.a2a!.cardPublic) {
    return ex.finish(agentCardResponse(route, req, deps.requestId), "ok");
  }
  // An unlisted agent's card needs the key, so it falls through to authentication.
  return route;
}

/**
 * CORS headers go on **every** response the gateway writes, including its own rejections: a 401
 * without them reaches a browser as an opaque CORS failure, so the consumer sees "CORS error"
 * instead of "your key is wrong" (plan `[R2-06]`).
 */
function corsHeaders(route: ConfigRoute, origin: string | null): Record<string, string> {
  const unit = route.policy.cors;
  if (!unit || !origin) return {};
  const allowed = unit.origins.includes("*") || unit.origins.includes(origin);
  if (!allowed) return {};
  const headers: Record<string, string> = {
    "access-control-allow-origin": unit.origins.includes("*") && !unit.credentials ? "*" : origin,
    vary: "Origin",
  };
  if (unit.credentials) headers["access-control-allow-credentials"] = "true";
  if (unit.exposeHeaders?.length) {
    headers["access-control-expose-headers"] = unit.exposeHeaders.join(", ");
  }
  return headers;
}

function preflightResponse(route: ConfigRoute, req: Request, requestId: string): Response | null {
  const unit = route.policy.cors;
  if (!unit || req.method !== "OPTIONS") return null;
  // Only a route with a `cors` unit short-circuits OPTIONS. Without one it is an ordinary request
  // and goes to the backend, which may well handle it (plan `[R3-12]`).
  if (!req.headers.get("access-control-request-method")) return null;
  const origin = req.headers.get("origin");
  const headers: Record<string, string> = {
    ...corsHeaders(route, origin),
    "access-control-allow-methods": (unit.methods ?? ["GET", "POST", "PUT", "PATCH", "DELETE"]).join(", "),
    "access-control-max-age": String(unit.maxAgeSec ?? 600),
    "x-request-id": requestId,
    "content-length": "0",
  };
  const requested = req.headers.get("access-control-request-headers");
  if (unit.headers?.length) headers["access-control-allow-headers"] = unit.headers.join(", ");
  else if (requested) headers["access-control-allow-headers"] = requested;
  return new Response(null, { status: 204, headers });
}

function asksForAgentCard(ex: Exchange, route: ConfigRoute): boolean {
  return route.a2a !== undefined && ex.url.pathname === route.a2a.cardPath && ex.req.method === "GET";
}

function agentCardResponse(route: ConfigRoute, req: Request, requestId: string): Response {
  const url = new URL(req.url);
  // The `Host` header first, because behind a proxy that is the name the consumer used; the
  // request line only when there is no header, so a card is never advertised at `http:///…`.
  const host = req.headers.get("host") || url.host;
  const proto = url.protocol.replace(":", "");
  const card = rewriteCard(route.a2a!.card, {
    url: `${proto}://${host}${route.basePath === "/" ? "" : route.basePath}`,
    apiKeyHeader:
      route.policy["auth.subscriptionKey"]?.in === "header"
        ? route.policy["auth.subscriptionKey"]!.name
        : null,
  });
  const body = JSON.stringify(card);
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(body, "utf8")),
      "cache-control": "public, max-age=60",
      "x-request-id": requestId,
    },
  });
}

// ------------------------------------------------------------------ 6–7: authenticate, authorize

/** Steps 6 and 7. Sets `subscription` and `identity`; answers the unlisted agent card. */
export async function authenticate(ex: Exchange, route: ConfigRoute): Promise<Response | null> {
  const { req, deps, url } = ex;
  const policy = route.policy;

  const keyUnit = policy["auth.subscriptionKey"];
  if (keyUnit) {
    const presented =
      keyUnit.in === "header" ? req.headers.get(keyUnit.name) : url.searchParams.get(keyUnit.name);
    if (!presented) {
      return ex.deny(401, `a subscription key is required in the ${keyUnit.name} ${keyUnit.in}`, "no-key");
    }
    const subscription = deps.table.subscriptionByKeyHash(hashSubscriptionKey(presented));
    ex.subscription = subscription;
    if (!subscription) return ex.deny(401, "unknown or revoked subscription key", "bad-key");

    // 7 — authorize: the product this subscription grants must contain this API
    if (!route.productIds.includes(subscription.productId)) {
      return ex.deny(403, "this subscription's product does not contain this API", "not-in-product");
    }
  }

  const basicUnit = policy["auth.basic"];
  if (basicUnit) {
    const result = verifyBasic(req.headers.get("authorization"), basicUnit, deps.table.references);
    if (!result.ok) return ex.deny(result.status, result.detail, "bad-credential", {}, result.headers ?? {});
    ex.identity = result.identity;
  }

  const jwtUnit = policy["auth.jwt"];
  if (jwtUnit) {
    const issuer = deps.table.references.issuers[jwtUnit.issuerRef];
    if (!issuer) {
      return ex.deny(503, `the issuer "${jwtUnit.issuerRef}" is not configured on this gateway`, "bad-credential");
    }
    const token = bearerToken(req.headers, jwtUnit.headerName ?? "authorization", jwtUnit.scheme ?? "Bearer");
    if (!token) return ex.deny(401, "a bearer token is required", "bad-credential");
    const result = await verifyJwt(token, jwtUnit, issuer, deps.jwks);
    if (!result.ok) return ex.deny(result.status, result.detail, "bad-credential", {}, result.headers ?? {});
    ex.identity = result.identity;
  }

  const introspectionUnit = policy["auth.introspection"];
  if (introspectionUnit) {
    const issuer = deps.table.references.issuers[introspectionUnit.issuerRef];
    if (!issuer) {
      return ex.deny(
        503,
        `the issuer "${introspectionUnit.issuerRef}" is not configured on this gateway`,
        "bad-credential",
      );
    }
    const token = bearerToken(req.headers, "authorization", "Bearer");
    if (!token) return ex.deny(401, "a bearer token is required", "bad-credential");
    const result = await deps.introspection.check(token, introspectionUnit, issuer);
    if (!result.ok) return ex.deny(result.status, result.detail, "bad-credential");
    ex.identity = result.identity;
  }

  const mtlsUnit = policy["auth.mtls"];
  if (mtlsUnit) {
    const result = verifyMtls(ex.clientCertificate, mtlsUnit);
    if (!result.ok) return ex.deny(result.status, result.detail, "bad-credential");
    ex.identity = result.identity;
  }

  // The unlisted agent card: authenticated above, answered here without touching the backend.
  if (asksForAgentCard(ex, route)) {
    return ex.finish(agentCardResponse(route, req, deps.requestId), "ok");
  }
  return null;
}

// ------------------------------------------------------------------------- 8–9: rate limit, quota

/** Steps 8 and 9. Sets `rateHeaders`, which every later rejection and the response carry. */
export function limit(ex: Exchange, route: ConfigRoute): Response | null {
  const { deps, subscription } = ex;
  const policy = route.policy;

  // 8 — rate limit
  const rateVerdict = applyRateLimit(deps, route, policy.rateLimit, subscription);
  if (rateVerdict) {
    if (policy.rateLimit!.emitHeaders) ex.rateHeaders = rateHeadersOf(rateVerdict);
    if (!rateVerdict.allowed) {
      const unit = policy.rateLimit!;
      return ex.deny(
        429,
        `rate limit of ${unit.calls} calls per ${unit.periodSec}s exceeded for this subscription`,
        "rate-limited",
        { limit: unit.calls, periodSec: unit.periodSec },
        { ...ex.rateHeaders, "retry-after": String(rateVerdict.retryAfter) },
      );
    }
  }

  // 9 — quota
  if (policy.quota && subscription) {
    const verdict = applyQuota(deps, route, policy.quota, subscription);
    if (policy.quota.emitHeaders) Object.assign(ex.rateHeaders, quotaHeadersOf(verdict));
    if (!verdict.allowed) {
      return ex.deny(
        403,
        `the fleet quota of ${policy.quota.calls} calls per ${policy.quota.periodSec}s is exhausted ` +
          "for this subscription",
        "quota-exceeded",
        { limit: policy.quota.calls, periodSec: policy.quota.periodSec, resetSec: verdict.resetSec },
        ex.rateHeaders,
      );
    }
  }
  return null;
}

function rateHeadersOf(verdict: RateVerdict): Record<string, string> {
  return {
    "x-ratelimit-limit": String(verdict.limit),
    "x-ratelimit-remaining": String(verdict.remaining),
    "x-ratelimit-reset": String(verdict.reset),
  };
}

function quotaHeadersOf(verdict: { limit: number; remaining: number; resetSec: number }): Record<string, string> {
  // The design defines X-RateLimit-* for rate limiting and nothing for quota; these are an
  // extension, recorded as one rather than implied (plan `[R3-13]`).
  return {
    "x-quota-limit": String(verdict.limit),
    "x-quota-remaining": String(verdict.remaining),
    "x-quota-reset": String(verdict.resetSec),
  };
}

function applyRateLimit(
  deps: PipelineDeps,
  route: ConfigRoute,
  unit: RateLimitUnit | undefined,
  subscription: ConfigSubscription | null,
): RateVerdict | null {
  if (!unit || !subscription) return null;
  const scopeId = unit.scope === "product" ? subscription.productId : route.resourceId;
  return deps.limiter.check(`${subscription.id}|${unit.scope}|${scopeId}`, unit.calls, unit.periodSec);
}

function applyQuota(
  deps: PipelineDeps,
  route: ConfigRoute,
  unit: QuotaUnit,
  subscription: ConfigSubscription,
) {
  const scopeId = unit.scope === "product" ? subscription.productId : route.resourceId;
  const key = deps.quota.keyFor(subscription.id, unit.scope, scopeId, unit.periodSec);
  return deps.quota.check(key, unit.calls);
}

// ------------------------------------------------------------------------------ 10: preconditions

/**
 * What `{{…}}` in a deny body, a header rule or a query rule can name. Built once the caller is
 * known; step 11 adds the path parameters and the operation to it.
 */
export function templateContextOf(ex: Exchange, route: ConfigRoute): TemplateContext {
  const { req, deps, url, subscription, identity, clientCertificate } = ex;
  const ctx: TemplateContext = {
    ...baseContext(),
    "subscription.id": subscription?.id ?? "",
    "subscription.name": subscription?.subscriptionName ?? "",
    "application.id": subscription?.applicationId ?? "",
    "application.name": subscription?.applicationName ?? "",
    "product.id": subscription?.productId ?? "",
    "product.name": subscription?.productName ?? "",
    "resource.name": route.resourceName,
    "revision.rev": String(route.rev),
    environment: deps.table.environment,
    "route.basePath": route.basePath,
    "request.id": deps.requestId,
    "trace.id": traceIdOf(req.headers.get("traceparent")) ?? deps.requestId,
    "client.ip": deps.clientIp,
    "jwt.sub": identity?.method === "jwt" ? identity.subject : "",
    "cert.subject.cn": clientCertificate?.cn ?? "",
    "cert.issuer": clientCertificate?.issuer ?? "",
    "cert.thumbprint": clientCertificate?.thumbprint ?? "",
  };
  for (const [name, value] of url.searchParams) ctx[`query.${name}`] = value;
  for (const [claim, value] of Object.entries(identity?.claims ?? {})) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      ctx[`jwt.claim.${claim}`] = String(value);
    }
  }
  return ctx;
}

function traceIdOf(traceparent: string | null): string | null {
  if (!traceparent) return null;
  const parts = traceparent.split("-");
  return parts.length >= 3 && /^[0-9a-f]{32}$/.test(parts[1]!) ? parts[1]! : null;
}

/** Step 10. The first precondition a request fails answers it, with the rule's own deny. */
export function checkPreconditions(ex: Exchange, route: ConfigRoute, ctx: TemplateContext): Response | null {
  for (const rule of route.policy.preconditions ?? []) {
    if (!precondition(rule, ex)) {
      return ex.finish(
        denyResponse(rule, ex.format, ctx, ex.deps.requestId, { ...ex.rateHeaders, ...ex.corsOut }),
        "precondition",
        `precondition:${checkNameOf(rule)}`,
      );
    }
  }
  return null;
}

function checkNameOf(rule: PreconditionRule): string {
  if (rule.requireHeader) return `header:${rule.requireHeader.name}`;
  if (rule.requireQuery) return `query:${rule.requireQuery.name}`;
  if (rule.requireClientCert) return "clientCert";
  if (rule.requireOperation) return "operation";
  return "unknown";
}

function precondition(rule: PreconditionRule, ex: Exchange): boolean {
  const { req, url, deps } = ex;
  if (rule.requireHeader) {
    return valueMatches(rule.requireHeader, req.headers.get(rule.requireHeader.name), deps.table.references);
  }
  if (rule.requireQuery) {
    return valueMatches(rule.requireQuery, url.searchParams.get(rule.requireQuery.name), deps.table.references);
  }
  if (rule.requireOperation) {
    return rule.requireOperation.methods.some((m) => m.toUpperCase() === req.method.toUpperCase());
  }
  if (rule.requireClientCert) {
    const certificate = ex.clientCertificate;
    if (!certificate || !certificate.verified) return false;
    const check = rule.requireClientCert;
    if (check.issuers?.length && !check.issuers.includes(certificate.issuer)) return false;
    if (check.subjectCns?.length && !check.subjectCns.includes(certificate.cn)) return false;
    if (check.sans?.length && !certificate.sans.some((san) => check.sans!.includes(san))) return false;
    return true;
  }
  return false;
}

function valueMatches(
  check: RequireHeaderCheck | RequireQueryCheck,
  value: string | null,
  references: PipelineDeps["table"]["references"],
): boolean {
  if (value === null) return false;
  if (check.present) return true;
  // Design section 5.6: the estate's `!=` on a header is timing-variable; this one is not.
  if (check.equals !== undefined) return constantTimeEquals(value, check.equals);
  if ("credentialRef" in check && check.credentialRef !== undefined) {
    return secretMatches(value, check.credentialRef, references);
  }
  if (check.pattern !== undefined) {
    // Deviation D8: JS RegExp backtracks, so the input is bounded as well as the pattern.
    if (Buffer.byteLength(value, "utf8") > PATTERN_VALUE_MAX_BYTES) return false;
    return regexFor(check.pattern).test(value);
  }
  return false;
}

function denyResponse(
  rule: PreconditionRule,
  format: ErrorFormatUnit,
  ctx: TemplateContext,
  requestId: string,
  extraHeaders: Record<string, string>,
): Response {
  const status = rule.deny.status;
  const reason = render(rule.deny.reason, ctx);
  const headers: Record<string, string> = {
    ...extraHeaders,
    ...renderDeep(rule.deny.headers ?? {}, ctx),
    "x-request-id": requestId,
  };

  if (rule.deny.body === undefined) {
    return gatewayError(format, status, STATUS_TITLES[status] ?? "Denied", reason, requestId, {}, headers);
  }
  if (typeof rule.deny.body === "string") {
    const body = render(rule.deny.body, ctx);
    return new Response(body, {
      status,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(Buffer.byteLength(body, "utf8")),
        ...headers,
      },
    });
  }
  const body = JSON.stringify(renderDeep(rule.deny.body, ctx));
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(body, "utf8")),
      ...headers,
    },
  });
}
