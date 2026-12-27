/**
 * Every option of every policy, with what it owes: the one table that the soak's policy APIs are made from
 * (edge-profiles.ts), that the churn draws random sets from, and that the console lists (console/usecases.ts).
 *
 *   policy     one API for each option by itself: what passes with it, and what it refuses
 *   together   the fewest sets found that hold every pair of options that can stand together
 *   combo      sets drawn at random by the churn, exchanged while they are called
 *
 * An option's id is its unit, or `unit:variant` where the unit has several; the first of a unit bears the unit's name.
 * Each writes headers of its own (x-rw-set-…, which the backend says back), so that any of them can be told apart
 * among ten others. test/soak-options.test.ts holds the table against shared/policy.ts: an option nobody runs has to
 * be named in ELSEWHERE or UNTESTED.
 */
import { parseOperationUnitKey } from "../shared/policy.ts";
import { fraction, SOAP_NS } from "./origin.ts";
import {
  KEY_HEADER, KEY_QUERY, ORIGIN_A, ORIGIN_A_TLS, ORIGIN_HEADER, PROFILES, PUBLISHER_APP, routed, SOAP_NS_12, soapRequest, url, wsdl,
  type BuildContext, type Call, type Credentials, type Expect, type Profile,
} from "./profiles.ts";

type Values = Record<string, string | undefined>;
/** What the backend must have been sent; null is what it must not have been sent. */
export type Seen = NonNullable<Expect["seen"]>;

interface Variation {
  /** What is different from the call that has everything. */
  headers?: Values;
  query?: Record<string, string | string[] | undefined>;
  method?: string;
  path?: string;
  body?: string;
  key?: Call["key"];
  status: number;
  gives?: Expect["headers"];
  seen?: Seen;
  contains?: string;
  /** Counts on something only the option's own API has. */
  alone?: boolean;
}
export interface Option {
  id: string;
  unit: string;
  title: string;
  how: string;
  value: unknown;
  /** Other units its own API carries with it. */
  also?: Record<string, unknown>;
  /** What the caller sends for it. */
  sends?: (creds: Credentials) => Values;
  query?: Record<string, string>;
  key?: Call["key"];
  certificate?: string;
  gives?: Expect["headers"];
  seen?: Seen;
  contains?: string;
  /** Answers owed to calls that differ in one thing: refusals, and what else passes. */
  calls?: Variation[] | ((creds: Credentials) => Variation[]);
  /** Not among others: it refuses everybody, or cannot be told apart. */
  alone?: boolean;
  /** Reads the caller's Authorization header, passes it on, or writes the backend's. */
  authorization?: "reads" | "forwards" | "writes";
  /** Its API is of another kind, or has another backend. */
  api?: Partial<Pick<Profile, "kind" | "definition" | "binding">> & { call?: (id: string, creds: Credentials) => Call };
}

const app = (name: string) => `app:${PUBLISHER_APP}:${name}`;
const json = { "content-type": "application/json" };
const bearer = (token: string | undefined) => ({ authorization: `Bearer ${token ?? ""}` });
const deny = (reason: string, more: Record<string, unknown> = {}) => ({ status: 403, reason, ...more });
const NOBODY = ["192.0.2.0/24"];
const limit = { per: "instance", by: "subscription", scope: "route", emitHeaders: true };
const whole = { per: "fleet", by: "subscription", scope: "product", emitHeaders: true };
const mirror = (unit: string) => `operations["mirror"].${unit}`;
const item = JSON.stringify({ name: "x", quantity: 1 });
/** Outside the schema: a quantity is a number. */
const wrongItem = JSON.stringify({ name: "x", quantity: "many" });
/** An operation whose answer is not what its contract says. */
const WRONG = "/mirror/wrong";
const SOAP_HEADERS = { "content-type": "text/xml; charset=utf-8", soapaction: `"${SOAP_NS}:Read"` };
const soap = (call: (id: string) => Call): Option["api"] => ({ kind: "soap", definition: () => ({ spec: wsdl(2, `${ORIGIN_A}/soap`) }), binding: () => url(`${ORIGIN_A}/soap`), call });
const readCall = (id: string, inner: string, expect: Expect): Call => ({ method: "POST", path: "", headers: SOAP_HEADERS, body: soapRequest("Read", inner || `<m:value>${id}</m:value>`), expect });
const everyOther = (id: string) => fraction(id, "option") < 0.5;

