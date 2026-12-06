import { selectionOrder, type BreakerSettings } from "../../../shared/backend.ts";
import type { BackendEntry, ConfigRoute } from "../../../shared/config-doc.ts";
import { DEFAULT_TIMEOUT_MS, isIdempotent, type PolicyDocument } from "../../../shared/policy.ts";
import { joinBackend } from "../../../shared/routing.ts";
import { roundMs, type Outcome } from "../../../shared/telemetry.ts";
import { applyBackendAuth, tokenCacheKey } from "../backend-auth.ts";
import type { PipelineDeps } from "../pipeline.ts";
import { backendTlsOptions } from "./backend-tls.ts";
import type { Exchange } from "./exchange.ts";
import type { OperationPolicy } from "./operation.ts";
import type { Outbound } from "./upstream.ts";
import { isEventStream } from "./wire.ts";

/**
 * Steps 17 to 19: backend select, backend auth and the call itself — the whole-request deadline,
 * retries, the bulkhead and the circuit breaker. `formal/Formal/Breaker.lean` models this
 * function's use of the breaker ("Callers that leave without settling"): every attempt it admits
 * ends in exactly one of `onSuccess`, `onFailure` or `release`.
 */

/** What the backend answered, with what step 22 needs to invalidate a token it refused. */
export interface Upstream {
  response: Response;
  backendAuthKey: string | null;
  deadline: AbortSignal;
  eventStream: boolean;
  release?: () => void;
}

export function breakerOf(route: ConfigRoute): BreakerSettings | null {
  const unit = route.policy.circuitBreaker;
  if (!unit) return null;
  return {
    failures: unit.failures,
    windowSec: unit.windowSec,
    openSec: unit.openSec,
    halfOpenProbes: unit.halfOpenProbes ?? 1,
  };
}

export function firstBackend(deps: PipelineDeps, route: ConfigRoute): BackendEntry | null {
  const settings = breakerOf(route);
  const order = selectionOrder(
    route.backend.pool,
    route.backend.rule,
    deps.table.nextCursor(route.resourceId),
    (url) => deps.breaker.state(`${route.resourceId}|${url}`, settings) !== "open",
  );
  return order[0] ?? null;
}

