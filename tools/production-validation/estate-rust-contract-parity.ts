import assert from "node:assert/strict";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { activeSubscription, makeCp, makeDp, publishApi, serveCp } from "../../test/helpers.ts";
import { parseDocument } from "../../shared/xml.ts";
import { wsdl } from "./estate.ts";

const [binary, report] = process.argv.slice(2);
assert(binary && report, "usage: bun estate-rust-contract-parity.ts {RUST_BINARY|--bun-only} REPORT");
const compareRust = binary !== "--bun-only";

const alternative = "application/vnd.apim.label+json";
const vendorWildcard = "application/*+json";
const schemaRef = { $ref: "#/components/schemas/Tree" };
const type = (type: string) => ({ type });
const content = {
  "application/json": { schema: schemaRef },
  [alternative]: { schema: { type: "string", pattern: "^label-[0-9]+$" } },
  [vendorWildcard]: { schema: { type: "string", const: "wildcard" } },
};
const openapi = {
  openapi: "3.1.0",
  info: { title: "Contract parity", version: "1" },
  paths: { "/contracts": { post: {
    operationId: "contract",
    parameters: [{ in: "query", name: "count", schema: { type: "integer", minimum: 2 } }],
    requestBody: { required: true, content },
    responses: { "200": { description: "ok", content, headers: {
      "x-count": { schema: { type: "integer", minimum: 2 } },
    } } },
  } } },
  components: { schemas: { Tree: {
    type: "object",
    required: ["id"],
    additionalProperties: false,
    propertyNames: { pattern: "^[a-z][a-z0-9-]*$" },
    minProperties: 1,
    patternProperties: { "^extra-": { type: "boolean" } },
    properties: {
      id: { type: "string", format: "uuid" },
      child: schemaRef,
      items: { type: "array", uniqueItems: true, prefixItems: [type("string")],
        items: type("integer"), contains: { type: "integer", minimum: 2 }, minContains: 1, maxContains: 2 },
    },
  } } },
};

const soapNs = "http://schemas.xmlsoap.org/soap/envelope/";
const operationNs = "urn:lab:enterprise";
const numeric = "<xsd:simpleType name=\"Code\"><xsd:restriction base=\"xsd:int\"><xsd:minInclusive value=\"1\"/><xsd:maxInclusive value=\"9\"/></xsd:restriction></xsd:simpleType>";
const declaration = '<xsd:element name="value" type="xsd:string"/>';
const soapSpec = wsdl(1)
  .replace('<xsd:element name="ReadRequest">', `${numeric}<xsd:element name="ReadRequest">`)
  .replace(`<xsd:sequence>${declaration}</xsd:sequence></xsd:complexType>`, `<xsd:sequence>
    <xsd:choice><xsd:element name="code" type="tns:Code"/><xsd:element name="external" type="xsd:string"/></xsd:choice>
    <xsd:element name="optional" type="xsd:string" nillable="true" minOccurs="0"/>
    <xsd:any minOccurs="0" maxOccurs="2" processContents="skip"/>
  </xsd:sequence><xsd:attribute name="source" type="xsd:string" use="required" fixed="fixture"/></xsd:complexType>`)
  .replace(`<xsd:sequence>${declaration}</xsd:sequence>`, `<xsd:all>
    <xsd:element name="value" type="xsd:string"/><xsd:element name="code" type="tns:Code"/>
  </xsd:all>`);

const xml = (kind: "Request" | "Response", payload: string, attrs = "") =>
  `<s:Envelope xmlns:s="${soapNs}" xmlns:m="${operationNs}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><s:Body><m:Read${kind}${attrs}>${payload}</m:Read${kind}></s:Body></s:Envelope>`;
