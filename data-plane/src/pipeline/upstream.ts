import type { ConfigRoute } from "../../../shared/config-doc.ts";
import { renderPathTemplate } from "../../../shared/opmatch.ts";
import { DEFAULT_TIMEOUT_MS, type CacheUnit, type ValidateUnit } from "../../../shared/policy.ts";
import { joinBackend } from "../../../shared/routing.ts";
import { mediaTypeOf } from "../../../shared/soap.ts";
import { render, type TemplateContext } from "../../../shared/template.ts";
import { isCacheable } from "../cache.ts";
import type { UpgradeIntent } from "../stream.ts";
import { backendTlsOptions } from "./backend-tls.ts";
import { traceStateFor } from "../trace.ts";
import { readJsonBody } from "../validate.ts";
import type { Exchange } from "./exchange.ts";
import { firstBackend } from "./proxy.ts";
import { HOP_BY_HOP, JSON_MEDIA, matchesMedia, type Bytes } from "./wire.ts";

/**
 * Steps 13 and 14: the request the backend will receive, as opposed to the one the caller sent —
 * its method, path, query and headers — and the WebSocket hand-over, which is the last thing a
 * request can become before it reaches the proxy.
 */

/** What every backend attempt sends, before backend auth adds its own headers or query. */
export interface Outbound {
  method: string;
  path: string;
  /** `?…`, or empty. */
  query: string;
  /** The same query without its `?`, for backend auth to merge its own parameters into. */
  renderedQuery: string;
  headers: Headers;
}

/*
 * Whether this response may be carried through in whatever encoding the backend chose.
 *
 * The decision is made *here*, on the request, rather than on the response — because what makes
 * a compressed response cheap is not decoding it, and the only way to have a compressed response
 * at all is to have asked for one. Everything the test depends on is already resolved: the
 * validation state, the artifact, the operation, the transform, the cache unit and the route's
 * kind. The one thing that is not is the status, so the question asked is whether this operation
 * *could* validate a response rather than whether it will validate this one.
 *
 * `passthrough.sse` is excluded on its own merits: compressing an event stream makes the encoder
 * buffer, which is exactly the latency the stream exists to avoid.
 */
export function mayCarryEncoding(
  ex: Exchange,
  route: ConfigRoute,
  validate: ValidateUnit,
  cacheUnit: CacheUnit | undefined,
): boolean {
  const { req } = ex;
  const policy = route.policy;
  return (
    // A window that is open is a window somebody has to be able to read: an excerpt of gzip is not
    // a body anybody can look at, so capturing costs the passthrough for as long as it lasts.
    !ex.captureBodies &&
    // Only what the caller negotiated. The runtime supplies an `Accept-Encoding` of its own when a
    // request carries none, so without this test a caller that asked for nothing could be handed a
    // gzip body it never agreed to — and by the time that is visible the chance to decode it has
    // gone. A caller that asks for no encoding gets exactly what it got before this existed.
    (req.headers.get("accept-encoding") ?? "").trim().length > 0 &&
    !(validate.response !== undefined && validate.response !== "disabled") &&
    (policy.transform?.response ?? "none") === "none" &&
    route.kind !== "mcp" &&
    route.kind !== "a2a" &&
    !(cacheUnit && isCacheable(req.method)) &&
    !policy.passthrough?.sse
  );
}

