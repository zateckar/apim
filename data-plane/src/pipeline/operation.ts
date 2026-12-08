import { isStreamingMethod } from "../../../shared/a2a.ts";
import type { ConfigRoute } from "../../../shared/config-doc.ts";
import { parseRpc, RPC_CODES } from "../../../shared/jsonrpc.ts";
import { selectorFor } from "../../../shared/mcp.ts";
import { matchCompiled } from "../../../shared/opmatch.ts";
import {
  OPERATION_OVERRIDABLE,
  operationUnitKey,
  type CacheUnit,
  type PolicyDocument,
  type QuotaUnit,
  type RateLimitUnit,
  type ValidateUnit,
} from "../../../shared/policy.ts";
import { actionAgrees, declaredAction } from "../../../shared/soap.ts";
import type { TemplateContext } from "../../../shared/template.ts";
import type { Outcome } from "../../../shared/telemetry.ts";
import { scanEnvelope, XmlError } from "../../../shared/xml.ts";
import { scopeMapMisses } from "../identity.ts";
import { readJsonBody } from "../validate.ts";
import type { Exchange } from "./exchange.ts";
import { takePrefix } from "./wire.ts";

/**
 * Step 11, and the per-operation policy that only an operation can select. It sits after
 * authentication for the reason `pipeline.ts` gives: parsing a body is work, and work an
 * unauthenticated caller can cause is a lever.
 */

/**
 * Step 11. Sets `operation`, `pathParams` and `rpcId`, and adds them to the template context. How
 * an operation is found depends on the kind: a SOAP body element, a JSON-RPC method, or a REST
 * method and path.
 */
export async function resolveOperation(
  ex: Exchange,
  route: ConfigRoute,
  ctx: TemplateContext,
): Promise<Response | null> {
  const { req, deps, limits } = ex;
  const policy = route.policy;
  const validate: ValidateUnit = policy.validate ?? {};
  const body = ex.body;
  // A JSON-RPC refusal carries the limits' headers like any other rejection past step 9.
  const refuse = (message: string, status: number, outcome: Outcome = "validation-rejected", rpcCode?: number) =>
    ex.deny(status, message, outcome, {}, ex.rateHeaders, rpcCode);

  // A generated MCP server (mcp-from-rest) answers `tools/call` by making the REST request its
  // operation carries, and only the Rust gateway implements that. This gateway refuses it by name,
  // before the body is buffered, rather than forwarding a JSON-RPC call to a REST backend, which would
  // be a wrong answer that looks like a right one. The wording is the Rust gateway's own, so an operator
  // sees the same refusal from either.
  if (route.mcp?.generated) {
    return refuse("Route requires a different gateway", 503, "no-route");
  }

  if (route.kind === "soap" && route.soap && body.stream) {
    const taken = await takePrefix(body.stream, limits.xml.maxPrefixBytes);
    if (!taken.ok) return ex.failedRequestBody();
    body.stream = taken.stream;

    let scanned;
    try {
      scanned = scanEnvelope(new TextDecoder().decode(taken.prefix), {
        maxDepth: limits.xml.maxDepth,
        maxElements: validate.always?.xml?.maxElements ?? limits.xml.maxElements,
        maxBytes: limits.xml.maxBytes,
      });
    } catch (err) {
      const message = err instanceof XmlError ? err.message : String((err as Error).message);
      return ex.deny(400, `the SOAP envelope was rejected: ${message}`, "soap-mismatch");
    }

    if (!scanned.bodyChild) {
      return ex.deny(
        400,
        `no operation element was found in the first ${limits.xml.maxPrefixBytes} bytes of the envelope`,
        "soap-mismatch",
      );
    }
    const soapOperation = route.soap.operations.find((op) => op.element === scanned.bodyChild);
    if (!soapOperation) {
      return ex.deny(
        400,
        `the envelope body element ${scanned.bodyChild} is not an operation of this API`,
        "soap-mismatch",
      );
    }
    ex.operation = route.operations.find((op) => op.id === soapOperation.operationId) ?? null;

    // Agreement, not presence: an absent declaration and an empty one are the same thing.
    const declared = declaredAction(
      route.soap.version,
      req.headers.get("soapaction"),
      req.headers.get("content-type"),
    );
    if (!actionAgrees(declared, soapOperation.soapAction)) {
      return ex.deny(
        400,
        `the declared action "${declared ?? ""}" disagrees with the body, which is ` +
          `${soapOperation.operationId} (action "${soapOperation.soapAction}")`,
        "soap-mismatch",
      );
    }
  } else if (
    (route.kind === "mcp" || route.kind === "a2a") &&
    !(route.kind === "mcp" && (req.method === "GET" || req.method === "DELETE"))
  ) {
    // A single-endpoint RPC protocol keeps its operation inside the body, so the body is buffered
    // here whatever the validation state — that is inherent, not a validation cost (plan [R2-03]).
    if (req.method !== "POST") {
      return ex.deny(405, `this ${route.kind} route accepts POST`, "no-route");
    }
    const refused = await ex.bufferRequest();
    if (refused) return refused;

    const json = readJsonBody(new TextDecoder().decode(body.buffered!), validate);
    // Both are 400s, and neither is -32602, which is what the status alone would have said: text
    // that is not JSON is a parse error, and JSON that is not a request is an invalid request.
    // A bound the gateway refuses to parse past (depth, size) is a parse error too, because the
    // text was not accepted as JSON.
    if ("error" in json) {
      return refuse(
        `the request body is not acceptable JSON: ${json.error.message}`,
        400,
        "validation-rejected",
        RPC_CODES.parseError,
      );
    }
    const parsed = parseRpc(json.value);
    if (!parsed.ok) return refuse(parsed.message, 400, "validation-rejected", parsed.code);
    ex.rpcId = parsed.parsed.id;

    const selector =
      route.kind === "mcp"
        ? selectorFor(parsed.parsed.request.method, parsed.parsed.request.params)
        : parsed.parsed.request.method;
    ex.operation = route.operations.find((op) => op.selector === selector) ?? null;
    if (!ex.operation) {
      return refuse(`"${selector}" is not an operation this API declares`, 404, "rpc-unknown-method");
    }
    if (route.kind === "a2a" && isStreamingMethod(parsed.parsed.request.method) && !policy.passthrough?.sse) {
      return refuse("streaming is not enabled for this route", 503, "rpc-unknown-method");
    }
  } else if (route.kind === "mcp") {
    // Plan section 9.2: an `mcp` base path also takes `GET` — the server→client stream — and
    // `DELETE`, which ends a session. Neither carries a JSON-RPC body, so there is no operation to
    // resolve and no params to validate; they are proxied as they arrived. Both are gated on
    // `passthrough.sse`, because the stream is the reason either exists and a route that would
    // buffer it should not offer it.
    if (!policy.passthrough?.sse) {
      return refuse(
        `${req.method} on an mcp route opens the server→client stream or ends a session, which ` +
          "need passthrough.sse; without it this route accepts POST only",
        405,
        "no-route",
      );
    }
  } else if (route.operations.length > 0) {
    // Against the index the table compiled when this config was activated, not the raw templates.
    const matched = matchCompiled(deps.table.operationsFor(route), req.method, ex.relativePath);
    if (matched) {
      ex.operation = matched.operation;
      ex.pathParams = matched.params;
      for (const [name, value] of Object.entries(ex.pathParams)) ctx[`path.${name}`] = value;
    } else {
      /*
       * The contract is the whole point. SOAP refuses a body element it does not declare, and MCP
       * and A2A refuse a method they do not declare — REST used to be the one variant that let
       * anything under the base path through to the backend, unmatched and therefore unvalidated,
       * because `wantsBodyValidation` needs an operation. That made a published API a blanket proxy
       * for its backend's entire surface: an owner who declared `/pets/{petId}` was also publishing
       * `/pet/{petId}`, `/admin`, and whatever else the backend happened to answer.
       *
       * The escape hatch is the branch condition, not a flag: a route whose definition declares no
       * operations at all has no contract to enforce and still forwards everything.
       */
      return ex.deny(
        404,
        `"${req.method} ${ex.relativePath}" is not an operation this API declares`,
        "no-operation",
      );
    }
  }

  if (ex.operation) {
    ctx["operation.id"] = ex.operation.id;
    ctx["operation.method"] = ex.operation.method;
    ctx["operation.template"] = ex.operation.template;
  }
  return null;
}

