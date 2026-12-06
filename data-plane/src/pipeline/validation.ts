import type { ValidationArtifact } from "../../../shared/artifact.ts";
import type { ConfigLimits, ConfigOperation, ConfigRoute } from "../../../shared/config-doc.ts";
import type { ValidateUnit } from "../../../shared/policy.ts";
import { mediaTypeOf } from "../../../shared/soap.ts";
import { parseDocument, SOAP_11_ENVELOPE, SOAP_12_ENVELOPE, XmlError, type XmlNode } from "../../../shared/xml.ts";
import { logTimestamp } from "../accesslog.ts";
import type { PipelineDeps } from "../pipeline.ts";
import {
  readJsonBody,
  validateBody,
  validateParameters,
  validateResponseHeaders,
  type BodyValidationInput,
  type ValidationOutcome,
} from "../validate.ts";
import type { Exchange } from "./exchange.ts";
import { JSON_MEDIA, matchesMedia, readWholeBody, type Bytes } from "./wire.ts";

/**
 * The contract checks on either side of the backend call: step 12, the request, and the first
 * half of step 20, the response. `validate.ts` is the engine; this is when the pipeline asks it,
 * in which state, and what it does with the answer.
 */

export function artifactFor(deps: PipelineDeps, route: ConfigRoute): ValidationArtifact | null {
  const ref = route.artifacts[0];
  if (!ref) return null;
  return deps.artifacts.get(ref.digest);
}

/**
 * Step 12. `validate` is the route's unit with the operation's override on top. May buffer the
 * request body — into `ex.body.buffered` — when a check needs all of it.
 */