const soapResponse = xml("Response", "<m:code>7</m:code><m:value>ok</m:value>");
const id = "080ce72a-2db0-4d81-bdaf-91482d174210";
const calls = new Map<string, number>();
let tokenIntrospections = 0;
const origin = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/identity") {
      tokenIntrospections++;
      return Response.json({ active: true, sub: "member", tier: "reader", quota: 4, extra: ["ignored"] });
    }
    const probe = url.searchParams.get("probe");
    assert(probe);
    calls.set(probe, (calls.get(probe) ?? 0) + 1);
    const validResponse = url.searchParams.get("reply") !== "bad";
    if (url.pathname.endsWith("/wire-soap")) {
      return new Response(validResponse ? soapResponse : soapResponse.replace(">7<", ">100<"),
        { headers: { "content-type": "text/xml" } });
    }
    if (url.pathname.endsWith("/wire-transform")) {
      const compressed = url.searchParams.has("gzip");
      const wire = compressed ? new Uint8Array(gzipSync(soapResponse)) : new TextEncoder().encode(soapResponse);
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(wire.subarray(0, 20));
          await Bun.sleep(5);
          controller.enqueue(wire.subarray(20));
          controller.close();
        },
      });
      return new Response(body, {
        headers: compressed ? { "content-type": "text/xml", "content-encoding": "gzip" } : { "content-type": "text/xml" },
      });
    }
    if (url.pathname.includes("/shaped/")) {
      return Response.json({ origin: url.pathname, values: url.searchParams.getAll("shaped"),
        removed: url.searchParams.has("remove"), header: req.headers.get("x-shape") });
    }
    if (url.pathname === "/claim") return new Response(req.headers.get("x-identity"));
    if (url.pathname === "/cached") {
      assert(!url.searchParams.has("api-key"), "cache credentials must not reach the origin");
      const marker = req.headers.get("x-subscriber-id") ?? "anonymous";
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const encode = new TextEncoder();
          controller.enqueue(encode.encode(`${marker}:`));
          await Bun.sleep(5);
          controller.enqueue(encode.encode(url.searchParams.has("large") ? "x".repeat(80) : "ok"));
          controller.close();
        },
      });
      const headers = new Headers({ "content-type": "text/plain" });
      const responseCase = req.headers.get("x-fixture-cache-response");
      if (responseCase === "cookie") headers.set("set-cookie", "fixture=1; Path=/");
      if (responseCase === "no-store" || responseCase === "private") headers.set("cache-control", responseCase);
      if (responseCase === "vary") headers.set("vary", "accept-language");
      return new Response(stream, { headers });
    }
    const body = validResponse ? await req.text() : "false";
    const headers = new Headers({ "content-type": req.headers.get("content-type") ?? "application/json" });
    if (!validResponse) headers.set("x-count", "1");
    const coding = url.searchParams.get("coding");
    const compressed = coding === "br" ? brotliCompressSync(body) : coding === "zstd"
      ? Bun.zstdCompressSync(body) : coding === "deflate" ? deflateSync(body) : null;
    if (compressed && coding) headers.set("content-encoding", coding);
    return new Response(compressed ? new Uint8Array(compressed) : body, { headers });
  },
});

const cp = makeCp({ integrations: { denyCidrs: ["169.254.0.0/16"], issuers: {
  fixture: { issuer: "https://identity.test", algorithms: ["RS256"], introspectionUrl: origin.url.origin + "/identity" },
} } });
const control = serveCp(cp);
const bun = makeDp(control.url, cp.token, cp.dir, { name: "bun-contract-parity" });
const port = Number(process.env.APIM_CONTRACT_PARITY_PORT ?? 29933);
const rustUrl = `http://127.0.0.1:${port}`;
let rust: ReturnType<typeof Bun.spawn> | undefined;
const results: { label: string; statuses?: number[]; exchangesPerGateway?: number }[] = [];

