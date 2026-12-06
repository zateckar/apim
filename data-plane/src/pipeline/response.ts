import type { ValidationArtifact } from "../../../shared/artifact.ts";
import type { ConfigRoute } from "../../../shared/config-doc.ts";
import type { CacheUnit, ValidateUnit } from "../../../shared/policy.ts";
import { mediaTypeOf } from "../../../shared/soap.ts";
import type { Outcome } from "../../../shared/telemetry.ts";
import { render, type TemplateContext } from "../../../shared/template.ts";
import { bodyExcerpt, logTimestamp, MAX_LOGGED_BODY_BYTES } from "../accesslog.ts";
import { DEFAULT_INVALIDATE_ON } from "../backend-auth.ts";
import { cacheableRequest, cacheableResponse, cacheKeyFor, downstreamCacheControl, isCacheable } from "../cache.ts";
import { superviseSse } from "../stream.ts";
import { soapToJson } from "../transform.ts";
import { lifecycleHeaders, type Exchange } from "./exchange.ts";
import type { Upstream } from "./proxy.ts";
import { logValidation, validateResponse, validationDetail } from "./validation.ts";
import {
  countingStream,
  HOP_BY_HOP,
  JSON_MEDIA,
  matchesMedia,
  readResumable,
  takePrefix,
  type Bytes,
} from "./wire.ts";

/**
 * The response cache's two ends — the lookup at step 16 and the store at 23 — and steps 20 to 22,
 * what happens to the backend's answer on its way back: headers, validation, the transform, and
 * the three ways a body leaves (an event stream, streamed through, or read whole).
 */

/** Step 16. `key` is `null` when the request is not cacheable; `hit` is the finished response. */
export function cacheLookup(
  ex: Exchange,
  route: ConfigRoute,
  cacheUnit: CacheUnit | undefined,
  ctx: TemplateContext,
): { key: string | null; hit: Response | null } {
  const { req, deps, url } = ex;
  const keyUnit = route.policy["auth.subscriptionKey"];
  if (!cacheUnit || !isCacheable(req.method) || route.policy["auth.mtls"] || ex.clientCertificate ||
      keyUnit?.forwardCredentials || !cacheableRequest(req.headers)) {
    return { key: null, hit: null };
  }
  let search = url.search;
  if (keyUnit?.in === "query") {
    const query = new URLSearchParams(search);
    query.delete(keyUnit.name);
    const filtered = query.toString();
    search = filtered ? `?${filtered}` : "";
  }
  const key = cacheKeyFor({
    configDigest: deps.table.digest,
    routeId: route.resourceId,
    method: req.method,
    host: req.headers.get("host") ?? url.host,
    pathAndQuery: url.pathname + search,
    subscriptionId: ex.subscription?.id ?? null,
    vary: cacheUnit.vary ?? [],
    headers: req.headers,
    unit: cacheUnit,
  });
  const hit = deps.cache.get(key);
  if (!hit) return { key, hit: null };
  const headers = new Headers(hit.headers);
  headers.set("age", String(Math.floor((Date.now() - hit.storedAtMs) / 1000)));
  headers.set("x-cache", "hit");
  applyResponseHeaders(ex, route, headers, ctx);
  return { key, hit: ex.finish(new Response(hit.body, { status: hit.status, headers }), "cache-hit") };
}

export interface ResponsePlan {
  ctx: TemplateContext;
  validate: ValidateUnit;
  artifact: ValidationArtifact | null;
  cacheKey: string | null;
  cacheUnit: CacheUnit | undefined;
  passCompressed: boolean;
}

