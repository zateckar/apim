import { describe, expect, test } from "bun:test";
import {
  AUTH_UNITS,
  GLOBAL_UNITS,
  OPERATION_OVERRIDABLE,
  POLICY_PHASES,
  POLICY_UNITS,
  UNIT_CATALOGUE,
  type PolicyUnitGroup,
  type PolicyUnitKey,
} from "../shared/policy.ts";

/**
 * `POLICY_UNITS`, `GLOBAL_UNITS`, `OPERATION_OVERRIDABLE`, `AUTH_UNITS` and `UNIT_CATALOGUE` are
 * now all derived from the one `UNITS` registry (openspec `project.md` § Policy Vocabulary). This
 * pins every one of them to its pre-refactor value — captured with a `bun -e` one-liner against
 * the hand-kept lists before the registry existed — so a change to `UNITS` that silently drops a
 * unit from a list it used to be in, or moves it, fails here rather than surfacing as a gateway
 * that stops enforcing something, or a unit an environment can no longer attach.
 *
 * A deliberate change to one of these lists updates this file in the same commit; that is the
 * point of the pin.
 */

// Typed as `PolicyUnitKey[]`, not inferred as `string[]`, so a typo here is a compile error rather
// than a silent "no unit named that" gap in the pin.
const EXPECTED_POLICY_UNITS: PolicyUnitKey[] = [
  "auth.subscriptionKey",
  "auth.basic",
  "auth.jwt",
  "auth.introspection",
  "auth.mtls",
  "ipAllow",
  "cors",
  "preconditions",
  "validate",
  "rewrite",
  "headers.request",
  "headers.response",
  "transform",
  "kafkaProduce",
  "cache",
  "rateLimit",
  "quota",
  "timeoutMs",
  "retries",
  "circuitBreaker",
  "concurrency",
  "backendAuth",
  "passthrough",
  "errorFormat",
];

const EXPECTED_GLOBAL_UNITS: PolicyUnitKey[] = [
  "auth.subscriptionKey",
  "auth.basic",
  "auth.jwt",
  "auth.introspection",
  "auth.mtls",
  "ipAllow",
  "cors",
  "preconditions",
  "validate",
  "headers.request",
  "headers.response",
  "rateLimit",
  "quota",
  "timeoutMs",
  "retries",
  "circuitBreaker",
  "concurrency",
];

// The five from before the registry, in the registry's order (the old literal put `cache` last, and
// only error messages ever read the order), and `rewrite`, added for the migrated token services
// whose operations each call a different backend path (api-policy-controls).
const EXPECTED_OPERATION_OVERRIDABLE: PolicyUnitKey[] = [
  "validate",
  "rewrite",
  "cache",
  "rateLimit",
  "quota",
  "timeoutMs",
];

const EXPECTED_AUTH_UNITS: PolicyUnitKey[] = [
  "auth.subscriptionKey",
  "auth.basic",
  "auth.jwt",
  "auth.introspection",
  "auth.mtls",
];