export async function validateRequest(
  ex: Exchange,
  route: ConfigRoute,
  validate: ValidateUnit,
  artifact: ValidationArtifact | null,
): Promise<Response | null> {
  const { req, deps, url, operation, body } = ex;

  if (operation && operation.schemaState === "ok" && !artifact) {
    // A route whose compiled validator is unavailable fails closed, while every other route on
    // this instance serves normally (design section 8.7).
    deps.counters.unavailable();
    return ex.deny(
      503,
      "this route's compiled validator is not available on this gateway instance, so the request " +
        "cannot be validated and is refused rather than passed through unchecked",
      "validation-unavailable",
      {},
      ex.rateHeaders,
    );
  }

  if (artifact && operation && validate.headers !== false) {
    const result = validateParameters({
      artifact,
      operationId: operation.id,
      pathParams: ex.pathParams,
      query: url.searchParams,
      headers: req.headers,
    });
    if (!result.ok) {
      const state = validate.request ?? "blocking";
      if (state === "blocking") {
        deps.counters.rejected();
        logValidation(ex, route, "blocking", "rejected", "request", result);
        return ex.deny(400, validationDetail(result), "validation-rejected", { errors: result.issues }, ex.rateHeaders);
      }
      if (state === "warning") {
        deps.counters.observed();
        logValidation(ex, route, "warning", "observed", "request", result);
      }
    }
  }

  const requestState = validate.request ?? "blocking";
  const wantsBodyValidation =
    artifact !== null &&
    operation !== null &&
    operation.schemaState === "ok" &&
    validate.body !== false &&
    requestState !== "disabled";

  /**
   * The `always` block's structural limits — depth, array length, duplicate keys — are not part of
   * any state (plan section 6.3). They hold in `blocking`, `warning` and `disabled` alike, because
   * they are not schema checks: they bound what this process will do with a document, and they are
   * what makes this gateway's reading of a body the same reading the backend will get.
   *
   * The consequence is that a JSON body is read once whatever the state, so `disabled` means "no
   * schema work", not "no work". The cost is bounded by `always.maxBodyBytes` and charged against
   * the same budget, for the same reason: the memory is the same memory.
   */
  // A request with no body has nothing for either check to read. A `GET` is not an empty document.
  const hasRequestBody = body.stream !== null || body.buffered !== null;
  const needsAlwaysScan =
    // SOAP goes through `shared/xml.ts`, which enforces the XML half at the envelope scan; an RPC
    // route has already been read as JSON to find its method.
    route.kind !== "soap" &&
    route.kind !== "mcp" &&
    route.kind !== "a2a" &&
    hasRequestBody &&
    matchesMedia(mediaTypeOf(req.headers.get("content-type")), JSON_MEDIA);
  // `kafkaProduce` wraps the whole body in the REST Proxy's record envelope at step 13, so it has to
  // be read here, under the same cap and budget as every other buffered body — never around them.
  const kafkaNeedsBody =
    route.policy.kafkaProduce !== undefined &&
    matchesMedia(mediaTypeOf(req.headers.get("content-type")), JSON_MEDIA);
  let scannedJson: { value: unknown } | undefined;

  if (
    hasRequestBody &&
    (needsAlwaysScan || kafkaNeedsBody || (wantsBodyValidation && requestState === "blocking"))
  ) {
    const refused = await ex.bufferRequest();
    if (refused) return refused;
    if (needsAlwaysScan && body.buffered!.byteLength > 0) {
      const needsValue = wantsBodyValidation && requestState === "blocking";
      const read = readJsonBody(new TextDecoder().decode(body.buffered!), validate, needsValue);
      if ("error" in read) {
        // A 400 in every state. There is no state in which the gateway proceeds with a document it
        // has decided it cannot read the same way as the backend.
        const outcome: ValidationOutcome = { ok: false, issues: [read.error], truncated: false };
        deps.counters.rejected();
        // Logged as `blocking` whatever the state, because that is what it did: the always block
        // is not a mode, and reporting it as "observed" would misdescribe a rejected request.
        logValidation(ex, route, "blocking", "rejected", "request", outcome);
        return ex.deny(400, validationDetail(outcome), "validation-rejected", { errors: outcome.issues }, ex.rateHeaders);
      }
      if (needsValue) scannedJson = read;
    }
  }

  if (!wantsBodyValidation) return null;
  // `wantsBodyValidation` has already said both are there.
  const checked = { operation: operation!, artifact: artifact! };

  if (body.buffered !== null) {
    if (requestState === "blocking") {
      const outcome = validateRequestBody(
        deps, checked.operation, checked.artifact, body.buffered, req, validate, scannedJson,
      );
      if (!outcome.ok) {
        deps.counters.rejected();
        logValidation(ex, route, "blocking", "rejected", "request", outcome);
        return ex.deny(400, validationDetail(outcome), "validation-rejected", { errors: outcome.issues }, ex.rateHeaders);
      }
    } else if (requestState === "warning") {
      // The schema check is queued and the request proceeds: nothing about the response changes,
      // which is asserted by comparing it against the same call with validation disabled.
      const key = sampleKey(ex, validate);
      if (shouldSample(ex, validate, key, body.buffered.byteLength)) {
        const bytes = body.buffered.byteLength;
        if (deps.budget.tryReserve(bytes)) submitSample(ex, route, checked, validate, key, body.buffered, bytes);
        else deps.counters.sampleDropped();
      }
    }
  } else if (body.stream !== null && requestState === "warning") {
    /*
     * A body the always-scan did not buffer — a non-JSON media type (a SOAP envelope, XML) on a
     * route that declares a schema for it. Tee'd: the request goes on streaming to the backend and
     * the copy is read beside it, under the same cap and against the same buffer budget as a
     * buffered body. It used to be read whole *before* anything was forwarded — which held the
     * request up and bypassed the budget — and a body over the cap was then forwarded as no body
     * at all rather than refused. Over the cap now, the capped stream errors both branches, and the
     * forwarded one is answered `413` where the backend call fails, like any streamed body.
     */
    const key = sampleKey(ex, validate);
    const declared = Number(req.headers.get("content-length") ?? "0");
    const sampled = shouldSample(ex, validate, key, Number.isFinite(declared) ? declared : 0);
    // A sample is optional and the request is not: with no budget for the copy, it is the sample
    // that goes, counted, never the request.
    if (sampled && !deps.budget.tryReserve(ex.maxBody)) {
      deps.counters.sampleDropped();
    } else if (sampled) {
      const cap = ex.maxBody;
      const [forward, teed] = body.stream.tee();
      body.stream = forward;
      void (async () => {
        let handedOff = false;
        try {
          // Over the cap, or the caller gone: there is nothing whole to sample.
          const read = await readWholeBody(teed, cap);
          if (read.overCap) return;
          handedOff = true;
          submitSample(ex, route, checked, validate, key, read.bytes, cap);
        } finally {
          if (!handedOff) deps.budget.release(cap);
        }
      })();
    }
  }
  return null;
}

function sampleKey(ex: Exchange, validate: ValidateUnit): string {
  return ex.deps.sampler.key(ex.operation!.id, ex.subscription?.id ?? null, validate.sample?.key);
}

function shouldSample(ex: Exchange, validate: ValidateUnit, key: string, bytes: number): boolean {
  const sample = validate.sample;
  return ex.deps.sampler.decide(
    key,
    ex.deps.requestId,
    {
      rate: sample?.rate ?? 0.1,
      coldStart: sample?.coldStart ?? 20,
      alwaysUnderBytes: sample?.alwaysUnderBytes ?? 65_536,
    },
    bytes,
  );
}

/** A warning-mode check, off the request's path: a failure is counted and logged, never answered. */
function submitSample(
  ex: Exchange,
  route: ConfigRoute,
  checked: { operation: ConfigOperation; artifact: ValidationArtifact },
  validate: ValidateUnit,
  key: string,
  copy: Bytes,
  reservedBytes: number,
): void {
  const { deps, req } = ex;
  const accepted = deps.pool.submit({
    run: () => {
      try {
        const outcome = validateRequestBody(deps, checked.operation, checked.artifact, copy, req, validate);
        if (!outcome.ok) {
          deps.counters.observed();
          deps.sampler.escalate(key, validate.sample?.onFailureEscalateSec ?? 300);
          logValidation(ex, route, "warning", "observed", "request", outcome);
        }
      } finally {
        deps.budget.release(reservedBytes);
      }
    },
  });
  if (!accepted) {
    deps.budget.release(reservedBytes);
    deps.counters.sampleDropped();
  }
}