/** Steps 20 to 23, for a backend that answered. */
export async function respond(
  ex: Exchange,
  route: ConfigRoute,
  upstream: Upstream,
  plan: ResponsePlan,
): Promise<Response> {
  const { deps, operation } = ex;
  const policy = route.policy;
  const response = upstream.response;
  ex.backendStatus = response.status;

  // 22 — backend-auth invalidation. Invalidate, never retry: the next request gets a fresh token.
  if (
    upstream.backendAuthKey &&
    policy.backendAuth?.type === "oauth2-client-credentials" &&
    (policy.backendAuth.invalidateOnStatus ?? DEFAULT_INVALIDATE_ON).includes(response.status)
  ) {
    deps.tokens.invalidate(upstream.backendAuthKey);
  }

  // 20/21 — response
  const headers = backendHeaders(response, plan.passCompressed);
  const storedHeaders = plan.cacheKey === null ? null : new Headers(headers);
  applyResponseHeaders(ex, route, headers, plan.ctx);
  const status = response.status;
  const bodyless = ex.req.method === "HEAD" || status === 204 || status === 205 || status === 304;
  const body = bodyless ? null : response.body;
  if (bodyless && response.body) void response.body.cancel().catch(() => {});
  const responseState = plan.validate.response ?? "disabled";
  const transform = policy.transform?.response ?? "none";
  const validates =
    responseState !== "disabled" && plan.artifact !== null && operation !== null && operation.schemaState === "ok";
  const cacheUnit = plan.cacheUnit;
  const canStore = plan.cacheKey !== null && cacheUnit !== undefined &&
    cacheableResponse(status, response.headers, cacheUnit);
  /**
   * A single-endpoint RPC protocol keeps its *outcome* in the body as well as its operation: a
   * tool answering "no" is a 200 carrying a JSON-RPC error. Recording that as `upstream-error`
   * would blame the gateway's backend for working correctly, so the body is read here (plan
   * section 9.2, `[R1-13]`). It is affordable because it is bounded by the same `always` cap the
   * request side already applies — 256 KiB by default, because a JSON-RPC call is not an upload.
   */
  const rpcRoute = route.kind === "mcp" || route.kind === "a2a";
  const wantsResponseWork =
    validates ||
    transform === "soap-to-json" ||
    rpcRoute ||
    canStore;

  // SSE: stream, and skip everything on the response side that would have to buffer.
  if (upstream.eventStream && !bodyless) {
    return streamEvents(ex, route, response, headers);
  }
  if (!wantsResponseWork) {
    return streamThrough(ex, upstream, body, headers, plan.passCompressed);
  }

  // Blocking response validation, the transform, the cache and the JSON-RPC outcome all need the
  // whole body. That makes such a route not a streaming route, which the schema already refuses to
  // combine with SSE.
  const cacheOnly = !validates && transform === "none" && !rpcRoute;
  const cap = body ? Math.min(
    plan.validate.always?.maxBodyBytes ?? deps.maxBodyBytes,
    deps.maxBodyBytes,
    cacheOnly ? (plan.cacheUnit?.maxBodyBytes ?? 1024 * 1024) : Infinity,
  ) : 0;
  const blocking = validates && responseState === "blocking";
  let bodyBytes: Bytes;
  let reserved = 0;
  try {
    let read: Awaited<ReturnType<typeof readResumable>>;
    try {
      read = await readResumable(body, cap, bytes => {
        if (!deps.budget.tryReserve(bytes)) return false;
        reserved += bytes;
        return true;
      });
    } catch (error) {
      return failedBody(ex, upstream, error);
    }
    if ("limit" in read) {
      if (blocking) {
        deps.counters.budgetShed();
        await read.resume().cancel().catch(() => {});
        const detail = read.limit === "size"
          ? `the backend's response is larger than ${cap} bytes, so it could not be validated`
          : "this gateway is at its blocking-validation buffer ceiling, so the response could not be " +
            "validated and is refused rather than passed through unchecked";
        return ex.deny(
          502,
          detail,
          "validate-budget",
          {},
          ex.rateHeaders,
        );
      }
      // Not blocking: the *sample* is dropped and counted, not the response (plan `[R2-18]`). A
      // body that does not fit the inspection budget can still be delivered. What was read is put
      // back in front of the rest and the whole thing is streamed on — unvalidated, uncached,
      // and with the JSON-RPC outcome unclassified, all of which are counted rather than silent.
      deps.counters.sampleDropped();
      const release = upstream.release;
      let replayBytes = reserved;
      upstream.release = () => {
        deps.budget.release(replayBytes);
        release?.();
      };
      reserved = 0;
      const rest = read.resume(bytes => {
        const released = Math.min(bytes, replayBytes);
        deps.budget.release(released);
        replayBytes -= released;
      });
      return deliverStream(ex, upstream, rest, headers, plan.passCompressed);
    }
    bodyBytes = read.bytes;
  } finally {
    if (reserved > 0) deps.budget.release(reserved);
  }

  if (validates) {
    const outcome = validateResponse(deps, plan.artifact!, operation!, status, bodyless ? null : bodyBytes, headers, plan.validate);
    if (!outcome.ok) {
      if (responseState === "blocking") {
        deps.counters.rejected();
        logValidation(ex, route, "blocking", "rejected", "response", outcome);
        return ex.deny(
          502,
          `the backend's response does not match this API's contract: ${validationDetail(outcome)}`,
          "validation-rejected",
          { errors: outcome.issues },
          ex.rateHeaders,
        );
      }
      deps.counters.observed();
      logValidation(ex, route, "warning", "observed", "response", outcome);
    }
  }

  // 20 (second half) — the transform runs AFTER validation: the declared schema describes what the
  // backend sends, not what we hand on.
  let outBody: Bytes = bodyBytes;
  if (!bodyless && transform === "soap-to-json") {
    const converted = soapToJson(new TextDecoder().decode(bodyBytes), {
      maxDepth: ex.limits.xml.maxDepth,
      maxElements: ex.limits.xml.maxElements,
      maxBytes: ex.limits.xml.maxBytes,
    });
    if (converted.ok) {
      outBody = new TextEncoder().encode(JSON.stringify(converted.value));
      headers.set("content-type", "application/json; charset=utf-8");
    }
  }

  if (!bodyless) headers.set("content-length", String(outBody.byteLength));

  // 23 — cache store
  if (canStore && plan.cacheKey && cacheUnit && storedHeaders) {
    const maxCacheBody = cacheUnit.maxBodyBytes ?? 1024 * 1024;
    if (outBody.byteLength <= maxCacheBody) {
      const control = downstreamCacheControl(cacheUnit);
      if (control) {
        storedHeaders.set("cache-control", control);
        headers.set("cache-control", control);
      }
      if (transform === "soap-to-json" && headers.get("content-type")) {
        storedHeaders.set("content-type", headers.get("content-type")!);
      }
      if (!bodyless) storedHeaders.set("content-length", String(outBody.byteLength));
      deps.cache.set(plan.cacheKey, {
        status,
        headers: [...storedHeaders].filter(([name]) => name !== "age" && name !== "x-cache"),
        body: bodyless ? null : outBody,
        storedAtMs: Date.now(),
        expiresAtMs: Date.now() + cacheUnit.ttlSec * 1000,
      });
      headers.set("x-cache", "miss");
    }
  }

  const finalOutcome: Outcome =
    status >= 400
      ? "upstream-error"
      : rpcRoute && rpcErrorInBody(bodyBytes, headers)
        ? "rpc-error"
        : "ok";
  if (ex.captureBodies) ex.logged.responseBody = bodyExcerpt(outBody);
  const finalDurationMs = ex.elapsed();
  ex.stamp(headers, finalDurationMs);
  ex.writeLog({ status, outcome: finalOutcome, durationMs: finalDurationMs });
  ex.emit(status, finalOutcome, outBody.byteLength, finalDurationMs);
  return new Response(bodyless ? null : outBody, { status, headers });
}

