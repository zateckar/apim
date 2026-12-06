import type {
  ConfigLimits,
  ConfigOperation,
  ConfigRoute,
  ConfigSubscription,
} from "../../../shared/config-doc.ts";
import type { ErrorFormatUnit } from "../../../shared/policy.ts";
import { roundMs, type Outcome } from "../../../shared/telemetry.ts";
import { bodyExcerpt, logTimestamp, MAX_LOGGED_BODY_BYTES, redactQuery } from "../accesslog.ts";
import type { ClientCertificate, Identity } from "../identity.ts";
import type { PipelineDeps } from "../pipeline.ts";
import { DEFAULT_ERROR_FORMAT, gatewayError, STATUS_TITLES } from "../respond.ts";
import { traceContextFrom, type TraceContext } from "../trace.ts";
import { readResumable, takePrefix, type Bytes } from "./wire.ts";

/**
 * The request body as the stages hand it on: `stream` until something has to read it whole, then
 * `buffered` — the only form a retry can replay (plan [R1-11]). `overCap` is set by the capped
 * stream the moment the caller sends one byte more than the route allows.
 */
export interface RequestBody {
  stream: ReadableStream<Uint8Array> | null;
  buffered: Bytes | null;
  overCap: boolean;
}

/**
 * Design section 4.2. Set on **every** response for a deprecated route, including rejections: a
 * consumer being rate limited still needs to know the version is going away.
 */
export function lifecycleHeaders(route: ConfigRoute): Record<string, string> {
  if (route.lifecycle === "active") return {};
  const headers: Record<string, string> = { deprecation: "true" };
  if (route.sunsetAt) {
    const at = new Date(route.sunsetAt);
    if (!Number.isNaN(at.getTime())) headers.sunset = at.toUTCString();
  }
  return headers;
}

/**
 * One request on its way through the pipeline: what the access line, the telemetry cell and a
 * rejection need to know about it, filled in by the stages as they learn it. A field still at its
 * initial value is a stage that was never reached — which is what the access line reports as
 * `null` (project.md, "The Access Log Line").
 *
 * The stages in the sibling files read and write it; none of them writes a line, a cell or an
 * error body of its own, so a refusal at step 4 and a streamed 200 are recorded by the same code.
 */
export class Exchange {
  readonly started = performance.now();
  readonly url: URL;
  readonly limits: ConfigLimits;
  /** The trace this call belongs to: continued from the caller, or started here. */
  readonly trace: TraceContext;

  route: ConfigRoute | null = null;
  /** The request path under the route's base path: what operations and rewrites are written against. */
  relativePath = "";
  subscription: ConfigSubscription | null = null;
  identity: Identity | null = null;
  clientCertificate: ClientCertificate | null = null;
  operation: ConfigOperation | null = null;
  pathParams: Record<string, string> = {};
  rpcId: string | number | null = null;
  backendStatus: number | null = null;
  bytesIn = 0;
  format: ErrorFormatUnit = DEFAULT_ERROR_FORMAT;
  corsOut: Record<string, string> = {};
  /** `X-RateLimit-*` and `X-Quota-*`, once steps 8 and 9 have produced them. */
  rateHeaders: Record<string, string> = {};
  /** The body ceiling in force: the gateway's, until the route's `validate.always` lowers it. */
  maxBody: number;
  /** Set once the route is known and its window checked; false for every request that is not in one. */
  captureBodies = false;
  /** The route's own key parameter, when it carries one in the query: a credential by declaration. */
  keyParamName: string | null = null;
  body: RequestBody = { stream: null, buffered: null, overCap: false };
  private reservedBodyBytes = 0;
  /**
   * What the line learns that is not a stage's own result. `failure` is the reason a 5xx or a
   * transport error happened; it and `responseBody` are written for those cases whatever the body
   * window says.
   */
  readonly logged: {
    requestBody: { body: string; truncated: boolean } | null;
    responseBody: { body: string; truncated: boolean } | null;
    backendMs: number | null;
    failure: string | null;
  } = { requestBody: null, responseBody: null, backendMs: null, failure: null };

  constructor(
    readonly req: Request,
    readonly deps: PipelineDeps,
  ) {
    this.url = deps.url;
    this.limits = deps.table.limits;
    this.trace = traceContextFrom(req.headers.get("traceparent"));
    this.maxBody = deps.maxBodyBytes;
  }

  get hasBody(): boolean {
    return this.req.method !== "GET" && this.req.method !== "HEAD" && this.req.body !== null;
  }

  /** Fractional milliseconds since this request arrived. The one clock everything reads. */
  elapsed(): number {
    return roundMs(performance.now() - this.started);
  }