export type OperationPolicy = ReturnType<typeof operationPolicy>;

/**
 * The units a per-operation override may carry, resolved for the matched operation. Read from the
 * registry's list rather than restated, so the gateway cannot drop an override the control plane
 * accepted. The return type still names five units: a sixth needs its stage to read it anyway.
 */
export function operationPolicy(policy: PolicyDocument, operationId: string | null) {
  if (!operationId) return {} as Partial<PolicyDocument>;
  const out: Record<string, unknown> = {};
  for (const unit of OPERATION_OVERRIDABLE) {
    const value = policy[operationUnitKey(operationId, unit)];
    if (value !== undefined) out[unit] = value;
  }
  return out as {
    validate?: ValidateUnit;
    rateLimit?: RateLimitUnit;
    quota?: QuotaUnit;
    timeoutMs?: number;
    cache?: CacheUnit;
  };
}

/**
 * The checks only an operation can select: the JWT `scopeMap` (which is where design section 5's
 * scopes belong), and the operation's own rate limit and quota, on top of the route's.
 */
export function operationLimits(ex: Exchange, route: ConfigRoute, opPolicy: OperationPolicy): Response | null {
  const { req, deps, subscription, operation, identity } = ex;

  const jwtUnit = route.policy["auth.jwt"];
  if (jwtUnit && identity) {
    const missing = scopeMapMisses(
      jwtUnit,
      identity,
      operation?.id ?? null,
      req.method,
      operation?.template ?? null,
    );
    if (missing.length > 0) {
      return ex.deny(403, `this operation requires the scope "${missing[0]}"`, "bad-credential");
    }
  }
  if (opPolicy.rateLimit && subscription) {
    const verdict = deps.limiter.check(
      `${subscription.id}|${route.resourceId}|op:${operation?.id ?? ""}`,
      opPolicy.rateLimit.calls,
      opPolicy.rateLimit.periodSec,
    );
    if (!verdict.allowed) {
      return ex.deny(
        429,
        `rate limit of ${opPolicy.rateLimit.calls} calls per ${opPolicy.rateLimit.periodSec}s ` +
          `exceeded for this operation`,
        "rate-limited",
        { limit: opPolicy.rateLimit.calls, scope: "operation" },
        { ...ex.rateHeaders, "retry-after": String(verdict.retryAfter) },
      );
    }
  }
  if (opPolicy.quota && subscription && operation) {
    const key = deps.quota.keyFor(
      subscription.id,
      "operation",
      `${route.resourceId}:${operation.id}`,
      opPolicy.quota.periodSec,
    );
    const verdict = deps.quota.check(key, opPolicy.quota.calls);
    if (!verdict.allowed) {
      return ex.deny(
        403,
        `the fleet quota for this operation is exhausted`,
        "quota-exceeded",
        { limit: opPolicy.quota.calls, resetSec: verdict.resetSec },
        ex.rateHeaders,
      );
    }
  }
  return null;
}
