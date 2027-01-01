import { expect, test } from "bun:test";
import type { Snapshot, SourceApi } from "../export.ts";
import { parsePolicy } from "../policy-xml.ts";
import { cidrs, translateApi } from "../translate.ts";
import { sourceApi, sourceSnapshot } from "./source.ts";

const wrap = (inbound: string, outbound = "", backend = "") =>
  `<policies><inbound><base />${inbound}</inbound><backend><base />${backend}</backend><outbound><base />${outbound}</outbound><on-error><base /></on-error></policies>`;

function translate(policy: string, api: Partial<SourceApi> = {}, snapshot: Partial<Snapshot> = {}) {
  return translateApi(sourceApi({ policy, ...api }), sourceSnapshot(snapshot), {
    applicationId: "crm",
    issuers: { "https://id.example/.well-known/openid-configuration": "corporate" },
  });
}
const decisions = (result: ReturnType<typeof translate>) => result.findings.filter((item) => item.level === "decide").map((item) => item.key.split(":")[0]);

test("an expression with its own quotes and brackets is read, and a broken one is refused", () => {
  const node = parsePolicy(`<policies><inbound><when condition="@(context.Request.Headers.GetValueOrDefault("a","") == "x>y" && f<int>("b"))" /></inbound></policies>`);
  expect(node.children[0]!.children[0]!.attrs.condition).toContain('== "x>y" &&');
  expect(() => parsePolicy(`<policies><inbound><set-variable name="x" value="@(f("a")" /></inbound></policies>`)).toThrow();
});

test("the statements the portal wrote become units", () => {
  const result = translate(
    wrap(
      `<cors allow-credentials="true"><allowed-origins><origin>https://a.example/</origin></allowed-origins><allowed-methods><method>GET</method></allowed-methods><allowed-headers><header>*</header></allowed-headers></cors>
       <validate-jwt header-name="Authorization" require-scheme="Bearer"><audiences><audience>api</audience></audiences><openid-config url="https://id.example/.well-known/openid-configuration" /></validate-jwt>
       <rate-limit calls="1000" renewal-period="60" />
       <ip-filter action="allow"><address>10.0.0.1</address><address-range from="10.0.0.4" to="10.0.0.7" /></ip-filter>
       <set-header name="X-Caller" exists-action="override"><value>@("v1-" + context.Request.Headers.GetValueOrDefault("X-User",""))</value></set-header>
       <set-header name="Ocp-Apim-Subscription-Key" exists-action="delete" />`,
      `<set-header name="X-Powered-By" exists-action="delete" />`,
      `<forward-request timeout="90" />`,
    ),
  );
  expect(result.findings).toEqual([]);
  expect(result.policy).toMatchObject({
    cors: { origins: ["https://a.example"], methods: ["GET"], credentials: true },
    "auth.jwt": { issuerRef: "corporate", audience: ["api"], forwardCredentials: true },
    rateLimit: { calls: 1000, periodSec: 60, per: "instance", by: "subscription", scope: "route" },
    ipAllow: ["10.0.0.1/32", "10.0.0.4/30"],
    "headers.request": { set: { "X-Caller": "v1-${header.X-User}" } },
    "headers.response": { remove: ["X-Powered-By"] },
    timeoutMs: 90_000,
    validate: { request: "warning" },
  });
  expect((result.policy.cors as { headers?: unknown }).headers).toBeUndefined();
});

test("a statement it does not know holds the API back, under a key that lasts as long as the statement", () => {
  const source = wrap(`<choose><when condition="@(context.Request.Method == "GET")"><return-response /></when></choose>`);
  const [first] = translate(source).findings;
  expect(first).toMatchObject({ level: "decide" });
  expect(translate(source).findings[0]!.key).toBe(first!.key);
  expect(translate(source.replace("GET", "PUT")).findings[0]!.key).not.toBe(first!.key);
});

test("a secret goes to a credential and never into the policy", () => {
  const namedValues = { "crm-key": { id: "1", secret: true, value: null }, region: { id: "2", secret: false, value: "cz" } };
  const result = translate(
    wrap(`<set-header name="X-Api-Key" exists-action="override"><value>{{crm-key}}</value></set-header><set-header name="X-Region" exists-action="override"><value>{{region}}</value></set-header>`),
    {},
    { namedValues },
  );
  expect(result.findings).toEqual([]);
  expect(result.credentials).toEqual([{ name: expect.stringMatching(/^x-api-key-/), kind: "secret", secret: "{{crm-key}}" }]);
  expect(result.policy.backendAuth).toMatchObject({ type: "api-key", in: "header", name: "X-Api-Key", credentialRef: `app:crm:${result.credentials[0]!.name}` });
  expect(result.policy["headers.request"]).toEqual({ set: { "X-Region": "cz" } });

  const literal = translate(wrap(`<authentication-basic username="svc" password="hunter2-literal" />`));
  expect(JSON.stringify(literal.policy)).not.toContain("hunter2-literal");
  expect(literal.credentials[0]).toMatchObject({ kind: "basic", principal: "svc", secret: "hunter2-literal" });
});