/** Steps 13 and 14. May replace `ex.body` — a `kafkaProduce` route sends an envelope, not the body. */
export function outboundRequest(
  ex: Exchange,
  route: ConfigRoute,
  ctx: TemplateContext,
  validate: ValidateUnit,
  passCompressed: boolean,
): Response | Outbound {
  const { req, deps, url } = ex;
  const policy = route.policy;

  // 13 — rewrite
  const rewrite = policy.rewrite;
  /*
   * The base path is the *gateway's* address for this API, not the backend's, so it comes off
   * before the backend is called — `/business-support/events/orders/v1/pets` on a backend of
   * `https://petstore.swagger.io/v2` is `GET /v2/pets`, not `/v2/business-support/events/…`.
   *
   * This defaulted to `false`, which meant an API published with no `rewrite` unit forwarded the
   * whole public path and every backend answered 404 for a URL it had never heard of. Nothing
   * chose that: `POLICY_CATALOG`'s own `defaultValue` for the unit is `{ stripBasePath: true }`,
   * every API in the perf and capacity harnesses sets it, and 56 places across the test suite set
   * it — a flag that every caller has to turn on is a default that is the wrong way round.
   * `stripBasePath: false` is still the opt-out, for a backend mounted at the same path the
   * gateway publishes.
   */
  const strip = rewrite?.stripBasePath ?? true;
  let path = strip ? ex.relativePath : url.pathname;
  if (rewrite?.path) {
    const rendered = renderPathTemplate(rewrite.path, ex.pathParams);
    path = strip ? rendered : `${route.basePath === "/" ? "" : route.basePath}${rendered}`;
  }

  /*
   * 13 and 15 at once, for `kafkaProduce`: the upstream call is a Confluent REST Proxy v3 produce,
   * so the unit writes its path, method and body outright (api-policy-controls, "Produce to Kafka
   * through the Confluent REST Proxy"). It sits here rather than earlier so request validation at
   * 12 has already judged the *caller's* body against the API's own schema; what the proxy
   * receives is an envelope nobody's definition describes. `validateDocument` refuses `rewrite`
   * and `transform` beside it, so nothing above is being overridden that anybody wrote.
   */
  let method = req.method;
  const kafka = policy.kafkaProduce;
  if (kafka) {
    const topic = ex.operation ? ex.pathParams.topic : undefined;
    if (topic === undefined || topic === "") {
      return ex.deny(
        500,
        "this route produces to Kafka, and its contract has no {topic} path parameter to take the " +
          "topic from — the API's definition needs an operation like POST /topics/{topic}",
        "route-misconfigured",
        {},
        ex.rateHeaders,
      );
    }
    const media = mediaTypeOf(req.headers.get("content-type"));
    if (!matchesMedia(media, JSON_MEDIA)) {
      return ex.deny(
        415,
        `this route produces a JSON record, so it accepts application/json (got "${media || "nothing"}")`,
        "content-type",
        {},
        ex.rateHeaders,
      );
    }
    // Read with the route's own JSON limits, so the record is the document the always block agreed
    // to — and an empty body is refused here rather than produced as a record with no value.
    const read = readJsonBody(new TextDecoder().decode(ex.body.buffered ?? new Uint8Array()), validate);
    if ("error" in read) {
      return ex.deny(
        400,
        `the request body is not acceptable JSON: ${read.error.message}`,
        "validation-rejected",
        {},
        ex.rateHeaders,
      );
    }
    const envelope = JSON.stringify({ value: { type: "JSON", data: read.value } });
    // Buffered, so a retry can replay it exactly as it could the caller's own body.
    ex.body.buffered = new TextEncoder().encode(envelope) as Bytes;
    ex.body.stream = null;
    method = "POST";
    path = `/v3/clusters/${kafka.clusterId}/topics/${encodeURIComponent(topic)}/records`;
  }

  const keyUnit = policy["auth.subscriptionKey"];
  const params = new URLSearchParams(
    rewrite?.path && rewrite.copyUnmatchedParams === false ? "" : url.search,
  );
  if (keyUnit?.in === "query" && !keyUnit.forwardCredentials) params.delete(keyUnit.name);
  for (const name of rewrite?.query?.remove ?? []) params.delete(name);
  for (const [name, value] of Object.entries(rewrite?.query?.set ?? {})) {
    params.set(name, render(value, ctx));
  }
  const renderedQuery = params.toString();
  const query = renderedQuery ? `?${renderedQuery}` : "";

  // 14 — request headers
  const headers = new Headers();
  for (const [name, value] of req.headers) {
    if (!HOP_BY_HOP.has(name.toLowerCase())) headers.set(name, value);
  }
  headers.delete("host");
  headers.delete("content-length");
  /*
   * Kept as the caller wrote it when the response will be carried through as it arrives.
   *
   * Otherwise it is set to `identity` rather than deleted, which is the correction to an
   * assumption this line used to carry. Deleting it does not mean "do not compress": the runtime
   * supplies an `Accept-Encoding` of its own when a request has none, so the backend compressed,
   * the runtime expanded it again, and both machines paid for an encoding nobody wanted. Saying
   * `identity` is how a proxy that has to read the body asks for one it can read.
   */
  if (!passCompressed) headers.set("accept-encoding", "identity");

  /*
   * W3C Trace Context. The backend is handed a `traceparent` naming *this* hop as its parent, so
   * the call it makes onward joins the same trace — which is what makes one identifier follow a
   * request across the portal, this gateway and whatever the backend calls next. `tracestate` is
   * vendor data this gateway carries and never reads, and only when the trace was continued: it
   * belongs to a trace, so attaching it to one started here would be a claim about somebody else's
   * call.
   */
  headers.set("traceparent", ex.trace.header);
  const traceState = traceStateFor(ex.trace, req.headers.get("tracestate"));
  if (traceState) headers.set("tracestate", traceState);
  else headers.delete("tracestate");

  if (keyUnit && !keyUnit.forwardCredentials && keyUnit.in === "header") headers.delete(keyUnit.name);
  // The inbound Authorization belongs to this gateway's auth, not the backend's. A route with no
  // auth unit does not own the credential, so it is left alone there. Four named units, not
  // `AUTH_UNITS`: auth.mtls reads the proxy's certificate headers, never this one, and has no
  // `forwardCredentials` to consult.
  const basicUnit = policy["auth.basic"];
  const jwtUnit = policy["auth.jwt"];
  const introspectionUnit = policy["auth.introspection"];
  const ownsAuthorization = Boolean(keyUnit || basicUnit || jwtUnit || introspectionUnit);
  const forwards =
    (keyUnit?.forwardCredentials ?? false) ||
    (basicUnit?.forwardCredentials ?? false) ||
    (jwtUnit?.forwardCredentials ?? false) ||
    (introspectionUnit?.forwardCredentials ?? false);
  if (ownsAuthorization && !forwards) headers.delete("authorization");

  const headerRules = policy["headers.request"];
  for (const name of headerRules?.remove ?? []) headers.delete(name);
  for (const [name, value] of Object.entries(headerRules?.set ?? {})) {
    headers.set(name, render(value, ctx));
  }
  for (const [name, value] of Object.entries(headerRules?.append ?? {})) {
    headers.append(name, render(value, ctx));
  }
  for (const [name, value] of Object.entries(headerRules?.skip ?? {})) {
    if (!headers.has(name)) headers.set(name, render(value, ctx));
  }
  // After the rules, not before: the body is the unit's envelope, and its media type is part of it.
  // The caller's `+json` subtype described the caller's document, not the REST Proxy's.
  if (kafka) headers.set("content-type", "application/json");

  if (deps.trustedPeer) {
    // Append the address this hop received from — the proxy — so the chain reads
    // `client, …, proxy`. `clientIp` is already inside it, put there by that proxy.
    const inbound = req.headers.get("x-forwarded-for");
    const peer = deps.peerIp ?? deps.clientIp;
    headers.set("x-forwarded-for", inbound ? `${inbound}, ${peer}` : peer);
  } else {
    // Not behind a trusted proxy: an inbound X-Forwarded-For is a claim, not evidence.
    headers.set("x-forwarded-for", deps.clientIp);
  }
  headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
  headers.set("x-forwarded-host", req.headers.get("host") ?? "");
  headers.set("x-request-id", deps.requestId);

  return { method, path, query, renderedQuery, headers };
}