export async function proxy(
  ex: Exchange,
  route: ConfigRoute,
  outbound: Outbound,
  opPolicy: OperationPolicy,
  passCompressed: boolean,
): Promise<Response | Upstream> {
  const { req, deps, logged } = ex;
  const policy = route.policy;
  const rateHeaders = ex.rateHeaders;

  // 17 — backend select, 18 — backend auth, 19 — proxy
  const timeoutMs = opPolicy.timeoutMs ?? policy.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadlineAt = performance.now() + timeoutMs;
  // Give the handler time to write a typed timeout before the listener closes an idle socket.
  deps.setSocketTimeout?.(Math.ceil(timeoutMs / 1000) + 1);
  const breakerSettings = breakerOf(route);
  const order = selectionOrder(route.backend.pool, route.backend.rule, deps.table.nextCursor(route.resourceId), (backendUrl) =>
    deps.breaker.state(`${route.resourceId}|${backendUrl}`, breakerSettings) !== "open",
  );
  if (order.length === 0) {
    return ex.deny(503, "this route has no backend configured", "backend-unreachable", {}, rateHeaders);
  }

  const retries = policy.retries;
  const maxAttempts = retries
    ? // The method the backend receives, which is what a replay repeats: a Kafka produce is a POST
      // whatever the caller sent.
      retries.idempotentOnly !== false && !isIdempotent(outbound.method)
      ? 1
      : // A body that was streamed cannot be replayed, so only a request with no body, or one that
        // blocking validation already buffered, can be retried past the first attempt (plan [R1-11]).
        ex.body.stream !== null
        ? 1
        : Math.min(retries.attempts + 1, order.length + 1)
    : 1;

  const gate = deps.gate;
  const concurrency = policy.concurrency;
  const admission = gate ? gate.tryAcquire(route.resourceId, concurrency?.maxInFlight) : "ok";
  if (admission !== "ok") {
    const retryAfter = String(concurrency?.retryAfterSec ?? 1);
    return ex.deny(
      503,
      admission === "route-saturated"
        ? `this route already has ${concurrency?.maxInFlight} requests in flight to its backends on ` +
            "this instance; the request was shed rather than queued"
        : "this gateway instance is at its concurrent-request ceiling; the request was shed rather than queued",
      admission,
      admission === "route-saturated"
        ? { maxInFlight: concurrency?.maxInFlight, scope: "route" }
        : { maxInFlight: gate?.maxTotal, scope: "instance" },
      { ...rateHeaders, "retry-after": retryAfter },
    );
  }

  const clientGone = req.signal;
  const doFetch = deps.fetchImpl ?? fetch;
  let upstream: Upstream | null = null;
  let lastError: { status: number; detail: string; outcome: Outcome; backend: string } | null = null;
  let usedBackend: BackendEntry | null = null;
  let backendAuthKey: string | null = null;

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const entry = order[Math.min(attempt, order.length - 1)]!;
      const breakerKey = `${route.resourceId}|${entry.url}`;
      if (!deps.breaker.tryAcquire(breakerKey, breakerSettings)) {
        lastError = {
          status: 503,
          detail: `the circuit breaker is open for ${new URL(entry.url).origin}`,
          outcome: "pool-open",
          backend: entry.url,
        };
        continue;
      }
      usedBackend = entry;

      // Every admitted attempt ends in exactly one of `onSuccess`, `onFailure` or `release`. The
      // exits below that learn nothing about the backend — no token, no time left, a body over its
      // cap, a caller that left, anything thrown — reach the `finally` unsettled and give the slot
      // back; before, a half-open probe that left by one of them held it for good
      // (`formal/Formal/Breaker.lean`, "Callers that leave without settling").
      let settled = false;
      const settle = (ok: boolean): void => {
        settled = true;
        if (ok) deps.breaker.onSuccess(breakerKey, breakerSettings);
        else deps.breaker.onFailure(breakerKey, breakerSettings);
      };
      try {
        const auth = await applyBackendAuth(
          policy.backendAuth,
          {
            method: outbound.method,
            operationTemplate: ex.operation?.template ?? ex.relativePath,
            references: deps.table.references,
          },
          deps.tokens,
        );
        // Not a success: the backend was never called, and `onSuccess` here closed a half-open
        // breaker on no evidence at all.
        if (!auth.ok) return ex.deny(auth.status, auth.detail, "backend-unreachable", {}, rateHeaders);
        backendAuthKey = tokenCacheKey(policy.backendAuth ?? { type: "none" });
        const attemptHeaders = new Headers(outbound.headers);
        for (const [name, value] of Object.entries(auth.headers)) attemptHeaders.set(name, value);
        let attemptQuery = outbound.query;
        if (auth.query) {
          const merged = new URLSearchParams(outbound.renderedQuery);
          for (const [name, value] of Object.entries(auth.query)) merged.set(name, value);
          attemptQuery = merged.toString() ? `?${merged.toString()}` : "";
        }

        // The timeout is the WHOLE-request budget: each attempt gets what remains, so `attempts`
        // does not multiply the worst case a caller waits (plan [R1-12]).
        const remaining = Math.ceil(deadlineAt - performance.now());
        if (remaining <= 0) {
          lastError = {
            status: 504,
            detail: `the backend did not respond within ${timeoutMs}ms`,
            outcome: "backend-timeout",
            backend: entry.url,
          };
          break;
        }

        const target = joinBackend(entry.url, outbound.path, attemptQuery);
        // An event stream has a deadline to establish it and its own limits thereafter.
        // The ordinary HTTP path can use a native signal for the entire transfer.
        const streamDeadline = policy.passthrough?.sse ? new AbortController() : null;
        const timer = streamDeadline
          ? setTimeout(() => streamDeadline.abort(new DOMException("backend deadline expired", "TimeoutError")), remaining)
          : undefined;
        timer?.unref();
        const deadline = streamDeadline?.signal ?? AbortSignal.timeout(remaining);
        const init: RequestInit & { duplex?: "half"; tls?: unknown; decompress?: boolean; timeout?: boolean } = {
          method: outbound.method,
          headers: attemptHeaders,
          redirect: "manual",
          signal: clientGone ? AbortSignal.any([clientGone, deadline]) : deadline,
          // The runtime decodes a compressed response by default, which is right when the gateway
          // has to read it and pure cost when it does not.
          ...(passCompressed ? { decompress: false } : {}),
          ...(streamDeadline ? { timeout: false } : {}),
        };
        const tls = target.startsWith("https:") ? backendTlsOptions(route, deps) : undefined;
        if (tls) init.tls = tls;
        if (ex.body.buffered) init.body = ex.body.buffered;
        else if (ex.body.stream) {
          init.body = ex.body.stream;
          init.duplex = "half";
        }

        const attemptStarted = performance.now();
        try {
          const response = await doFetch(target, init);
          // Backend latency is measured to headers. Fractional, because it is
          // subtracted from a fractional total to produce this gateway's own cost.
          logged.backendMs = roundMs(performance.now() - attemptStarted);
          if (isRetryable(response.status, retries) && attempt + 1 < maxAttempts) {
            settle(false);
            lastError = {
              status: response.status,
              detail: `the backend answered ${response.status}`,
              outcome: "upstream-error",
              backend: entry.url,
            };
            // The body is drained so the connection can be reused for the next attempt.
            await response.body?.cancel().catch(() => {});
            continue;
          }
          settle(!(response.status >= 500 && retries?.on.includes(String(response.status) as never)));
          const eventStream = policy.passthrough?.sse === true && response.body !== null &&
            isEventStream(response.headers);
          upstream = { response, backendAuthKey, deadline, eventStream, release: gate && (() => gate.release(route.resourceId)) };
          break;
        } catch (err) {
          if (ex.body.overCap) return ex.tooLarge();
          // Which signal fired decides what this was: a caller that left is not a backend that was
          // slow, and counting it as one would put 504s in the dashboard for requests nobody
          // awaited. Nor is it a backend that answered, so the slot is released, not settled.
          if (clientGone?.aborted) {
            return ex.deny(
              499,
              "the client disconnected before the backend answered; the upstream call was abandoned too",
              "client-gone",
              { backend: new URL(entry.url).origin },
              rateHeaders,
            );
          }
          const error = err as Error;
          const timedOut = deadline.aborted || error.name === "TimeoutError" || error.name === "AbortError";
          logged.backendMs = roundMs(performance.now() - attemptStarted);
          /*
           * The transport's own words, kept whole and kept whatever the body window says.
           *
           * A refused connection, a reset, a TLS handshake that failed on a name or an expired
           * certificate, a DNS answer that did not come: these are the failures where the response
           * the caller sees ("could not reach the backend") is the least useful sentence anybody
           * has, and the runtime's message — `ECONNREFUSED`, `CERT_HAS_EXPIRED`, a hostname
           * mismatch — is the one that ends the investigation. `cause` carries it when the error
           * itself is a wrapper, which is what a TLS failure usually arrives as.
           */
          const cause = (error as { cause?: unknown }).cause;
          const causeText =
            cause instanceof Error ? `: ${cause.message}` : typeof cause === "string" ? `: ${cause}` : "";
          logged.failure = `${error.name}: ${error.message}${causeText} (backend ${new URL(entry.url).origin})`;
          settle(false);
          lastError = {
            status: timedOut ? 504 : 502,
            detail: timedOut
              ? `the backend did not respond within ${timeoutMs}ms`
              : `could not reach the backend: ${error.message}`,
            outcome: timedOut ? "backend-timeout" : "backend-unreachable",
            backend: entry.url,
          };
          const canRetry =
            attempt + 1 < maxAttempts &&
            (retries?.on.includes(timedOut ? "timeout" : "connect") ?? false);
          if (!canRetry) break;
        } finally {
          if (!upstream || upstream.eventStream || !upstream.response.body) clearTimeout(timer);
          else if (timer) {
            const release = upstream.release;
            upstream.release = () => {
              clearTimeout(timer);
              release?.();
            };
          }
        }
      } finally {
        if (!settled) deps.breaker.release(breakerKey, breakerSettings);
      }
    }
  } finally {
    // An answered attempt hands off its slot to the response stage.
    if (!upstream) gate?.release(route.resourceId);
  }

  if (upstream) return upstream;

  const reopens = usedBackend
    ? Math.ceil(deps.breaker.reopensInMs(`${route.resourceId}|${usedBackend.url}`, breakerSettings) / 1000)
    : 1;
  const failure = lastError ?? {
    status: 503,
    detail: "no backend accepted the request",
    outcome: "pool-open" as Outcome,
    backend: "",
  };
  const headers =
    failure.outcome === "pool-open"
      ? { ...rateHeaders, "retry-after": String(Math.max(1, reopens)) }
      : rateHeaders;
  return ex.deny(
    failure.status,
    failure.detail,
    failure.outcome,
    failure.backend ? { backend: new URL(failure.backend).origin } : {},
    headers,
  );
}

function isRetryable(status: number, retries: PolicyDocument["retries"]): boolean {
  if (!retries) return false;
  return retries.on.includes(String(status) as never);
}