  /**
   * The capped stream is built once and is the only reader of the request body, so the cap and
   * `bytesIn` cover every byte the SOAP scan and the RPC read see too (review V1-11). Opened after
   * the preconditions, not before: nothing reads a byte of the body until the caller has been
   * authenticated, limited and checked.
   */
  openBody(): void {
    if (!this.hasBody) return;
    const cap = this.maxBody;
    this.body.stream = this.req.body!.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          this.bytesIn += chunk.byteLength;
          if (this.bytesIn > cap) {
            this.body.overCap = true;
            controller.error(new Error("request body over cap"));
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );
  }

  /** Charge the bytes we retain and keep that reservation through proxy retries. */
  async bufferRequest(): Promise<Response | null> {
    if (this.body.buffered !== null) return null;
    let read: Awaited<ReturnType<typeof readResumable>>;
    try {
      read = await readResumable(this.body.stream, this.maxBody, bytes => {
        if (!this.deps.budget.tryReserve(bytes)) return false;
        this.reservedBodyBytes += bytes;
        return true;
      });
    } catch {
      return this.failedRequestBody();
    }
    if ("limit" in read) {
      void read.resume().cancel().catch(() => {});
      if (read.limit === "size") {
        this.body.overCap = true;
        return this.failedRequestBody();
      }
      this.deps.counters.budgetShed();
      return this.deny(
        503,
        "this gateway is at its body-buffer ceiling; the request was shed before it could be inspected",
        "validate-budget",
        {},
        { ...this.rateHeaders, "retry-after": "1" },
      );
    }
    this.body.buffered = read.bytes;
    this.body.stream = null;
    return null;
  }

  releaseRequestBuffer(): void {
    if (!this.body.buffered && this.reservedBodyBytes === 0) return;
    this.body.buffered = null;
    this.deps.budget.release(this.reservedBodyBytes);
    this.reservedBodyBytes = 0;
  }

  emit(status: number, outcome: Outcome, bytesOut: number, durationMs?: number) {
    return this.deps.record?.({
      resourceId: this.route?.resourceId ?? null,
      subscriptionId: this.subscription?.id ?? null,
      outcome,
      status,
      durationMs: durationMs ?? this.elapsed(),
      // Whatever the backend attempt cost, or `null` where there was no attempt — which is what
      // makes the rest of the duration this gateway's, provably rather than by assumption.
      backendMs: this.logged.backendMs,
      bytesIn: this.bytesIn,
      bytesOut,
    });
  }

  /**
   * `Server-Timing`, when the fleet has asked for it.
   *
   * `gw` is the duration **minus** the backend call, not the total: a caller subtracting a number
   * this header already gave them would be doing the gateway's arithmetic, and the whole reason the
   * header exists is that the gateway is the only party that can do it correctly. `backend` is
   * omitted rather than sent as zero when no backend was called, because a rejection and an
   * instantaneous upstream are different facts.
   *
   * Both clocks stop at the response headers, so they are subtractable: `backendMs` is measured to
   * the upstream's status line and `durationMs` to the point this gateway hands the response on,
   * neither including the time a body spends streaming to a slow client.
   */
  stamp(headers: Headers, durationMs: number): void {
    if (!this.deps.serverTiming) return;
    const backendMs = this.logged.backendMs;
    const gatewayMs = roundMs(Math.max(0, durationMs - (backendMs ?? 0)));
    headers.set(
      "server-timing",
      backendMs === null ? `gw;dur=${gatewayMs}` : `gw;dur=${gatewayMs}, backend;dur=${backendMs}`,
    );
  }