export function validationDetail(outcome: ValidationOutcome): string {
  const first = outcome.issues[0];
  const suffix = outcome.issues.length > 1 ? ` (and ${outcome.issues.length - 1} more)` : "";
  const truncated = outcome.truncated ? "; more errors were not collected" : "";
  return first
    ? `${first.path}: ${first.message}${suffix}${truncated}`
    : "the request does not match this API's contract";
}

function validateRequestBody(
  deps: PipelineDeps,
  operation: ConfigOperation,
  artifact: ValidationArtifact,
    body: Bytes,
  req: Request,
  validate: ValidateUnit,
  scannedJson?: { value: unknown },
): ValidationOutcome {
  if (artifact.kind === "xsd-set") {
    return validateSoapBody({ artifact, operationId: operation.id, direction: "request", contentType: req.headers.get("content-type") },
      new TextDecoder().decode(body), deps.table.limits, validate);
  }
  const json = scannedJson ?? readJsonBody(new TextDecoder().decode(body), validate);
  if ("error" in json) {
    return { ok: false, issues: [json.error], truncated: false };
  }
  return validateBody({
    artifact,
    operationId: operation.id,
    direction: "request",
    contentType: req.headers.get("content-type"),
    json: json.value,
  });
}

export function validateResponse(
  deps: PipelineDeps,
  artifact: ValidationArtifact,
  operation: ConfigOperation,
  status: number,
  body: Bytes | null,
  headers: Headers,
  validate: ValidateUnit,
): ValidationOutcome {
  const headerOutcome = validateResponseHeaders(artifact, operation.id, status, headers);
  if (body === null) return headerOutcome;
  const text = new TextDecoder().decode(body);
  let bodyOutcome: ValidationOutcome;
  if (artifact.kind === "xsd-set") {
    bodyOutcome = validateSoapBody({ artifact, operationId: operation.id, direction: "response", contentType: headers.get("content-type"), status },
      text, deps.table.limits, validate);
  } else {
    const json = readJsonBody(text, validate);
    bodyOutcome =
      "error" in json
        ? { ok: false, issues: [json.error], truncated: false }
        : validateBody({
            artifact,
            operationId: operation.id,
            direction: "response",
            contentType: headers.get("content-type"),
            status,
            json: json.value,
          });
  }
  return {
    ok: headerOutcome.ok && bodyOutcome.ok,
    issues: [...headerOutcome.issues, ...bodyOutcome.issues],
    truncated: headerOutcome.truncated || bodyOutcome.truncated,
  };
}

/** Use the original namespace-resolved element and avoid encoding and parsing the payload again. */
function validateSoapBody(
  input: Omit<BodyValidationInput, "json" | "xml">,
  envelope: string,
  limits: ConfigLimits,
  validate: ValidateUnit,
): ValidationOutcome {
  let root: XmlNode;
  try {
    root = parseDocument(envelope, {
      maxBytes: limits.xml.maxBytes,
      maxDepth: Math.min(limits.xml.maxDepth, validate.always?.maxDepth ?? limits.xml.maxDepth),
      maxElements: Math.min(limits.xml.maxElements, validate.always?.xml?.maxElements ?? limits.xml.maxElements),
    });
  } catch (error) {
    if (!(error instanceof XmlError)) throw error;
    return { ok: false, issues: [{ path: "/", rule: "xml", message: error.message }], truncated: false };
  }
  const isEnvelope = root.local === "Envelope" && (root.ns === SOAP_11_ENVELOPE || root.ns === SOAP_12_ENVELOPE);
  const body = isEnvelope ? root.children.find(child => child.local === "Body" && child.ns === root.ns) : undefined;
  const element = body?.children[0];
  if (!element) return { ok: false, issues: [{ path: "/", rule: "xml", message: "expected a SOAP envelope with a body element" }], truncated: false };
  return validateBody({ ...input, xml: element });
}

/** Reads `operation` and `subscription` off the exchange, so a line written later says the same. */
export function logValidation(
  ex: Exchange,
  route: ConfigRoute,
  mode: "blocking" | "warning",
  outcome: "rejected" | "observed",
  schema: "request" | "response",
  result: ValidationOutcome,
): void {
  const { deps, operation, subscription } = ex;
  // Design section 5.1's log record. The payload is not included: `includeBodyExcerptBytes`
  // defaults to 0 and its ceiling is admin config, because bodies routinely carry personal data.
  deps.log?.({
    ts: logTimestamp(),
    event: "validation.failed",
    requestId: deps.requestId,
    mode,
    outcome,
    schema,
    resourceId: route.resourceId,
    resourceName: route.resourceName,
    apiVersion: route.apiVersion,
    rev: route.rev,
    revisionId: route.revisionId,
    environment: deps.table.environment,
    operationId: operation?.id ?? null,
    subscriptionId: subscription?.id ?? null,
    applicationId: subscription?.applicationId ?? null,
    errors: result.issues.slice(0, 5),
    truncated: result.truncated,
  });
}