/**
 * WebSocket: the whole request-side pipeline has run; hand the connection over. `null` for every
 * request that is not an upgrade on a route that allows one.
 */
export function upgradeFor(
  ex: Exchange,
  route: ConfigRoute,
  outbound: Outbound,
  operationTimeoutMs: number | undefined,
): Response | UpgradeIntent | null {
  const { req, deps, subscription } = ex;
  const passthrough = route.policy.passthrough;
  if (!passthrough?.websocket || req.headers.get("upgrade")?.toLowerCase() !== "websocket") return null;

  const admission = deps.streams.admit(route.resourceId, passthrough);
  if (admission !== "ok") {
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
  const backend = firstBackend(deps, route);
  if (!backend) return ex.deny(503, "every backend for this route is unavailable", "pool-open", {}, ex.rateHeaders);
  const target = joinBackend(backend.url, outbound.path, outbound.query).replace(/^http/, "ws");
  const wsHeaders: Record<string, string> = {};
  for (const [name, value] of outbound.headers) {
    if (name === "sec-websocket-key" || name === "sec-websocket-version" || name === "upgrade") continue;
    wsHeaders[name] = value;
  }
  return {
    kind: "upgrade",
    target,
    tls: target.startsWith("wss:") ? backendTlsOptions(route, deps) : undefined,
    headers: wsHeaders,
    resourceId: route.resourceId,
    resourceName: route.resourceName,
    subscriptionId: subscription?.id ?? null,
    applicationId: subscription?.applicationId ?? null,
    requestId: deps.requestId,
    passthrough,
    timeoutMs: operationTimeoutMs ?? route.policy.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    startedMs: Date.now(),
    clientIp: deps.clientIp,
  };
}
