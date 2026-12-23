import type { PolicyUnitKey } from "../shared/policy.ts";

/** Policy values the combination tests, the migration's and the gateway's fixtures draw from. */
export const KEY = { in: "header", name: "X-Api-Key" };
export const limit = (calls: number, periodSec = 60, scope = "route") => ({ calls, periodSec, per: "instance", by: "subscription", scope });

/** An integrations file holding every name the values below refer to. */
export const SAMPLE_INTEGRATIONS = {
  denyCidrs: ["169.254.0.0/16"],
  sharedSecrets: { a: { value: "u:p" }, b: { value: "v:q" } },
  issuers: {
    corp: { issuer: "https://idp.test", jwksUrl: "https://idp.test/jwks", introspectionUrl: "https://idp.test/introspect", algorithms: ["RS256"] },
    other: { issuer: "https://other.test", jwksUrl: "https://other.test/jwks", introspectionUrl: "https://other.test/introspect", algorithms: ["RS256"] },
  },
};

/** Several values for every unit, chosen to meet each other and to meet other units. */
export const VALUES: Record<PolicyUnitKey, unknown[]> = {
  "auth.subscriptionKey": [KEY, { in: "query", name: "key" }, { in: "header", name: "Authorization", scheme: "Bearer" }, { in: "header", name: "x-user", forwardCredentials: true }],
  "auth.basic": [{ credentialRef: "a" }, { credentialRef: "b", realm: "r" }],
  "auth.jwt": [{ issuerRef: "corp" }, { issuerRef: "corp", requiredScopes: ["a"], audience: ["x", "y"], clockSkewSec: 10 }, { issuerRef: "other", headerName: "X-Token", scopeMap: { a: ["s"] } }, { issuerRef: "corp", audience: ["y"], forwardCredentials: true, requiredScopes: ["b"] }],
  "auth.introspection": [{ issuerRef: "corp" }, { issuerRef: "corp", cacheTtlSec: 5, requiredScopes: ["a"] }, { issuerRef: "other", cacheTtlSec: 600 }],
  "auth.mtls": [{ allowedIssuers: ["CN=A", "CN=B"] }, { allowedIssuers: ["CN=B"], allowedSubjectCns: ["x"] }, { allowedSubjectCns: ["x", "y"], acknowledgeCnOnly: true }],
  ipAllow: [["10.0.0.0/8"], ["10.1.0.0/16", "192.168.0.0/16"], ["172.16.0.0/12"], ["0.0.0.0/0"]],
  cors: [{ origins: ["*"] }, { origins: ["https://a.example"], methods: ["GET"], credentials: true }],
  preconditions: [[{ requireHeader: { name: "X-A", present: true }, deny: { status: 403, reason: "a" } }], [{ requireQuery: { name: "q", equals: "1" }, deny: { status: 400, reason: "${header.X-User}" } }, { requireHeader: { name: "X-A", present: true }, deny: { status: 403, reason: "a" } }]],
  validate: [{ request: "blocking" }, { request: "warning", downgradeReason: "still learning", sample: { rate: 0.5 } }, { response: "blocking", always: { maxDepth: 5, json: { duplicateKeys: "reject" } } }, { request: "disabled", downgradeReason: "legacy caller", body: false, always: { maxDepth: 50, contentType: ["application/json"] } }],
  rewrite: [{ stripBasePath: true }, { path: "/x", query: { set: { a: "1" }, remove: ["q"] } }, { stripBasePath: false, query: { set: { q: "${query.q}", b: "${header.X-User}" } } }],
  "headers.request": [{ remove: ["X-User"] }, { set: { "x-user": "me" }, append: { "X-Via": "a" } }, { append: { "x-via": "b" }, skip: { "X-New": "${header.X-User}" } }, { set: { Authorization: "Basic x" } }],
  "headers.response": [{ set: { "X-A": "1" } }, { remove: ["x-a", "Server"], append: { "Set-Cookie": "a=1" } }, { set: { "Access-Control-Allow-Origin": "*" }, append: { "set-cookie": "b=2" } }],
  transform: [{ reshape: { remove: ["/a"] } }, { reshape: { set: { "/a/b": 1, "/c": [] } } }, { reshape: { select: "/data", rename: { "/x": "a" } } }, { response: "soap-to-json" }],
  kafkaProduce: [{ clusterId: "one" }, { clusterId: "two" }],
  cache: [{ ttlSec: 60 }, { ttlSec: 5, varyBySubscription: true }],
  rateLimit: [limit(10), limit(100), limit(1000, 3600), limit(5, 60, "product")],
  quota: [{ calls: 10, periodSec: 3600, per: "fleet", by: "subscription", scope: "route" }, { calls: 5, periodSec: 3600, per: "fleet", by: "subscription", scope: "route" }, { calls: 1000, periodSec: 86400, per: "fleet", by: "subscription", scope: "product" }],
  timeoutMs: [1000, 5000, 200_000],
  retries: [{ attempts: 1, on: ["503"] }, { attempts: 2, on: ["502", "connect"], idempotentOnly: true }],
  circuitBreaker: [{ failures: 5, windowSec: 60, openSec: 30 }, { failures: 1, windowSec: 5, openSec: 5 }],
  concurrency: [{ maxInFlight: 5, per: "instance" }, { maxInFlight: 50, per: "instance", retryAfterSec: 9 }],
  backendAuth: [{ type: "none" }, { type: "basic", credentialRef: "a" }, { type: "api-key", credentialRef: "a", in: "header", name: "X-USER" }, { type: "api-key", credentialRef: "a", in: "query", name: "q" }],
  passthrough: [{ sse: true }, { websocket: true, maxConnectionSec: 60 }],
  errorFormat: [{ shape: "problem+json" }, { shape: "soap-fault" }],
};
export const OPERATIONS = [{ id: "a", method: "GET", template: "/a" }, { id: "b", method: "POST", template: "/b/{topic}" }];