const check = (issuer: string, extra = "") => `<choose>
  <when condition="@("Czech Republic".Equals(context.Deployment.Region, StringComparison.OrdinalIgnoreCase))">
    <choose><when condition="@(context.Request.Headers.GetValueOrDefault("X-SSL-Client-Verified") != "SUCCESS" || (context.Request.Headers.GetValueOrDefault("X-SSL-Client-Issuer") != "CN=CA,O=X")${extra} || false)"><return-response><set-status code="403" reason="Forbidden" /></return-response></when></choose>
    <set-header name="iv-user" exists-action="override"><value>@(context.Request.Headers.GetValueOrDefault("X-SSL-Client-CN"))</value></set-header>
  </when>
  <otherwise>
    <choose><when condition="@(context.Request.Certificate == null || !context.Request.Certificate.VerifyNoRevocation() || (context.Request.Certificate.Issuer.Replace(", ", ",") != "${issuer}") || false)"><return-response><set-status code="403" reason="Forbidden" /></return-response></when></choose>
    <set-header name="iv-user" exists-action="override"><value>@(context.Request.Certificate.GetNameInfo(X509NameType.SimpleName, false))</value></set-header>
  </otherwise>
</choose>`;

test("the portal's certificate check becomes auth.mtls only when it is exactly that check", () => {
  const same = translate(wrap(check("CN=CA,O=X")));
  expect(same.findings).toEqual([]);
  expect(same.policy["auth.mtls"]).toEqual({ allowedIssuers: ["CN=CA,O=X"] });
  expect(same.policy["headers.request"]).toEqual({ set: { "iv-user": "${cert.subject.cn}" } });
  // The same check written by hand: .NET's spelling of the name, and the header set in one branch.
  const byHand = translate(wrap(check("CN=CA, O=X").replace('.Replace(", ", ",")', "").replace(/<set-header name="iv-user"[\s\S]*?<\/set-header>/, "")));
  expect(byHand.policy["auth.mtls"]).toEqual(same.policy["auth.mtls"]);
  expect(byHand.findings.map((item) => item.level)).toEqual(["review"]);
  // Two branches that disagree, and one more condition than the portal writes.
  expect(decisions(translate(wrap(check("CN=OTHER,O=X"))))).toEqual(["choose"]);
  expect(decisions(translate(wrap(check("CN=CA,O=X", ` || context.Request.Method == "DELETE"`))))).toEqual(["choose"]);
});

test("the policy for all APIs stands where <base /> is, and one finding about it covers every API", () => {
  const snapshot = { policy: `<policies><inbound><set-header name="X-Estate" exists-action="override"><value>yes</value></set-header><log-to-eventhub logger-id="x">@("a")</log-to-eventhub></inbound><backend><forward-request /></backend><outbound /><on-error /></policies>` };
  const one = translate(wrap(""), { id: "one-v1" }, snapshot);
  const two = translate(wrap(""), { id: "two-v1" }, snapshot);
  expect(one.policy["headers.request"]).toEqual({ set: { "X-Estate": "yes" } });
  expect(one.findings.map((item) => item.key)).toEqual(two.findings.map((item) => item.key));
  expect(decisions(one)).toEqual(["log-to-eventhub"]);
});

test("one operation keeps its own rewrite, and what only the API can hold is a decision", () => {
  const definition = JSON.stringify({ openapi: "3.0.1", info: { title: "x", version: "1" }, paths: { "/cars/{vin}": { get: { operationId: "getCar" } } } });
  const operation = (policy: string) => [{ id: "get-car", method: "GET", urlTemplate: "/cars/{vin}", policy: wrap(policy) }];
  const rewritten = translate(wrap(`<set-query-parameter name="src" exists-action="override"><value>apim</value></set-query-parameter>`), {
    definition,
    operations: operation(`<rewrite-uri template="/v2/{vin}?full=1" copy-unmatched-params="false" />`),
  });
  expect(rewritten.findings).toEqual([]);
  expect(rewritten.policy['operations["getCar"].rewrite']).toEqual({ path: "/v2/{vin}", copyUnmatchedParams: false, query: { set: { src: "apim", full: "1" } } });
  expect(decisions(translate(wrap(""), { definition, operations: operation(`<check-header name="X" failed-check-httpcode="401" />`) }))).toEqual(["check-header"]);
});

test("the last statement that chose a backend wins, with that backend's credentials only", () => {
  const backends = [
    { id: "a", properties: { url: "https://a.example", credentials: { header: { "X-A": ["1"] } } } },
    { id: "b", properties: { url: "https://b.example" } },
    { id: "p", properties: { type: "Pool", pool: { services: [{ id: "/x/backends/b", weight: 3 }, { id: "/x/backends/a", weight: 1 }] } } },
  ];
  const last = translate(wrap(`<set-backend-service backend-id="a" /><set-backend-service backend-id="b" />`), {}, { backends });
  expect(last.backend).toEqual({ pool: [{ url: "https://b.example" }], rule: "failover" });
  expect(last.policy.backendAuth).toBeUndefined();
  expect(translate(wrap(`<set-backend-service backend-id="p" />`), {}, { backends }).backend).toEqual({ pool: [{ url: "https://b.example", weight: 3 }, { url: "https://a.example" }], rule: "round-robin" });
});

test("address ranges are covered exactly", () => {
  expect(cidrs("10.0.0.1", "10.0.0.6")).toEqual(["10.0.0.1/32", "10.0.0.2/31", "10.0.0.4/31", "10.0.0.6/32"]);
  expect(cidrs("0.0.0.0", "255.255.255.255")).toEqual(["0.0.0.0/0"]);
});