/** Headers representing the stored backend response, before request-specific policy is applied. */
function backendHeaders(upstream: Response, passCompressed: boolean): Headers {
  const headers = new Headers();
  for (const [name, value] of upstream.headers) {
    if (!HOP_BY_HOP.has(name.toLowerCase())) headers.set(name, value);
  }
  if (passCompressed) {
    // Nothing was decoded, so the upstream's framing headers describe the body being forwarded and
    // travel as they arrived. `Vary` is the correctness half: without it an intermediary that
    // cached this answer could hand a gzip body to a caller that never asked for one.
    if (headers.has("content-encoding")) {
      const vary = headers.get("vary");
      const already = (vary ?? "")
        .split(",")
        .some((value) => value.trim().toLowerCase() === "accept-encoding");
      if (!already) headers.set("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
    }
  } else if (upstream.headers.has("content-encoding")) {
    // The body reaching us is already decoded, so the upstream's framing headers would be a lie.
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  return headers;
}

function applyResponseHeaders(ex: Exchange, route: ConfigRoute, headers: Headers, ctx: TemplateContext): void {
  for (const [name, value] of Object.entries(ex.rateHeaders)) headers.set(name, value);
  for (const [name, value] of Object.entries(lifecycleHeaders(route))) headers.set(name, value);
  for (const [name, value] of Object.entries(ex.corsOut)) headers.set(name, value);

  const rules = route.policy["headers.response"];
  for (const name of rules?.remove ?? []) headers.delete(name);
  for (const [name, value] of Object.entries(rules?.set ?? {})) {
    headers.set(name, render(value, ctx));
  }
  for (const [name, value] of Object.entries(rules?.append ?? {})) {
    headers.append(name, render(value, ctx));
  }
  for (const [name, value] of Object.entries(rules?.skip ?? {})) {
    if (!headers.has(name)) headers.set(name, render(value, ctx));
  }
  headers.set("x-request-id", ex.deps.requestId);
}

async function streamEvents(
  ex: Exchange,
  route: ConfigRoute,
  upstream: Response,
  headers: Headers,
): Promise<Response> {
  const { deps, subscription } = ex;
  const passthrough = route.policy.passthrough!;
  const status = upstream.status;
  const admission = deps.streams.admit(route.resourceId, passthrough);
  if (admission !== "ok") {
    await upstream.body?.cancel().catch(() => {});
    return ex.deny(
      503,
      admission === "route-full"
        ? "this route is at its concurrent-connection ceiling"
        : "this gateway instance is at its concurrent-stream ceiling",
      admission === "route-full" ? "upgrade-rejected" : "upgrade-saturated",
      {},
      { ...ex.rateHeaders, "retry-after": "5" },
    );
  }
  // Stamped with the time to the *first* byte, which for a stream is the only latency this
  // gateway is responsible for: everything after it is the backend's pace, not ours.
  ex.stamp(headers, ex.elapsed());
  const counted = ex.emit(status, "ok", 0);
  deps.setSocketTimeout?.(0);
  const supervised = superviseSse(
    upstream.body!,
    passthrough,
    deps.streams,
    { resourceId: route.resourceId, subscriptionId: subscription?.id ?? null },
    (reason, bytes) => {
      counted?.addBytesOut(bytes);
      deps.log?.({
        ts: logTimestamp(),
        requestId: deps.requestId,
        kind: "sse",
        resourceId: route.resourceId,
        subscriptionId: subscription?.id ?? null,
        bytesOut: bytes,
        closeReason: reason,
      });
    },
  );
  return new Response(supervised, { status, headers });
}

/** A response nothing on this side has to read: forwarded as it arrives, counted as it goes. */
async function streamThrough(
  ex: Exchange,
  upstream: Upstream,
  body: ReadableStream<Uint8Array> | null,
  headers: Headers,
  passCompressed: boolean,
): Promise<Response> {
  // Streamed to the caller, so the excerpt is taken the same way the request's was: a bounded
  // prefix, put back in front of the stream that is forwarded.
  let outStream = body;
  if (ex.captureBodies && outStream) {
    const taken = await takePrefix(outStream, MAX_LOGGED_BODY_BYTES + 1);
    // Capture runs before the downstream headers. A broken body can still be answered as a 5xx.
    if (!taken.ok) {
      ex.logged.responseBody = bodyExcerpt(taken.prefix);
      return failedBody(ex, upstream, taken.error);
    }
    ex.logged.responseBody = bodyExcerpt(taken.prefix);
    outStream = taken.stream;
  }
  return deliverStream(ex, upstream, outStream, headers, passCompressed);
}

function deliverStream(
  ex: Exchange,
  upstream: Upstream,
  body: ReadableStream<Uint8Array> | null,
  headers: Headers,
  passCompressed: boolean,
): Response {
  const { status } = upstream.response;
  const outcome: Outcome = status >= 400 ? "upstream-error" : "ok";
  const durationMs = ex.elapsed();
  ex.stamp(headers, durationMs);
  ex.writeLog({ status, outcome, durationMs });
  const counted = ex.emit(status, outcome, 0, durationMs);
  if (!body) return new Response(null, { status, headers });
  const declared = counted ? declaredBodyBytes(upstream.response, passCompressed) : null;
  if (declared !== null) {
    counted?.addBytesOut(declared);
  }
  const release = upstream.release;
  if (!release && (!counted || declared !== null)) return new Response(body, { status, headers });
  const response = new Response(countingStream(body, (bytes) => {
    release?.();
    if (declared === null) counted?.addBytesOut(bytes);
  }), { status, headers });
  upstream.release = undefined;
  return response;
}

function failedBody(ex: Exchange, upstream: Upstream, error: unknown): Response {
  if (ex.req.signal.aborted) {
    return ex.deny(499, "the client disconnected during the backend response", "client-gone", {}, ex.rateHeaders);
  }
  if (upstream.deadline.aborted) {
    return ex.deny(504, "the backend response body exceeded the deadline", "backend-timeout", {}, ex.rateHeaders);
  }
  ex.logged.failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return ex.deny(
    502,
    "the backend's response body ended before it was complete",
    "upstream-error",
    {},
    ex.rateHeaders,
  );
}

/**
 * The response body's size according to the backend, or `null` when that cannot be trusted.
 *
 * The trap is compression. The runtime decompresses transparently, so a gzipped response arrives
 * with its body already expanded while `Content-Length` still describes the *compressed* bytes.
 * It leaves `Content-Encoding` in place when it does that, which is what makes the case
 * detectable: no encoding header means nothing was expanded underneath us.
 *
 * `carriedThrough` is the other half of that: when the gateway asked the runtime not to decode,
 * the declared length describes exactly the bytes being forwarded, and those bytes are what went
 * on the wire — which is what the counter is for.
 */
function declaredBodyBytes(upstream: Response, carriedThrough = false): number | null {
  if (!carriedThrough && upstream.headers.has("content-encoding")) return null;
  const raw = upstream.headers.get("content-length");
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Whether a JSON-RPC response carries an `error`. Read rather than validated: the question is
 * which outcome to *count*, so a body that does not parse is simply not an RPC error — the
 * response is passed through either way, and whether it matches the contract is a separate check
 * with its own state and its own counters.
 */
function rpcErrorInBody(bytes: Bytes, headers: Headers): boolean {
  if (bytes.byteLength === 0) return false;
  if (!matchesMedia(mediaTypeOf(headers.get("content-type")), JSON_MEDIA)) return false;
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    return (value as Record<string, unknown>).error !== undefined;
  } catch {
    return false;
  }
}