  /**
   * The one place a line is assembled, for the two paths that write one: a response this gateway
   * produced, and a response streamed from a backend.
   *
   * What is deliberately **not** here: any header. The subscription key and the `Authorization` it
   * arrived under are the two things this pipeline spends most of its length protecting, and a log
   * is a copy of a request that outlives it — so headers are not omitted for size, they are omitted
   * because one of them is always a credential. The query string is written down redacted, because
   * a caller that put its key in a URL still needs the rest of that URL to be debuggable.
   */
  writeLog(o: { status: number; outcome: Outcome; note?: string | null; durationMs: number }): void {
    const { req, url, deps, route, operation, subscription, logged } = this;
    deps.log?.({
      ts: logTimestamp(),
      requestId: deps.requestId,
      traceId: this.trace.traceId,
      spanId: this.trace.spanId,
      parentSpanId: this.trace.parentSpanId,
      environment: deps.table.environment,
      gateway: deps.gatewayName,
      instance: deps.runId,
      method: req.method,
      path: url.pathname,
      query: redactQuery(url.search, this.keyParamName),
      host: req.headers.get("host"),
      status: o.status,
      backendStatus: this.backendStatus,
      outcome: o.outcome,
      error: logged.failure,
      resourceId: route?.resourceId ?? null,
      resourceName: route?.resourceName ?? null,
      apiVersion: route?.apiVersion ?? null,
      rev: route?.rev ?? null,
      operationId: operation?.id ?? null,
      subscriptionId: subscription?.id ?? null,
      applicationId: subscription?.applicationId ?? null,
      clientIp: deps.clientIp,
      durationMs: o.durationMs,
      backendMs: logged.backendMs,
      note: o.note ?? null,
      ...(logged.requestBody
        ? { requestBody: logged.requestBody.body, requestBodyTruncated: logged.requestBody.truncated }
        : {}),
      ...(logged.responseBody
        ? { responseBody: logged.responseBody.body, responseBodyTruncated: logged.responseBody.truncated }
        : {}),
    });
  }

  /** Terminal for every response the gateway itself writes: body length is already known. */
  finish(response: Response, outcome: Outcome, note?: string): Response {
    for (const [name, value] of Object.entries(this.route ? lifecycleHeaders(this.route) : {})) {
      response.headers.set(name, value);
    }
    for (const [name, value] of Object.entries(this.corsOut)) response.headers.set(name, value);
    response.headers.set("x-request-id", this.deps.requestId);
    const bytesOut = Number(response.headers.get("content-length") ?? "0");
    // Once, for all three readers: the log line, the telemetry cell and the `Server-Timing` header
    // describe the same request, and two `performance.now()` calls either side of a
    // `JSON.stringify` describe it differently.
    const durationMs = this.elapsed();
    this.stamp(response.headers, durationMs);
    this.writeLog({ status: response.status, outcome, note, durationMs });
    this.emit(response.status, outcome, bytesOut, durationMs);
    return response;
  }

  deny(
    status: number,
    detail: string,
    outcome: Outcome,
    extra: Record<string, unknown> = {},
    headers: Record<string, string> = {},
    /** The JSON-RPC error code, where the status would name the wrong one — see `gatewayError`. */
    rpcCode?: number,
  ): Response {
    if (status >= 500) {
      // A 5xx is this estate's failure rather than the caller's, and the reason for it is the whole
      // content of the line: a log that recorded `502` and not why is one somebody has to reproduce
      // an outage to read. So the reason is written whatever the body window says — it is the
      // gateway's own sentence about its own failure, and it contains nothing the caller sent.
      this.logged.failure = this.logged.failure ?? detail;
      this.logged.responseBody = { body: detail, truncated: false };
    }
    return this.finish(
      gatewayError(
        this.format,
        status,
        STATUS_TITLES[status] ?? "Error",
        detail,
        this.deps.requestId,
        extra,
        headers,
        { id: this.rpcId, code: rpcCode },
      ),
      outcome,
      outcome,
    );
  }

  /** The body ran past `maxBody` after its headers said it would not — or said nothing. */
  tooLarge(): Response {
    return this.deny(413, `body larger than ${this.maxBody} bytes (enforced while streaming)`, "body-too-large");
  }

  failedRequestBody(): Response {
    if (this.body.overCap) return this.tooLarge();
    if (this.req.signal.aborted) {
      return this.deny(499, "the client disconnected during the request body", "client-gone", {}, this.rateHeaders);
    }
    return this.deny(400, "the request body ended before it was complete", "validation-rejected", {}, this.rateHeaders);
  }

  /**
   * The request body, while a window is open. Taken as a bounded prefix rather than by buffering
   * the whole thing: what is being read is the shape of a request that went wrong, and a debugging
   * window must not turn a 40 MiB upload into 40 MiB of log. The prefix is put back in front of
   * the stream the backend reads, so capturing changes what is written down and nothing else.
   *
   * One byte more than the cap is taken, so "there was more" is a fact rather than an inference
   * from a body that happened to be exactly 8 KiB.
   */
  async captureRequest(): Promise<Response | null> {
    if (!this.captureBodies) return null;
    if (this.body.buffered) {
      this.logged.requestBody = bodyExcerpt(this.body.buffered);
    } else if (this.body.stream) {
      const taken = await takePrefix(this.body.stream, MAX_LOGGED_BODY_BYTES + 1);
      if (!taken.ok) return this.failedRequestBody();
      this.logged.requestBody = bodyExcerpt(taken.prefix);
      this.body.stream = taken.stream;
    }
    return null;
  }
}