export const OPTIONS: Option[] = [
  // ------------------------------------------------------------------------------------------------ who may call
  { id: "auth.subscriptionKey", unit: "auth.subscriptionKey", title: "Key in a header", how: "On every API; a wrong one gets 401, and the backend never sees it", value: { in: "header", name: KEY_HEADER }, alone: true, seen: { headers: { [KEY_HEADER]: null } }, calls: [{ key: "wrong", status: 401 }] },
  { id: "auth.subscriptionKey:query", unit: "auth.subscriptionKey", title: "Key in the address", how: "Where an administrator allows it; the backend never sees it", value: { in: "query", name: KEY_QUERY }, key: "query", seen: { query: { [KEY_QUERY]: null } },
    calls: [{ key: "wrong", status: 401 }, { key: "header", status: 401 }] },
  { id: "auth.subscriptionKey:bearer", unit: "auth.subscriptionKey", title: "Key as a bearer token", how: "Authorization: Bearer, as language-model clients send it", value: { in: "header", name: "Authorization", scheme: "Bearer" }, key: "bearer", authorization: "reads", seen: { headers: { authorization: null } },
    calls: [{ key: "wrong", status: 401 }, { key: "header", status: 401 }] },
  { id: "auth.subscriptionKey:forward", unit: "auth.subscriptionKey", title: "Key passed on to the backend", how: "Only where it is asked for", value: { in: "header", name: KEY_HEADER, forwardCredentials: true }, seen: { headers: { [KEY_HEADER]: /.{16}/ } } },

  { id: "auth.basic", unit: "auth.basic", title: "Password checked, then removed", how: "The backend never sees it; a wrong one gets 401", value: { credentialRef: app("rw-basic"), realm: "rw" }, authorization: "reads", sends: (c) => ({ authorization: `Basic ${c.basic}` }), seen: { headers: { authorization: null } },
    calls: [{ headers: { authorization: `Basic ${btoa("rw-user:wrong")}` }, status: 401, gives: { "www-authenticate": /Basic realm="rw"/ } }, { headers: { authorization: undefined }, status: 401 }] },
  { id: "auth.basic:forward", unit: "auth.basic", title: "Password passed on", how: "", value: { credentialRef: app("rw-basic"), forwardCredentials: true }, authorization: "forwards", sends: (c) => ({ authorization: `Basic ${c.basic}` }), seen: { headers: { authorization: /^Basic .+/ } } },

  // On a header of its own, so it can stand beside a password.
  { id: "auth.jwt", unit: "auth.jwt", title: "Token in a header of its own", how: "An expired one gets 401", value: { issuerRef: "rw", headerName: "x-rw-set-jwt", scheme: "Bearer", requiredScopes: ["rw.read"] }, sends: (c) => ({ "x-rw-set-jwt": `Bearer ${c.jwtValid}` }), seen: { headers: { "x-rw-set-jwt": null } },
    calls: (c) => [{ headers: { "x-rw-set-jwt": `Bearer ${c.jwtExpired}` }, status: 401 }] },
  { id: "auth.jwt:authorization", unit: "auth.jwt", title: "Token in Authorization", how: "Removed before the backend; one without the scope gets 403", value: { issuerRef: "rw", requiredScopes: ["rw.write"] }, authorization: "reads", sends: (c) => bearer(c.jwtValid), seen: { headers: { authorization: null } },
    calls: (c) => [{ headers: bearer(c.tokens?.readOnly), status: 403 }, { headers: bearer(c.jwtExpired), status: 401 }] },
  { id: "auth.jwt:forward", unit: "auth.jwt", title: "Token passed on", how: "", value: { issuerRef: "rw", headerName: "x-rw-set-jwt", scheme: "Bearer", forwardCredentials: true }, sends: (c) => ({ "x-rw-set-jwt": `Bearer ${c.jwtValid}` }), seen: { headers: { "x-rw-set-jwt": /^Bearer .+/ } } },
  { id: "auth.jwt:audience", unit: "auth.jwt", title: "Token for this API's own audience", how: "One for the usual audience gets 401", value: { issuerRef: "rw", headerName: "x-rw-set-jwt", scheme: "Bearer", audience: ["api://rw-other"] }, sends: (c) => ({ "x-rw-set-jwt": `Bearer ${c.tokens?.otherAudience ?? ""}` }),
    calls: (c) => [{ headers: { "x-rw-set-jwt": `Bearer ${c.jwtValid}` }, status: 401 }] },
  { id: "auth.jwt:scopeMap", unit: "auth.jwt", title: "Scope for one operation", how: "The same token passes on another operation", value: { issuerRef: "rw", headerName: "x-rw-set-jwt", scheme: "Bearer", scopeMap: { mirror: ["rw.write"] } }, sends: (c) => ({ "x-rw-set-jwt": `Bearer ${c.jwtValid}` }),
    calls: (c) => [{ headers: { "x-rw-set-jwt": `Bearer ${c.tokens?.readOnly ?? ""}` }, status: 403 }, { headers: { "x-rw-set-jwt": `Bearer ${c.tokens?.readOnly ?? ""}` }, path: "/fast", status: 200 }] },
  { id: "auth.jwt:skew", unit: "auth.jwt", title: "Clocks five minutes apart", how: "A token that ended a moment ago still passes", value: { issuerRef: "rw", headerName: "x-rw-set-jwt", scheme: "Bearer", clockSkewSec: 300 }, sends: (c) => ({ "x-rw-set-jwt": `Bearer ${c.jwtValid}` }),
    calls: (c) => [{ headers: { "x-rw-set-jwt": `Bearer ${c.jwtExpired}` }, status: 401 }] },

  { id: "auth.introspection", unit: "auth.introspection", title: "Issuer asked about the token", how: "One it calls inactive gets 401", value: { issuerRef: "rw", cacheTtlSec: 30 }, authorization: "reads", sends: () => bearer("rw-active-combo"), seen: { headers: { authorization: null } },
    calls: [{ headers: bearer("rw-inactive-combo"), status: 401 }] },
  { id: "auth.introspection:scopes", unit: "auth.introspection", title: "Issuer asked every time, and for a scope", how: "", value: { issuerRef: "rw", cacheTtlSec: 0, requiredScopes: ["rw.write"] }, authorization: "reads", sends: () => bearer("rw-active-scoped"),
    calls: [{ headers: bearer("rw-inactive-scoped"), status: 401 }] },
  { id: "auth.introspection:forward", unit: "auth.introspection", title: "Token passed on after asking", how: "", value: { issuerRef: "rw", cacheTtlSec: 30, forwardCredentials: true }, authorization: "forwards", sends: () => bearer("rw-active-forward"), seen: { headers: { authorization: "Bearer rw-active-forward" } } },
  { id: "auth.introspection:missing", unit: "auth.introspection", title: "Active token without the scope", how: "Refused with 403", value: { issuerRef: "rw", cacheTtlSec: 30, requiredScopes: ["rw.admin"] }, alone: true, sends: () => bearer("rw-active-plain"), calls: [{ status: 403 }] },

  { id: "auth.mtls", unit: "auth.mtls", title: "Certificate by authority and name", how: "401 at the gateway that asks callers for none", value: { allowedIssuers: ["CN=apim realworld CA"], allowedSubjectCns: ["rw-consumer"] }, certificate: "consumer-client" },
  { id: "auth.mtls:issuer", unit: "auth.mtls", title: "Any certificate of one authority", how: "", value: { allowedIssuers: ["CN=apim realworld CA"] }, certificate: "consumer-client" },
  { id: "auth.mtls:name", unit: "auth.mtls", title: "Certificate by name alone", how: "", value: { allowedSubjectCns: ["rw-stranger"], acknowledgeCnOnly: true }, certificate: "stranger-client" },

  { id: "ipAllow", unit: "ipAllow", title: "Every address", how: "", value: ["0.0.0.0/0"] },
  { id: "ipAllow:several", unit: "ipAllow", title: "Several ranges", how: "The caller's is the last of them", value: [...NOBODY, "0.0.0.0/1", "128.0.0.0/1"] },
  { id: "ipAllow:closed", unit: "ipAllow", title: "Somebody else's addresses", how: "Refused with 403", value: NOBODY, alone: true, calls: [{ status: 403, contains: "not allowed" }] },

  { id: "cors", unit: "cors", title: "One site may call from a browser", how: "Another site gets no permission", value: { origins: [ORIGIN_HEADER], methods: ["GET", "POST"], maxAgeSec: 60 }, sends: () => ({ origin: ORIGIN_HEADER }), gives: { "access-control-allow-origin": ORIGIN_HEADER, "access-control-allow-credentials": null, vary: /origin/i },
    calls: [{ headers: { origin: "https://evil.example" }, status: 200, gives: { "access-control-allow-origin": null } },
      { method: "OPTIONS", headers: { "access-control-request-method": "GET" }, status: 204, gives: { "access-control-max-age": "60", "access-control-allow-methods": /GET/ } }] },
  { id: "cors:full", unit: "cors", title: "Browser permission with everything", how: "Named headers both ways, cookies, two sites", value: { origins: ["https://second.rw.example", ORIGIN_HEADER], methods: ["GET", "PUT"], headers: ["x-rw-one", "content-type"], exposeHeaders: ["x-rw-path", "x-rw-origin"], credentials: true, maxAgeSec: 600 }, sends: () => ({ origin: ORIGIN_HEADER }),
    gives: { "access-control-allow-origin": ORIGIN_HEADER, "access-control-allow-credentials": "true", "access-control-expose-headers": /x-rw-path, ?x-rw-origin/i },
    calls: [{ headers: { origin: "https://second.rw.example" }, status: 200, gives: { "access-control-allow-origin": "https://second.rw.example" } },
      { method: "OPTIONS", headers: { "access-control-request-method": "PUT", "access-control-request-headers": "x-rw-one" }, status: 204, gives: { "access-control-allow-headers": /x-rw-one/i, "access-control-max-age": "600", "access-control-allow-methods": /PUT/ } }] },
  { id: "cors:any", unit: "cors", title: "Any site may call", how: "", value: { origins: ["*"] }, sends: () => ({ origin: "https://anybody.example" }), gives: { "access-control-allow-origin": /^(\*|https:\/\/anybody\.example)$/, "access-control-allow-credentials": null } },

  // ------------------------------------------------------------------------------------------------ preconditions
  { id: "preconditions", unit: "preconditions", title: "A header must be there", how: "403 without it", value: [{ requireHeader: { name: "x-rw-tenant", present: true }, deny: deny("tenant required") }], sends: () => ({ "x-rw-tenant": "t1" }), calls: [{ headers: { "x-rw-tenant": undefined }, status: 403, contains: "tenant required" }] },
  { id: "preconditions:equals", unit: "preconditions", title: "A header must have one value", how: "403 with another", value: [{ requireHeader: { name: "x-rw-plan", equals: "gold" }, deny: deny("gold only") }], sends: () => ({ "x-rw-plan": "gold" }), calls: [{ headers: { "x-rw-plan": "Gold" }, status: 403, contains: "gold only" }, { headers: { "x-rw-plan": undefined }, status: 403 }] },
  { id: "preconditions:pattern", unit: "preconditions", title: "A header must match a pattern", how: "", value: [{ requireHeader: { name: "x-rw-plant", pattern: "^plant-[0-9]{2}$" }, deny: deny("no such plant") }], sends: () => ({ "x-rw-plant": "plant-07" }), calls: [{ headers: { "x-rw-plant": "plant-7" }, status: 403, contains: "no such plant" }] },
  { id: "preconditions:secret", unit: "preconditions", title: "A header must hold a stored secret", how: "", value: [{ requireHeader: { name: "x-rw-secret", credentialRef: app("rw-basic") }, deny: deny("not the secret") }], sends: (c) => ({ "x-rw-secret": c.basic ? atob(c.basic) : "" }), calls: [{ headers: { "x-rw-secret": "a guess" }, status: 403, contains: "not the secret" }] },
  { id: "preconditions:query", unit: "preconditions", title: "A value in the address must be there", how: "", value: [{ requireQuery: { name: "q", present: true }, deny: deny("q required") }], calls: [{ query: { q: undefined }, status: 403, contains: "q required" }] },
  { id: "preconditions:query-value", unit: "preconditions", title: "A value in the address must be right", how: "Every one of it, where it is given twice", value: [{ requireQuery: { name: "q", equals: "one" }, deny: deny("q must be one") }, { requireQuery: { name: "q", pattern: "^[a-z]+$" }, deny: deny("q in letters") }],
    calls: [{ query: { q: "two" }, status: 403, contains: "q must be one" }, { query: { q: ["one", "2"] }, status: 403 }] },
  { id: "preconditions:method", unit: "preconditions", title: "Only some methods", how: "", value: [{ requireOperation: { methods: ["GET", "HEAD"] }, deny: deny("reading only") }], calls: [{ method: "DELETE", path: "/things/7", status: 403, contains: "reading only" }] },
  { id: "preconditions:certificate", unit: "preconditions", title: "A certificate, asked for as a precondition", how: "403 at the gateway that asks callers for none", value: [{ requireClientCert: { subjectCns: ["rw-consumer"], issuers: ["CN=apim realworld CA"] }, deny: deny("certificate required") }], certificate: "consumer-client" },
  { id: "preconditions:answer", unit: "preconditions", title: "Several at once, each with its own refusal", how: "Own status, body and headers, filled in from the call",
    value: [{ requireHeader: { name: "x-rw-first", present: true }, deny: { status: 409, reason: "first", body: { code: "first", where: "${environment}" }, headers: { "x-rw-denied": "${environment}" } } }, { requireHeader: { name: "x-rw-second", present: true }, deny: { status: 418, reason: "second", body: "second missing for ${application.id}" } }],
    sends: () => ({ "x-rw-first": "1", "x-rw-second": "2" }),
    calls: [{ headers: { "x-rw-first": undefined }, status: 409, contains: '"where":"dev"', gives: { "x-rw-denied": "dev", "content-type": /^application\/json/ } }, { headers: { "x-rw-second": undefined }, status: 418, contains: "second missing for rw_consumer", gives: { "content-type": /^text\/plain/ } }] },

  // --------------------------------------------------------------------------------------------------- validation
  { id: "validate", unit: "validate", title: "Request and answer blocked when wrong", how: "", value: { request: "blocking", response: "blocking" }, calls: [{ path: "/items/abc", status: 400 }, { method: "POST", path: "/items", headers: json, body: wrongItem, status: 400 }, { path: WRONG, status: 502, alone: true }] },
  { id: "validate:request", unit: "validate", title: "Only the request is checked", how: "An answer outside the schema passes", value: { request: "blocking", response: "disabled" }, calls: [{ path: "/items/abc", status: 400 }, { path: WRONG, status: 200, alone: true }] },
  { id: "validate:no-parameters", unit: "validate", title: "Path, query and headers unchecked", how: "The body still is", value: { request: "blocking", response: "blocking", headers: false }, calls: [{ path: "/things/7", query: { n: "101" }, status: 200 }, { method: "POST", path: "/items", headers: json, body: wrongItem, status: 400 }] },
  { id: "validate:no-body", unit: "validate", title: "Body unchecked", how: "Path and query still are", value: { request: "blocking", response: "disabled", body: false }, calls: [{ method: "POST", path: "/items", headers: json, body: wrongItem, status: 201 }, { path: "/items/abc", status: 400 }] },
  { id: "validate:limits", unit: "validate", title: "Limits without a schema", how: "Depth, length of lists, size, type; a key twice is let through", value: { request: "blocking", response: "disabled", body: false, always: { maxDepth: 5, maxBodyBytes: 4096, contentType: ["application/json"], json: { maxArrayLength: 10, duplicateKeys: "last-wins" } } },
    calls: [{ method: "POST", path: "/items", headers: json, body: '{"name":"x","name":"y"}', status: 201 }, { method: "POST", path: "/items", headers: json, body: `{"a":${"[".repeat(8)}${"]".repeat(8)}}`, status: 400, contains: "nested deeper" },
      { method: "POST", path: "/items", headers: json, body: `{"a":[${new Array(20).fill(1)}]}`, status: 400, contains: "array longer than" }, { method: "POST", path: "/items", headers: json, body: `{"name":"${"x".repeat(5000)}"}`, status: 413 }, { method: "POST", path: "/items", headers: { "content-type": "text/plain" }, body: item, status: 415 }] },
  { id: "validate:sampled", unit: "validate", title: "Only a sample is checked, and only warned of", how: "", value: { request: "warning", response: "warning", downgradeReason: "the soak's sampled warning", sample: { rate: 0.5, alwaysUnderBytes: 16, coldStart: 2, onFailureEscalateSec: 5, key: ["operation", "subscription"] } }, calls: [{ method: "POST", path: "/items", headers: json, body: wrongItem, status: 201 }, { path: WRONG, status: 200, alone: true }] },
  { id: "validate:off", unit: "validate", title: "No validation", how: "", value: { request: "disabled", response: "disabled", downgradeReason: "the soak without validation" }, calls: [{ method: "POST", path: "/items", headers: json, body: wrongItem, status: 201 }, { path: "/things/7", query: { n: "101" }, status: 200 }, { path: WRONG, status: 200, alone: true }] },
  { id: "validate:operation", unit: 'operations["getThing"].validate', title: "Another rule for one operation", how: "The others are still checked", value: { request: "disabled", downgradeReason: "one operation unchecked" }, calls: [{ path: "/things/7", query: { n: "101" }, status: 200 }, { path: "/items/abc", status: 400 }] },
  { id: "validate:xml", unit: "validate", title: "Number of XML elements", how: "", alone: true, value: { request: "blocking", response: "blocking", always: { xml: { maxElements: 12 } } },
    api: soap((id) => (everyOther(id) ? readCall(id, "", { status: [200], contains: "ReadResponse" }) : readCall(id, `<m:value>x</m:value>${"<m:value>x</m:value>".repeat(30)}`, { status: [400], contains: "XML structure exceeds configured limits" }))) },

  // ------------------------------------------------------------------------------------ the request on its way in
  { id: "rewrite:query", unit: "rewrite", title: "Values in the address set", how: "One replaced, one added", value: { ...routed.rewrite, query: { set: { q: "set", added: "${operation.id}" } } }, seen: { query: { q: "set", added: "mirror" } } },
  { id: "rewrite:query-remove", unit: "rewrite", title: "Value in the address removed", how: "", value: { ...routed.rewrite, query: { remove: ["q"] } }, seen: { query: { q: null } } },
  { id: "rewrite:path", unit: "rewrite", title: "Another path at the backend", how: "The query goes with it", value: { ...routed.rewrite, path: "/mirror/elsewhere", copyUnmatchedParams: true }, seen: { path: "/mirror/elsewhere", query: { q: "one" } } },
  { id: "rewrite:path-only", unit: "rewrite", title: "Another path, without the query", how: "", value: { ...routed.rewrite, path: "/mirror/bare", copyUnmatchedParams: false }, seen: { path: "/mirror/bare", query: { q: null } } },
  { id: "rewrite:operation", unit: 'operations["getThing"].rewrite', title: "Another path for one operation", how: "With the number from the caller's own path in it", value: { ...routed.rewrite, path: "/mirror/thing/{id}", copyUnmatchedParams: true, query: { set: { op: "yes" } } }, calls: [{ path: "/things/7", status: 200, gives: { "x-rw-path": "/mirror/thing/7" } }, { path: "/fast", status: 200, gives: { "x-rw-path": "/fast" } }] },

  { id: "headers.request", unit: "headers.request", title: "Header added or replaced", how: "", value: { set: { "x-rw-set-combo": "yes" } }, sends: () => ({ "x-rw-set-combo": "the caller's" }), seen: { headers: { "x-rw-set-combo": "yes" } } },
  { id: "headers.request:remove", unit: "headers.request", title: "Header removed", how: "Another one passes as it is", value: { remove: ["x-rw-set-gone"] }, sends: () => ({ "x-rw-set-gone": "secret", "x-rw-set-stays": "as sent" }), seen: { headers: { "x-rw-set-gone": null, "x-rw-set-stays": "as sent" } } },
  { id: "headers.request:append", unit: "headers.request", title: "Value added to a header", how: "Beside the caller's own", value: { append: { "x-rw-set-list": "added" } }, sends: () => ({ "x-rw-set-list": "own" }), seen: { headers: { "x-rw-set-list": /^own, ?added$/ } }, calls: [{ headers: { "x-rw-set-list": undefined }, status: 200, seen: { headers: { "x-rw-set-list": "added" } } }] },
  { id: "headers.request:skip", unit: "headers.request", title: "Header added only where it is missing", how: "The caller's own is kept", value: { skip: { "x-rw-set-default": "fallback" } }, sends: () => ({ "x-rw-set-default": "own" }), seen: { headers: { "x-rw-set-default": "own" } }, calls: [{ headers: { "x-rw-set-default": undefined }, status: 200, seen: { headers: { "x-rw-set-default": "fallback" } } }] },
  { id: "headers.request:template", unit: "headers.request", title: "Header filled in from the call", how: "Consumer, operation, address, time and query", value: { set: { "x-rw-set-who": "${application.id}|${subscription.id}|${product.name}|${operation.method} ${operation.template}|${client.ip}|${now.epoch}|${query.q}" } }, seen: { headers: { "x-rw-set-who": /^rw_consumer\|[^|]+\|rw-[^|]+\|GET \/mirror\|[0-9a-f.:]+\|\d{10}\|(one)?$/ } } },
  { id: "headers.request:copy", unit: "headers.request", title: "Header copied from another", how: "", value: { set: { "x-rw-set-copy": "${header.x-rw-one}" } }, sends: () => ({ "x-rw-one": "original" }), seen: { headers: { "x-rw-set-copy": "original" } } },
  { id: "headers.request:all", unit: "headers.request", title: "All four on one header set", how: "Removed, then set, added to and filled in, in this order", value: { remove: ["x-rw-set-a", "x-rw-set-b"], set: { "x-rw-set-b": "2" }, append: { "x-rw-set-b": "3" }, skip: { "x-rw-set-a": "4" } }, sends: () => ({ "x-rw-set-a": "1", "x-rw-set-b": "1" }), seen: { headers: { "x-rw-set-a": "4", "x-rw-set-b": /^2, ?3$/ } } },
  { id: "headers.request:token", unit: "headers.request", title: "Header filled in from the token", how: "Who the caller is, for a backend that cannot read tokens", alone: true, value: { set: { "x-rw-set-caller": "${jwt.sub}|${jwt.claim.scope}" } }, also: { "auth.jwt": { issuerRef: "rw" } }, sends: (c) => bearer(c.jwtValid), seen: { headers: { "x-rw-set-caller": "rw-consumer|rw.read rw.write", authorization: null } } },
  { id: "headers.request:certificate", unit: "headers.request", title: "Header filled in from the certificate", how: "", alone: true, value: { set: { "x-rw-set-cert": "${cert.subject.cn}|${cert.issuer}" } }, also: { "auth.mtls": { allowedIssuers: ["CN=apim realworld CA"] } }, certificate: "consumer-client", seen: { headers: { "x-rw-set-cert": /^rw-consumer\|.*apim realworld CA/ } } },

  { id: "backendAuth", unit: "backendAuth", title: "Backend's key in a header", how: "", value: { type: "api-key", credentialRef: app("rw-backend"), in: "header", name: "x-rw-backend-key" }, seen: { headers: { "x-rw-backend-key": /.+/ } } },
  { id: "backendAuth:query", unit: "backendAuth", title: "Backend's key in the address", how: "A caller's own of that name is replaced", value: { type: "api-key", credentialRef: app("rw-backend"), in: "query", name: "backend-key" }, query: { "backend-key": "forged" }, seen: { query: { "backend-key": /^(?!forged)[^,]+$/ } } },
  { id: "backendAuth:basic", unit: "backendAuth", title: "Backend's password", how: "", value: { type: "basic", credentialRef: app("rw-basic") }, authorization: "writes", seen: { headers: { authorization: /^Basic .+/ } } },
  { id: "backendAuth:oauth", unit: "backendAuth", title: "Token fetched for the backend", how: "With a scope, and fetched again after a 401 or 403", value: { type: "oauth2-client-credentials", tokenProviderRef: "rw-backend", scope: "rw.items", invalidateOnStatus: [401, 403] }, authorization: "writes", seen: { headers: { authorization: /^Bearer .+/ } } },
  { id: "backendAuth:hmac", unit: "backendAuth", title: "Request signed", how: "With the date in a header of its own name", value: { type: "hmac-sa-key-lite", schemeRef: "rw-hmac", serviceShortcut: "rw", dateHeader: "x-rw-set-date" }, authorization: "writes", seen: { headers: { "x-rw-set-date": /\d/, authorization: /.+/ } } },
  { id: "backendAuth:none", unit: "backendAuth", title: "Nothing sent to the backend", how: "", value: { type: "none" } },
  { id: "backendAuth:mtls", unit: "backendAuth", title: "Gateway's certificate shown to the backend", how: "", value: { type: "mtls" }, gives: { "x-rw-client-cert": "apim-gateway-client" }, api: { binding: (ctx: BuildContext) => ({ pool: [{ url: ORIGIN_A_TLS }], rule: "failover", clientCertRef: ctx.clientCertId }) } },

  // ----------------------------------------------------------------------------------- the answer on its way back
  { id: "headers.response", unit: "headers.response", title: "Header of the answer added or replaced", how: "", value: { set: { "x-rw-combo": "yes", "x-rw-transport": "hidden" } }, gives: { "x-rw-combo": "yes", "x-rw-transport": "hidden" } },
  { id: "headers.response:remove", unit: "headers.response", title: "Header of the answer removed", how: "The others stay", value: { remove: ["x-rw-origin"] }, gives: { "x-rw-origin": null, "x-rw-path": /^\// } },
  { id: "headers.response:append", unit: "headers.response", title: "Value added to a header of the answer", how: "", value: { append: { "x-rw-transport": "added" } }, gives: { "x-rw-transport": /^.+, ?added$/ } },
  { id: "headers.response:skip", unit: "headers.response", title: "Header of the answer added where it is missing", how: "The backend's own is kept", value: { skip: { "x-rw-transport": "fallback", "x-rw-missing": "fallback" } }, gives: { "x-rw-transport": /^(?!fallback).+/, "x-rw-missing": "fallback" } },
  { id: "headers.response:template", unit: "headers.response", title: "Header of the answer filled in from the call", how: "", value: { set: { "x-rw-filled": "${environment}|${operation.id}|${revision.rev}|${resource.name}|${route.basePath}|${request.id}" } }, gives: { "x-rw-filled": /^dev\|\w+\|\d+\|rw-[^|]+\|\/[^|]+\|[^|]+$/ } },
  { id: "transform", unit: "transform", title: "Answer reshaped", how: "Fields added, removed and renamed", value: { reshape: { set: { "/stamp": true }, remove: ["/bytes"], rename: { "/method": "verb" } } }, contains: '"verb":"GET"' },
  { id: "transform:status", unit: "transform", title: "Only answers with one status reshaped", how: "", value: { reshape: { onStatus: [418], set: { "/stamp": true } } }, contains: '"method":"GET"' },

  { id: "errorFormat", unit: "errorFormat", title: "Errors as problem+json", how: "", value: { shape: "problem+json" }, calls: [{ path: "/items/abc", status: 400, gives: { "content-type": /^application\/problem\+json/ }, alone: true }] },
  { id: "errorFormat:soap", unit: "errorFormat", title: "Errors as a SOAP 1.1 fault", how: "", alone: true, value: { shape: "soap-fault", soapVersion: "1.1" }, api: soap((id) => (everyOther(id) ? readCall(id, "", { status: [200], contains: "ReadResponse" }) : readCall(id, "<m:wrong/>", { status: [400], contains: "http://schemas.xmlsoap.org/soap/envelope/", headers: { "content-type": /^text\/xml/ } }))) },
  { id: "errorFormat:soap12", unit: "errorFormat", title: "Errors as a SOAP 1.2 fault", how: "", alone: true, value: { shape: "soap-fault", soapVersion: "1.2" }, api: soap((id) => (everyOther(id) ? readCall(id, "", { status: [200], contains: "ReadResponse" }) : readCall(id, "<m:wrong/>", { status: [400], contains: SOAP_NS_12, headers: { "content-type": /^application\/soap\+xml/ } }))) },
  { id: "errorFormat:jsonrpc", unit: "errorFormat", title: "Errors as JSON-RPC", how: "", alone: true, value: { shape: "jsonrpc" }, api: {
    kind: "mcp", definition: () => ({ discoverUrl: `${ORIGIN_A}/mcp` }), binding: () => url(`${ORIGIN_A}/mcp`),
    call: (id, creds) => {
      const sound = PROFILES.find((p) => p.name === "mcp-passthrough")!.call(id, creds);
      return everyOther(id) ? sound : { ...sound, key: "wrong", expect: { status: [401], contains: '"jsonrpc":"2.0"' } };
    },
  } },

  // ----------------------------------------------------------------------------------------- caches, limits, time
  { id: "cache", unit: "cache", title: "Answer kept for one subscriber", how: "The second call is answered from it", value: { ttlSec: 30, varyBySubscription: true, downstream: "private" }, gives: { "cache-control": "private, max-age=30" } },
  { id: "cache:public", unit: "cache", title: "Answer kept for everybody", how: "And others told that they may keep it", value: { ttlSec: 30, varyBySubscription: false, downstream: "public", mustRevalidate: true }, gives: { "cache-control": "public, max-age=30, must-revalidate" } },
  { id: "cache:vary", unit: "cache", title: "Answer kept for each language", how: "Another language is asked of the backend", value: { ttlSec: 30, vary: ["x-rw-lang"], downstream: "none" }, sends: () => ({ "x-rw-lang": "cs" }) },
  { id: "cache:small", unit: "cache", title: "Too large to be kept", how: "Asked of the backend every time", value: { ttlSec: 30, maxBodyBytes: 50 } },
  { id: "cache:operation", unit: mirror("cache"), title: "Answers of one operation kept", how: "", value: { ttlSec: 30, varyBySubscription: true }, calls: [{ path: "/fast", status: 200, gives: { "x-cache": null } }] },

  { id: "rateLimit", unit: "rateLimit", title: "Rate limit that says what is left", how: "", value: { calls: 100_000, periodSec: 60, ...limit }, gives: { "x-ratelimit-limit": "100000", "x-ratelimit-remaining": /^\d+$/ } },
  { id: "rateLimit:product", unit: "rateLimit", title: "Rate limit for a whole product", how: "", value: { calls: 200_000, periodSec: 60, ...limit, scope: "product" }, gives: { "x-ratelimit-limit": "200000" } },
  { id: "rateLimit:silent", unit: "rateLimit", title: "Rate limit that says nothing", how: "", value: { calls: 100_000, periodSec: 60, ...limit, emitHeaders: false }, gives: { "x-ratelimit-limit": null } },
  { id: "rateLimit:operation", unit: mirror("rateLimit"), title: "Rate limit of one operation", how: "", value: { calls: 100_000, periodSec: 60, per: "instance", by: "subscription", scope: "route" } },
  { id: "quota", unit: "quota", title: "Quota for a product that says what is left", how: "", value: { calls: 10_000_000, periodSec: 86_400, ...whole }, gives: { "x-quota-limit": "10000000" } },
  { id: "quota:route", unit: "quota", title: "Quota for one API that says nothing", how: "", value: { calls: 10_000_000, periodSec: 86_400, ...whole, scope: "route", emitHeaders: false }, gives: { "x-quota-limit": null } },
  { id: "quota:operation", unit: mirror("quota"), title: "Quota of one operation", how: "", value: { calls: 10_000_000, periodSec: 86_400, per: "fleet", by: "subscription", scope: "route" } },
  { id: "concurrency", unit: "concurrency", title: "At most so many calls at once", how: "", value: { maxInFlight: 16, per: "instance", retryAfterSec: 1 } },

  { id: "timeoutMs", unit: "timeoutMs", title: "Cut off after 1.5 seconds", how: "504", value: 1500, calls: [{ path: "/latency", query: { ms: "3000" }, status: 504 }] },
  { id: "timeoutMs:long", unit: "timeoutMs", title: "Longer time allowed", how: "", value: 20_000, calls: [{ path: "/latency", query: { ms: "2500" }, status: 200 }] },
  { id: "timeoutMs:operation", unit: 'operations["latency"].timeoutMs', title: "Longer time for one operation", how: "The others are still cut off", also: { timeoutMs: 1500 }, value: 8000, calls: [{ path: "/latency", query: { ms: "2500" }, status: 200 }, { path: "/fast", query: { ms: "3000" }, status: 504, alone: true }] },
  { id: "retries", unit: "retries", title: "Tried again once after 503", how: "", value: { attempts: 1, on: ["503"], idempotentOnly: true }, calls: [{ path: "/flaky", query: { fail: "1", transient: "1" }, status: 200, gives: { "x-rw-attempt": "2" } }] },
  { id: "retries:every", unit: "retries", title: "Tried again after every kind of failure", how: "", value: { attempts: 3, on: ["502", "503", "504", "timeout", "connect"], idempotentOnly: true }, calls: [{ path: "/flaky", query: { fail: "1", transient: "1" }, status: 200, gives: { "x-rw-attempt": "2" } }] },
  { id: "circuitBreaker", unit: "circuitBreaker", title: "Circuit breaker, closed", how: "", value: { failures: 50, windowSec: 30, openSec: 5, halfOpenProbes: 1 } },
  { id: "passthrough", unit: "passthrough", title: "Event stream passed through", how: "", value: { sse: true, streamIdleTimeoutSec: 30, maxConnectionSec: 120 } },

  // -------------------------------------------------------------------------------------- Kafka, and switched off
  { id: "kafkaProduce", unit: "kafkaProduce", title: "Call becomes a record", how: "", alone: true, value: { clusterId: "rw" } },
  { id: "disabled", unit: "disabled", title: "Policy switched off, not deleted", how: "A closed address list and a header lie in it unused", alone: true, value: ["ipAllow", "headers.response"], also: { ipAllow: NOBODY, "headers.response": { set: { "x-rw-off": "no" } } }, gives: { "x-rw-off": null } },
];
const BY_ID = new Map(OPTIONS.map((option) => [option.id, option]));
export function optionOf(id: string): Option {
  const option = BY_ID.get(id);
  if (!option) throw new Error(`no policy option is called ${id}`);
  return option;
}
const place = new Map(OPTIONS.map(({ id }, i) => [id, i]));
export const sorted = (ids: string[]) => [...ids].sort((a, b) => place.get(a)! - place.get(b)!);
/** The unit whose place an option takes: one operation's own timeout is in the place of a timeout. */
export const placeIn = (option: Option) => parseOperationUnitKey(option.unit)?.unit ?? option.unit;
/** The policies there are, in the order of the table. */
export const FAMILIES = [...new Set(OPTIONS.map(placeIn))];

/** What is run, but by an edge case or another profile: why it is not above. */
export const ELSEWHERE: Record<string, string> = {
  "auth.mtls.allowedSans": "edge/policy/alternative-name", "preconditions.requireClientCert.sans": "edge/policy/alternative-name",
  "auth.jwt.clockSkewSec": "edge/policy/clock-skew",
  "passthrough.websocket": "edge/ws/echo", "passthrough.maxConcurrentConnections": "edge/policy/stream-count", "passthrough.maxBytesPerConnection": "edge/policy/stream-bytes",
  // The portal refuses it: a write is never sent twice.
  "retries.idempotentOnly=false": "churn/refused",
  "transform.response": "soap-transform", "transform.reshape.select": "reshape", "transform.reshape.truncate": "reshape",
};
export const UNTESTED: Record<string, string> = {
  "kafkaProduce.oauth": "the estate's Kafka is a stand-in for the REST proxy, without clients that sign in",
  "kafkaProduce.writers": "written by the portal from Kafka access, which the estate does not give",
  "transform.request": "its one value says that nothing is done",
};

// ------------------------------------------------------------------------------------------------------- together

/** Whether two options can be on one API: the portal refuses the second, or no call could tell or pass both. */
export function apart(a: Option, b: Option): boolean {
  if (a === b) return false;
  if (placeIn(a) === placeIn(b)) return true;
  if (a.alone || b.alone) return true;
  // One Authorization header: read by one, and written by the gateway only where the caller's own does not go on.
  const both = [a.authorization, b.authorization];
  if (both.every(Boolean) && !(both.includes("reads") && both.includes("writes"))) return true;
  // A caller has one certificate.
  if (a.certificate && b.certificate && a.certificate !== b.certificate) return true;
  const unit = (name: string) => [a, b].find((option) => placeIn(option) === name);
  if (unit("passthrough")) {
    if (unit("cache") || unit("transform")) return true;
    const validate = unit("validate")?.value as { response?: string } | undefined;
    if (validate?.response && validate.response !== "disabled") return true;
  }
  return false;
}
export const pairOf = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
export const compatible = (options: Option[]) => {
  const pairs = new Set<string>();
  for (const [i, a] of options.entries()) for (const b of options.slice(i + 1)) if (!apart(a, b)) pairs.add(pairOf(a.id, b.id));
  return pairs;
};

/** Greedy: each set takes the option that adds the most pairs nobody holds yet. */
export function coverOptions(options: Option[], maxPerSet: number): string[][] {
  const left = compatible(options);
  const sets: string[][] = [];
  while (left.size) {
    const set = left.values().next().value!.split("|").map(optionOf);
    while (set.length < maxPerSet) {
      let best: Option | undefined, most = 0;
      for (const option of options) {
        if (set.includes(option) || set.some((other) => apart(other, option))) continue;
        const gain = set.filter((other) => left.has(pairOf(other.id, option.id))).length;
        if (gain > most) [best, most] = [option, gain];
      }
      if (!best) break;
      set.push(best);
    }
    for (const [i, a] of set.entries()) for (const b of set.slice(i + 1)) left.delete(pairOf(a.id, b.id));
    sets.push(sorted(set.map(({ id }) => id)));
  }
  return sets;
}
const TOGETHER = OPTIONS.filter((option) => !option.alone);
export const SETS = coverOptions(TOGETHER, 18);

/** Kafka writes the path and the body itself; what can stand beside it, each once. */
const besideKafka = TOGETHER.filter((option) => !parseOperationUnitKey(option.unit) && option.id !== "auth.jwt:scopeMap" && !["rewrite", "transform", "passthrough", "cache", "backendAuth", "preconditions"].includes(placeIn(option)))
  .concat(["preconditions", "preconditions:equals", "preconditions:pattern", "preconditions:secret", "preconditions:query", "preconditions:query-value", "preconditions:certificate",
    "backendAuth", "backendAuth:query", "backendAuth:basic", "backendAuth:oauth", "backendAuth:hmac", "backendAuth:none"].map(optionOf));
export const KAFKA_SETS = (() => {
  const sets: Option[][] = [];
  for (const option of besideKafka) {
    const room = sets.find((set) => !set.some((other) => apart(other, option)));
    if (room) room.push(option); else sets.push([option]);
  }
  return sets.map((set) => sorted(["kafkaProduce", ...set.map(({ id }) => id)]));
})();
/** Every pair that some call can have. */
export const POSSIBLE = new Set([...compatible(TOGETHER), ...KAFKA_SETS.flatMap((set) => set.filter((id) => id !== "kafkaProduce").map((id) => pairOf("kafkaProduce", id)))]);

/** Options that can stand together, drawn at random. What an administrator or another binding has to bring along is left out: these are exchanged by the owner, on APIs that are there. */
export function anyOptions(size: number): string[] {
  const set = [optionOf("headers.response")];
  const drawn = TOGETHER.filter((o) => !o.api && !o.certificate && placeIn(o) !== "auth.subscriptionKey").sort(() => Math.random() - 0.5);
  for (const option of drawn) if (set.length < size && !set.includes(option) && !set.some((other) => apart(other, option))) set.push(option);
  return sorted(set.map(({ id }) => id));
}

/** The policy of an API with these options. The subscription key's is not in it: that one takes an administrator (`keyValue`). */
export function policyOf(ids: string[]): Record<string, unknown> {
  const options = ids.map(optionOf);
  return {
    ...(options.some((o) => o.unit === "kafkaProduce" || o.api?.kind) ? {} : routed),
    ...Object.assign({}, ...(options.length === 1 ? options.map((o) => o.also ?? {}) : [])),
    ...Object.fromEntries(options.filter((o) => o.unit !== "auth.subscriptionKey").map((o) => [o.unit, o.value])),
  };
}
export const keyValue = (ids: string[]) => ids.map(optionOf).find((o) => o.unit === "auth.subscriptionKey")?.value;
export const bindingOf = (ids: string[], ctx: BuildContext, usual: Record<string, unknown>) => ids.map(optionOf).find((o) => o.api?.binding)?.api!.binding!(ctx) ?? usual;

/** The value without the churn's marker. */
function unmarked(value: unknown): unknown {
  const { set, ...rest } = value as { set?: Record<string, string> };
  if (!set?.["x-rw-mix"]) return value;
  const { "x-rw-mix": _, ...others } = set;
  return { ...rest, set: others };
}

/** Which options an API has, read back from what the portal says of it; undefined where one of them is not from here. */
export function optionsIn(units: Array<{ unitKey: string; value: unknown }>): string[] | undefined {
  const ids: string[] = [];
  for (const { unitKey, value } of units) {
    if (unitKey === "auth.subscriptionKey" || (unitKey === "rewrite" && Bun.deepEquals(value, routed.rewrite))) continue;
    // The churn's marker is beside the headers it always sets, which have to be the ones of today.
    const found = OPTIONS.find((o) => o.unit === unitKey && Bun.deepEquals(o.value, unitKey === "headers.response" ? unmarked(value) : value));
    if (!found) return undefined;
    ids.push(found.id);
  }
  return ids;
}

// ---------------------------------------------------------------------------------------------------------- calls

const merged = <T>(parts: Array<Record<string, T> | undefined>): Record<string, T> => Object.assign({}, ...parts);

/**
 * One call to an API with these options, and what it is owed: all of them kept together, or the one that is broken here
 * and its refusal. Kafka's route has one operation, and says nothing of the request it made.
 */
export function callOf(id: string, creds: Credentials, ids: string[]): Call {
  // In the order of the table: what the gateway writes for the backend comes after what it took from the caller.
  const options = sorted(ids).map(optionOf);
  const solo = options.length === 1 ? options[0]! : undefined;
  const name = solo ? { as: `policy/${solo.id}` } : { with: ids };
  if (solo?.api?.call) return { ...solo.api.call(id, creds), ...name };
  const kafka = ids.includes("kafkaProduce");
  const has = (option: string) => ids.includes(option);
  const caller = options.find((o) => o.certificate);
  const headers: Values = merged(options.map((o) => o.sends?.(creds)));
  const query: Record<string, string | string[] | undefined> = { rid: id, q: "one", ...merged<string>(options.map((o) => o.query)) };
  // Kafka's backend does not say which path or transport it was reached by.
  const gives: NonNullable<Expect["headers"]> = Object.fromEntries(Object.entries(merged(options.map((o) => o.gives))).filter(([name]) => !kafka || !["x-rw-path", "x-rw-transport", "x-rw-client-cert"].includes(name)));
  const seen: Seen = {
    headers: merged(options.map((o) => o.seen?.headers)), query: merged(options.map((o) => o.seen?.query)),
    path: options.map((o) => o.seen?.path).find(Boolean) ?? "/mirror",
  };
  // TODO: out with the first release after gateway 1.6.1, which passes Authorization on with any other credential that is passed on.
  if ((has("auth.subscriptionKey:forward") || has("auth.jwt:forward")) && seen.headers?.authorization === null) delete seen.headers.authorization;

  // An answer is kept only where nothing of the call says who is asking (data-plane-gateway, the cache's bypass).
  const cache = options.find((o) => placeIn(o) === "cache");
  const templates = JSON.stringify(options.map((o) => [o.value, o.also ?? null]));
  const bypassed = !!headers.authorization || !!caller || has("auth.subscriptionKey:bearer") || has("auth.subscriptionKey:forward") || options.some((o) => placeIn(o) === "auth.jwt") || !!solo?.also?.["auth.jwt"] || templates.includes("${header.");
  // What is too large to be kept passes as if there were no cache.
  const passed = bypassed || has("cache:small");
  const { "cache-control": kept, ...always } = gives;
  const sounds: Expect["headers"] = { ...always, ...(cache && !bypassed && kept !== undefined ? { "cache-control": kept } : {}), ...(cache ? { "x-cache": passed ? null : "miss" } : {}) };
  const why = ids.join(",");

  const target = (path: string, values: typeof query) => {
    const pairs = Object.entries(values).flatMap(([key, value]) => (value === undefined ? [] : [value].flat().map((one) => [key, one] as [string, string])));
    return `${path}?${new URLSearchParams(pairs)}`;
  };
  const defined = (values: Values) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Record<string, string>;
  /** A gateway that asks its callers for no certificate refuses first what needs one. */
  const without = (status: number): Expect | undefined => {
    if (!caller || status === 401) return undefined;
    // Which of two refusals comes first is not this table's to say.
    const first = placeIn(caller) === "preconditions" ? 403 : 401;
    return status === first ? undefined : { status: status >= 400 ? [first, status] : [first], why: "no certificate reaches this gateway" };
  };
  const base: Call = kafka
    ? { method: "POST", path: target("/topics/rw-events", { q: "one", ...merged(options.map((o) => o.query)) }), headers: defined({ ...json, ...headers }), body: JSON.stringify({ id }), expect: { status: [200], headers: always, contains: `"data":{"id":"${id}"}`, why } }
    : { method: "GET", path: target("/mirror", query), headers: defined(headers), expect: { status: [200], headers: sounds, seen, ...(options.some((o) => o.contains) ? { contains: options.find((o) => o.contains)!.contains! } : {}), why } };
  Object.assign(base, name, { key: options.find((o) => o.key)?.key, certificate: caller?.certificate, without: without(200) });

  const variations: Call[] = options.flatMap((option) => {
    const list = typeof option.calls === "function" ? option.calls(creds) : option.calls ?? [];
    return list.flatMap((v): Call[] => {
      if (v.alone && !solo) return [];
      const reaches = v.status < 400 || v.status === 504;
      if (kafka && (v.path || v.method || v.query)) return [];
      if (v.path && !solo) {
        // Where every path leads elsewhere, another operation says nothing; where only reading is allowed, a write is refused for that.
        if (reaches && ids.some((one) => one === "rewrite:path" || one === "rewrite:path-only")) return [];
        if (v.method && !["GET", "HEAD"].includes(v.method) && option.id !== "preconditions:method" && has("preconditions:method")) return [];
      }
      const sent = { ...headers, ...v.headers };
      const preflight = v.method === "OPTIONS";
      const own = v.status < 400 && !preflight ? { ...always, ...(cache && !v.path && !v.method ? { "x-cache": passed ? null : /^(miss|hit)$/ } : {}) } : {};
      // Off /mirror the backend says back only what it was sent of the caller's own headers, which is seen on /mirror already.
      const saw: Seen | undefined = v.status < 300 && !v.path && !v.method && !kafka ? { ...seen, headers: { ...seen.headers, ...v.seen?.headers }, query: { ...seen.query, ...v.seen?.query } } : undefined;
      const expect: Expect = { status: [v.status], headers: { ...own, ...v.gives }, ...(saw ? { seen: saw } : {}), ...(v.contains ? { contains: v.contains } : {}), why: `${option.id} among ${why}` };
      return [{
        ...base, method: v.method ?? base.method, headers: defined(kafka ? { ...json, ...sent } : sent), ...(v.body === undefined ? {} : { body: v.body }), ...(v.key ? { key: v.key } : {}),
        path: v.path ? target(v.path, { q: "one", rid: id, ...query, ...v.query }) : v.query ? target("/mirror", { ...query, ...v.query }) : base.path,
        expect, without: preflight ? undefined : without(v.status),
      }];
    });
  });

  if (has("passthrough") && !(["rewrite:path", "rewrite:path-only"].some(has))) {
    variations.push({ ...base, path: target("/sse", { ...query, events: "3", gap: "50" }), read: "sse", headers: { ...base.headers, accept: "text/event-stream" }, expect: { status: [200], units: 4, headers: always, why } });
  }
  if (cache && !bypassed && !kafka) {
    const again = { status: [200], headers: { ...sounds, "x-cache": passed ? null : "hit" }, seen, why: "asked again" };
    variations.push({ ...base, again: { expect: again } });
    if (cache.id === "cache:vary") variations.push({ ...base, again: { headers: { "x-rw-lang": "de" }, expect: { ...again, headers: { ...sounds, "x-cache": "miss" } } } });
  }
  // An option that refuses everybody has no call that passes.
  if (solo && variations.some((v) => v.path === base.path && v.method === base.method && v.key === base.key && Bun.deepEquals(v.headers, base.headers) && v.expect.status[0]! >= 400)) return variations[0]!;
  if (!variations.length || fraction(id, "call") >= (solo ? 0.6 : 0.45)) return base;
  return variations[Math.floor(fraction(id, "variation") * variations.length)]!;
}