try {
  const policy = { validate: { request: "blocking", response: "blocking" } };
  const rest = await publishApi(cp, { kind: "rest", name: "contract-rest", spec: openapi,
    backendUrl: origin.url.origin, policy: { ...policy, preconditions: [
      { requireOperation: { methods: ["post"] }, deny: { status: 403, reason: "operation", body: "operation" } },
      { requireHeader: { name: "x-fixture", pattern: "^fixture-[0-9]+$" }, deny: { status: 403, reason: "header", body: "header" } },
      { requireQuery: { name: "label", equals: "hello world" }, deny: { status: 503, reason: "query", body: "query" } },
    ] }, subscribe: false });
  const soap = await publishApi(cp, { kind: "soap", name: "contract-soap", spec: soapSpec,
    backendUrl: origin.url.origin + "/wire-soap", policy: { ...policy, rewrite: { path: "/wire-soap" } }, subscribe: false });
  const soapTransform = await publishApi(cp, { kind: "soap", name: "contract-soap-transform", spec: soapSpec,
    backendUrl: origin.url.origin + "/wire-transform", subscribe: false, policy: {
      validate: { request: "blocking", response: "disabled" }, rewrite: { path: "/wire-transform" },
      transform: { request: "none", response: "soap-to-json" },
    } });
  const shape = await publishApi(cp, { kind: "rest", name: "contract-shaping", backendUrl: origin.url.origin, subscribe: false,
    spec: { openapi: "3.1.0", info: { title: "Shaping", version: "1" }, paths: { "/original/{id}": { post: {
      operationId: "shape", parameters: [{ in: "path", name: "id", required: true, schema: type("string") }],
      responses: { "200": { description: "ok" } },
    } } } }, policy: {
      rewrite: { path: "/shaped/{id}", stripBasePath: false, query: { remove: ["remove"], set: { shaped: "${path.id}-${query.label}" } } },
      "headers.request": { set: { "x-shape": "${operation.id}:${operation.method}:${path.id}:${query.label}:${resource.name}:${trace.id}" } },
      "headers.response": { set: { "x-shape-result": "${revision.rev}:${environment}:${operation.template}:${application.id}" } },
      preconditions: [{ requireHeader: { name: "x-fixture", present: true }, deny: { status: 403, reason: "${resource.name}",
        body: { "${query.label}": ["${route.basePath}", "${operation.id}"] }, headers: { "x-shape-result": "${resource.name}" } } }],
    } });
  const cached = await publishApi(cp, { kind: "rest", name: "contract-cache", backendUrl: origin.url.origin,
    spec: { openapi: "3.1.0", info: { title: "Cache", version: "1" }, paths: { "/cached": { get: {
      operationId: "cacheRead", responses: { "200": { description: "ok" } },
    } } } }, policy: {
      "auth.subscriptionKey": { in: "query", name: "api-key" },
      "headers.request": { set: { "x-subscriber-id": "${subscription.id}" } },
      "headers.response": { set: { "x-observed-trace": "${trace.id}" } },
      'operations["cacheRead"].cache': { ttlSec: 30, varyBySubscription: true, maxBodyBytes: 64 },
    } });
  const extraProduct = await cp.call("POST", "/api/products", { cookie: cached.pavel,
    body: { name: "contract-cache-alternate-product", applicationId: "application_platform", resourceIds: [cached.resourceId] } });
  assert.equal(extraProduct.status, 201);
  const second = await activeSubscription(cp, cached.clara, (await extraProduct.json()).id);
  const rotated = await cp.call("POST", `/api/subscriptions/${second.id}/rotate`,
    { cookie: cached.clara, body: { which: "secondary" } });
  assert.equal(rotated.status, 200);
  const secondary = (await rotated.json()).key as string;
  assert(secondary);
  const identity = await publishApi(cp, { kind: "rest", name: "contract-identity", backendUrl: origin.url.origin, subscribe: false,
    spec: { openapi: "3.1.0", info: { title: "Identity", version: "1" }, paths: { "/claim": { post: {
      operationId: "claim", responses: { "200": { description: "ok" } },
    } } } }, policy: {
      "auth.introspection": { issuerRef: "fixture", cacheTtlSec: 60 },
      "headers.request": { set: { "x-identity": "${jwt.sub}|${jwt.claim.sub}|${jwt.claim.tier}|${jwt.claim.quota}|${jwt.claim.extra}" } },
    } });
  await bun.start();
  let health: Record<string, unknown> | undefined;
  if (compareRust) {
    rust = Bun.spawn([binary], { stderr: "inherit", stdout: "inherit", env: {
      ...process.env, DP_PORT: String(port), GATEWAY_CP_URL: control.url, GATEWAY_TOKEN: cp.token,
      DP_NAME: "rust-contract-parity", POLL_INTERVAL_SEC: "1", TOKIO_WORKER_THREADS: "1",
    } });
    for (let attempt = 0; attempt < 120; attempt++) {
      const ready = await fetch(rustUrl + "/readyz").catch(() => undefined);
      if (ready?.ok) {
        health = await ready.json() as Record<string, unknown>;
        if (health.fullySupportedRoutes === 6) break;
      }
      await Bun.sleep(125);
    }
    assert.equal(health?.fullySupportedRoutes, 6, JSON.stringify(health));
  }

  const probe = async (label: string, path: string, headers: HeadersInit, body: string | null, status: number, reply?: string, shape?: string) => {
    const urls = compareRust ? [`http://bun.test${path}`, `${rustUrl}${path}`] : [`http://bun.test${path}`];
    const outcomes = [];
    let diagnostic: unknown;
    for (const [index, url] of urls.entries()) {
      const target = new URL(url);
      const audit = `${label}-${index}`;
      target.searchParams.set("probe", audit);
      if (status === 502) target.searchParams.set("reply", "bad");
      const req = new Request(target, { method: "POST", headers, body });
      const response = index === 0 ? await bun.fetchHttp(req, "127.0.0.1") : await fetch(req);
      const received = await response.text();
      assert.equal(response.status, status, `${label} ${index}: ${received}`);
      if ([400, 502].includes(status) && response.headers.get("content-type")?.startsWith("application/problem+json")) {
        const { requestId, ...problem } = JSON.parse(received);
        assert.equal(requestId, response.headers.get("x-request-id"), label);
        assert(Array.isArray(problem.errors) && problem.errors.length > 0, label);
        if (index === 0) diagnostic = problem;
        else assert.deepEqual(problem, diagnostic, label);
      }
      if ([400, 502].includes(status) && response.headers.get("content-type")?.startsWith("text/xml")) {
        const fault = parseDocument(received).children[0]?.children[0];
        const reason = fault?.children.find((element) => element.local === "faultstring")?.text;
        assert(reason, label);
        if (index === 0) diagnostic = reason;
        else assert.equal(reason, diagnostic, label);
      }
      if (reply !== undefined) assert.equal(received, reply, `${label} ${index}`);
      if (shape !== undefined) assert.equal(response.headers.get("x-shape-result"), shape, `${label} header ${index}`);
      assert.equal(calls.get(audit) ?? 0, [400, 403, 503].includes(status) ? 0 : 1, `${label} origin ${index}`);
      outcomes.push(response.status);
    }
    results.push({ label, statuses: outcomes });
  };
  const json = (label: string, media: string, value: unknown, status: number) => {
    const wire = JSON.stringify(value);
    return probe(label, `${rest.basePath}/contracts?label=hello+world`,
      { "content-type": media, "x-fixture": "fixture-42" }, wire, status, status === 200 ? wire : undefined);
  };
  await json("recursive tree with tuple and pattern property", "application/json", { id, child: { id }, "extra-1": true, items: ["a", 2, 3] }, 200);
  await json("recursive type failure", "application/json", { id, child: { id: "invalid" } }, 400);
  await json("pattern property type failure", "application/json", { id, "extra-1": 1 }, 400);
  await json("prefix and contains failure", "application/json", { id, items: [1, 0] }, 400);
  await json("normalized numeric equality", "application/json", { id, items: ["a", 2, 2] }, 400);
  await json("exact media schema", `${alternative.toUpperCase()}; charset=UTF-8`, "label-24", 200);
  await json("exact media takes priority over wildcard", alternative, "wildcard", 400);
  await json("media wildcard", "application/openapi+json", "wildcard", 200);
  await json("blocking response uses media schema", alternative, "label-24", 502);
  const shaped = `${rest.basePath}/contracts`;
  const requestHeaders = { "content-type": alternative, "x-fixture": "fixture-42" };
  await probe("query number diagnostics", `${shaped}?label=hello+world&count=1`,
    requestHeaders, '"label-24"', 400);
  await probe("duplicate decoded property diagnostics", `${shaped}?label=hello+world`,
    { ...requestHeaders, "content-type": "application/json" }, '{"child":{"id":1,"id":2}}', 400);
  await json("multiple diagnostics retain JSON member order", "application/json",
    { items: [1, 0], "extra-b": 1, child: { id: "invalid" } }, 400);
  await json("validation issue collection stops at its limit", "application/json",
    { id, items: Array.from({ length: 25 }, (_, index) => String(index)) }, 400);
  await probe("header pattern denial precedes the query denial", shaped,
    { ...requestHeaders, "x-fixture": "invalid" }, '"label-24"', 403, "header");
  await probe("first decoded query value determines admission", `${shaped}?label=bad&label=hello%20world`,
    requestHeaders, '"label-24"', 503, "query");
  await probe("query denial is distinguished from request validation", shaped, requestHeaders, '"label-24"', 503, "query");
  for (const coding of ["br", "zstd", "deflate"]) {
    await probe(`${coding} origin response is decoded and validated`, `${shaped}?label=hello+world&coding=${coding}`,
      requestHeaders, '"label-24"', 200, '"label-24"');
  }

  const traceId = "aabbccddeeff00112233445566778899";
  const shapedUrl = `${shape.basePath}/original/foo+bar?label=first&label=last&shaped=old&shaped=older&remove=1`;
  await probe("path, query and header templates", shapedUrl, { "x-fixture": "ok", traceparent: `00-${traceId}-0123456789abcdef-01` }, null, 200,
    JSON.stringify({ origin: `${shape.basePath}/shaped/foo%2Bbar`, values: ["foo+bar-last"], removed: false,
      header: `shape:POST:foo+bar:last:contract-shaping:${traceId}` }), "1:dev:/original/{id}:");
  await probe("denial templates run before operation resolution", shapedUrl, {}, null, 403,
    JSON.stringify({ last: [shape.basePath, ""] }), "contract-shaping");
  await probe("encoded path parameter is decoded then rewritten as one segment",
    shapedUrl.replace("foo+bar", "foo%20bar"), { "x-fixture": "ok", traceparent: `00-${traceId}-0123456789abcdef-01` }, null, 200,
    JSON.stringify({ origin: `${shape.basePath}/shaped/foo%20bar`, values: ["foo bar-last"], removed: false,
      header: `shape:POST:foo bar:last:contract-shaping:${traceId}` }), "1:dev:/original/{id}:");
  for (const label of ["cold", "cached"]) {
    await probe(`${label} introspection claims in templates`, `${identity.basePath}/claim`,
      { authorization: "Bearer user-fixture" }, null, 200, "|member|reader|4|");
  }
  assert.equal(tokenIntrospections, compareRust ? 2 : 1);

  for (const [index, root] of (compareRust ? ["http://bun.test", rustUrl] : ["http://bun.test"]).entries()) {
    const audit = `cache-hit-${index}`;
    const read = (probe: string, large = false, key = cached.key!, headers: Record<string, string> = {}) => {
      const req = new Request(`${root}${cached.basePath}/cached?probe=${probe}&api-key=${encodeURIComponent(key)}${large ? "&large=1" : ""}`,
        { headers });
      return index === 0 ? bun.fetchHttp(req, "127.0.0.1") : fetch(req);
    };
    for (const [sequence, [key, id, expectation]] of ([
      [cached.key!, cached.subscriptionId, "miss"], [second.primaryKey, second.id, "miss"],
      [cached.key!, cached.subscriptionId, "hit"], [secondary, second.id, "hit"],
    ] as const).entries()) {
      const currentTrace = String(sequence + 1).repeat(32);
      const response = await read(audit, false, key, { traceparent: `00-${currentTrace}-0123456789abcdef-01` });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-cache"), expectation);
      assert.equal(response.headers.get("x-observed-trace"), currentTrace);
      assert.equal(await response.text(), `${id}:ok`);
    }
    assert.equal(calls.get(audit), 2);
    const bypass: Record<string, string>[] = [{ authorization: "Bearer raw-fixture" },
      { cookie: "session=fixture" }, { range: "bytes=0-8" },
      { "if-none-match": "\"fixture\"" }, { "cache-control": "no-cache" }];
    for (const headers of bypass) {
      const response = await read(audit, false, cached.key!, headers);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-cache"), null);
      assert.equal(await response.text(), `${cached.subscriptionId}:ok`);
    }
    assert.equal(calls.get(audit), 7);
    for (const responseCase of ["cookie", "no-store", "private", "vary"]) {
      const probe = `cache-unstoreable-${index}-${responseCase}`;
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await read(probe, false, cached.key!, { "x-fixture-cache-response": responseCase });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("x-cache"), null);
        assert.equal(await response.text(), `${cached.subscriptionId}:ok`);
      }
      assert.equal(calls.get(probe), 2);
    }
    const large = `cache-oversized-${index}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await read(large, true);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-cache"), null);
      assert.equal(await response.text(), `${cached.subscriptionId}:${"x".repeat(80)}`);
    }
    assert.equal(calls.get(large), 2);
  }
  results.push({ label: "operation cache isolates subscribers, bypasses private requests and responses, and replays oversized bodies",
    exchangesPerGateway: 19 });

  const soapHeaders = { "content-type": "text/xml", soapaction: `"${operationNs}:Read"` };
  for (const suffix of ["", "?gzip=1"]) {
    await probe(suffix ? "gzip chunked SOAP response is transformed" : "chunked SOAP response is transformed",
      soapTransform.basePath + suffix, soapHeaders, xml("Request", "<m:code>3</m:code>", ' source="fixture"'),
      200, '{"code":"7","value":"ok"}');
  }
  const soapProbe = (label: string, body: string, status: number, attrs = ' source="fixture"') =>
    probe(label, soap.basePath, soapHeaders, xml("Request", body, attrs), status, status === 200 ? soapResponse : undefined);
  await soapProbe("XSD choice, unordered response and nillable field", '<m:code>3</m:code><m:optional xsi:nil="true"/>', 200);
  await soapProbe("XSD wildcard and second branch", "<m:external>domain</m:external><extra/><second/>", 200);
  await soapProbe("XSD numeric facet", "<m:code>10</m:code>", 400);
  await soapProbe("XSD required attribute", "<m:code>3</m:code>", 400, "");
  await soapProbe("XSD fixed attribute", "<m:code>3</m:code>", 400, ' source="different"');
  await soapProbe("XSD nil body", '<m:code>3</m:code><m:optional xsi:nil="true">present</m:optional>', 400);
  await soapProbe("XSD response facet", "<m:code>3</m:code>", 502);

  const summary = { gateways: compareRust ? ["bun", "rust"] : ["bun"], probes: results.length,
    verifiedExchanges: results.reduce((count, result) => count + (result.exchangesPerGateway ?? 1), 0) * (compareRust ? 2 : 1),
    fullySupportedRustRoutes: health?.fullySupportedRoutes, results };
  await Bun.write(report, JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary));
} finally {
  rust?.kill();
  await rust?.exited;
  bun.stop();
  origin.stop(true);
  control.stop();
  cp.close();
}