describe("the derived unit lists equal their pre-registry values", () => {
  test("POLICY_UNITS: same 24 keys, same order", () => {
    expect([...POLICY_UNITS]).toEqual(EXPECTED_POLICY_UNITS);
  });

  test("GLOBAL_UNITS: the same seventeen", () => {
    expect([...GLOBAL_UNITS]).toEqual(EXPECTED_GLOBAL_UNITS);
  });

  test("OPERATION_OVERRIDABLE: the same five, and rewrite", () => {
    expect([...OPERATION_OVERRIDABLE]).toEqual(EXPECTED_OPERATION_OVERRIDABLE);
  });

  test("AUTH_UNITS: the same five auth units", () => {
    expect([...AUTH_UNITS]).toEqual(EXPECTED_AUTH_UNITS);
  });

  test("UNIT_CATALOGUE: same keys, same order, same global flags as before the refactor", () => {
    expect(UNIT_CATALOGUE.map((unit) => unit.key)).toEqual(EXPECTED_POLICY_UNITS);
    expect(UNIT_CATALOGUE.filter((unit) => unit.global).map((unit) => unit.key)).toEqual(
      EXPECTED_GLOBAL_UNITS,
    );
  });

  test("UNIT_CATALOGUE: every non-derived field is unchanged from the pre-refactor catalogue", () => {
    // A snapshot of every field `UNIT_CATALOGUE` carried before this change, keyed by unit — title,
    // group, description, defaultValue and appliesToKinds. `phase`/`order` are new fields the
    // registry adds (the editor's former hand-kept `PHASES` list, now on the catalogue entry
    // itself) and are checked separately, in `ui/test/policy-form.test.ts`.
    const before: Record<
      string,
      { title: string; group: PolicyUnitGroup; description: string; defaultValue: unknown; appliesToKinds?: string[] }
    > = {
      "auth.subscriptionKey": {
        title: "Subscription key",
        group: "identity",
        description:
          "Attached means a subscription key is required on this route. Absent means the route is open. " +
          'With scheme "Bearer" the key is read from a header sent as "Bearer <key>", such as Authorization.',
        defaultValue: { in: "header", name: "X-Api-Key", forwardCredentials: false },
      },
      "auth.basic": {
        title: "Basic authentication",
        group: "identity",
        description:
          "HTTP Basic against one of this application's own credentials, or one an administrator " +
          "registered. The comparison is constant-time; the secret is never written into the policy.",
        defaultValue: { credentialRef: "", realm: "api" },
      },
      "auth.jwt": {
        title: "JWT",
        group: "identity",
        description:
          "Verifies a bearer token against an admin-registered issuer's JWKS, with the algorithm " +
          "allowlist, audience and scopes that issuer declares. scopeMap adds per-operation scopes.",
        defaultValue: { issuerRef: "", headerName: "Authorization", scheme: "Bearer", audience: [] },
      },
      "auth.introspection": {
        title: "Token introspection",
        group: "identity",
        description:
          "RFC 7662 introspection against an admin-registered issuer, with a per-instance cache whose " +
          "TTL bounds revocation lag.",
        defaultValue: { issuerRef: "", cacheTtlSec: 60 },
      },
      "auth.mtls": {
        title: "Client certificate",
        group: "identity",
        description:
          "Reads the verified client certificate the reverse proxy passes in headers. The gateway " +
          "refuses to activate a config using this without a trusted-proxy boundary configured.",
        defaultValue: { allowedIssuers: [], allowedSubjectCns: [] },
      },
      ipAllow: {
        title: "IP allowlist",
        group: "identity",
        description:
          "CIDR ranges the effective client IP must fall inside. Behind a proxy that is the rightmost " +
          "untrusted address in X-Forwarded-For, not the proxy's own.",
        defaultValue: ["10.0.0.0/8"],
      },
      cors: {
        title: "CORS",
        group: "shape",
        description:
          "Preflight and response headers. The headers are added to every response including the " +
          "gateway's own rejections, so a browser sees a 401 rather than an opaque CORS failure.",
        defaultValue: { origins: ["https://portal.example"], methods: ["GET"], maxAgeSec: 600 },
      },
      preconditions: {
        title: "Preconditions",
        group: "identity",
        description:
          "Ordered requirements on the request, checked after authentication and the limits. The first one a request fails refuses it.",
        defaultValue: [
          {
            requireHeader: { name: "X-Request-Origin", equals: "skoda-portal" },
            deny: {
              status: 403,
              reason: "Forbidden - missing or invalid X-Request-Origin header",
              body: {
                statusCode: 403,
                message: "Forbidden - missing or invalid X-Request-Origin header",
              },
            },
          },
        ],
      },
      validate: {
        title: "Validation",
        group: "shape",
        description:
          "Request and response validation against this API's own definition. Blocking by default — " +
          "this is the one unit whose absence is not 'off', it is 'at the defaults'. Downgrading " +
          "requires a reason and is listed in the governance report.",
        defaultValue: { request: "blocking", response: "disabled" },
      },
      rewrite: {
        title: "Rewrite",
        group: "shape",
        description:
          "Strip the base path, rewrite the path from the matched operation's parameters, and set or " +
          "remove query parameters. An operation may carry its own, which replaces the route's whole.",
        defaultValue: { stripBasePath: true },
      },
      "headers.request": {
        title: "Request headers",
        group: "shape",
        description:
          "Remove a header, overwrite it, append alongside it, or set it only when it is missing. " +
          "Values may use ${...} template variables.",
        defaultValue: { set: { "X-Subscription-Name": "${subscription.name}" } },
      },
      "headers.response": {
        title: "Response headers",
        group: "shape",
        description:
          "The same four actions — remove, overwrite, append, set if missing — applied to the " +
          "response on its way out.",
        defaultValue: { set: { "X-Served-By": "integration-portal" } },
      },
      transform: {
        title: "Transform",
        group: "shape",
        description:
          "Convert a SOAP response body to JSON, and reshape a JSON answer: select part of it, then " +
          "remove, rename, set and shorten members by JSON Pointer. A JSON request is not turned into " +
          "SOAP: that would mean writing XML from the XSD, which the gateway does not do.",
        defaultValue: { reshape: { select: "/data/0" } },
        appliesToKinds: ["rest", "soap"],
      },
      cache: {
        title: "Response cache",
        group: "traffic",
        description:
          "Per instance, in memory, bounded, keyed under the active config digest so activating a new " +
          "config empties it. GET and HEAD only.",
        defaultValue: { ttlSec: 60, varyBySubscription: true, downstream: "private" },
      },
      rateLimit: {
        title: "Rate limit",
        group: "traffic",
        description:
          "A fixed window of calls per subscription, counted by each gateway on its own — so with N " +
          "gateways running, up to N times the limit gets through in total.",
        defaultValue: {
          calls: 5,
          periodSec: 60,
          per: "instance",
          by: "subscription",
          scope: "route",
          emitHeaders: true,
        },
      },
      quota: {
        title: "Quota",
        group: "traffic",
        description:
          "Counted across every gateway in the environment. Each gateway adds up its own calls and " +
          "reports them every few seconds, so a caller can go over by at most a few seconds of traffic.",
        defaultValue: {
          calls: 100_000,
          periodSec: 2_592_000,
          per: "fleet",
          by: "subscription",
          scope: "product",
          emitHeaders: true,
        },
      },
      timeoutMs: {
        title: "Timeout",
        group: "backend",
        description:
          "Milliseconds for the whole upstream exchange, retries included — so attempts do not " +
          "multiply what a caller waits.",
        defaultValue: 120_000,
      },
      retries: {
        title: "Retries",
        group: "backend",
        description:
          "Additional attempts, each on the next backend in the pool. A request whose body was already " +
          "streamed cannot be retried, so this applies with no body or with a buffered one.",
        defaultValue: {
          attempts: 1,
          on: ["502", "503", "504", "connect"],
          idempotentOnly: true,
        },
      },
      circuitBreaker: {
        title: "Circuit breaker",
        group: "backend",
        description:
          "Per instance, per backend. A backend that fails repeatedly is taken out and probed back in " +
          "after openSec, so one gateway's connectivity fault does not take the backend away from the others.",
        defaultValue: { failures: 5, windowSec: 60, openSec: 30, halfOpenProbes: 1 },
      },
      concurrency: {
        title: "Concurrency limit",
        group: "backend",
        description:
          "The most requests this route may have in flight to its backends on one instance. Past it, " +
          "requests are shed with 503 and Retry-After instead of queueing. This is what stops one " +
          "slow backend from consuming the whole gateway.",
        defaultValue: { maxInFlight: 64, per: "instance", retryAfterSec: 1 },
      },
      backendAuth: {
        title: "Backend credential",
        group: "backend",
        description:
          "A named scheme, selected by name; the gateway implements it. Credentials come from this " +
          "application's own; anything with a URL behind it stays administrator-registered, so no " +
          "owner writes an address the gateway will call.",
        defaultValue: { type: "none" },
      },
      kafkaProduce: {
        title: "Kafka produce",
        group: "backend",
        description:
          "Sends the request body to a Kafka topic through a Confluent REST Proxy. The topic is taken " +
          "from the path, the JSON body becomes the record's value, and the proxy's answer is passed " +
          "back as it is. Replaces Rewrite and Transform on the same API.",
        defaultValue: { clusterId: "" },
        appliesToKinds: ["rest"],
      },
      passthrough: {
        title: "Streaming",
        group: "protocol",
        description:
          "WebSocket and SSE. The upgrade runs the whole request-side pipeline; after it, bytes are " +
          "copied and bounded in bytes and seconds, never per message.",
        defaultValue: {
          sse: true,
          streamIdleTimeoutSec: 300,
          maxConnectionSec: 3600,
          maxConcurrentConnections: 50,
        },
      },
      errorFormat: {
        title: "Error format",
        group: "protocol",
        description:
          "How a gateway rejection is rendered. The default is derived from the variant; attach this " +
          "unit only to override it.",
        defaultValue: { shape: "problem+json" },
      },
    };

    for (const unit of UNIT_CATALOGUE) {
      const expected = before[unit.key];
      expect(expected, `no pinned snapshot for ${unit.key}`).toBeDefined();
      expect({
        title: unit.title,
        group: unit.group,
        description: unit.description,
        defaultValue: unit.defaultValue,
        appliesToKinds: unit.appliesToKinds,
      }).toEqual({ appliesToKinds: undefined, ...expected! });
    }
  });

  test("every unit carries a phase from the fixed set, and a position", () => {
    for (const unit of UNIT_CATALOGUE) {
      expect(POLICY_PHASES).toContain(unit.phase);
      expect(Number.isFinite(unit.order)).toBe(true);
    }
  });
});
