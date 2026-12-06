import assert from "node:assert/strict";
import { makeCp, publishApi, serveCp } from "../../test/helpers.ts";
import { wsdl } from "./estate.ts";
import { envelope } from "./estate-soap-fixtures.ts";

const [binary, report] = process.argv.slice(2);
assert(binary && report, "usage: bun estate-rust-soap.ts RUST_BINARY REPORT");
const port = Number(process.env.APIM_SOAP_PROBE_PORT ?? 29932);
const gatewayUrl = `http://127.0.0.1:${port}`;
const ns11 = "http://schemas.xmlsoap.org/soap/envelope/";
const ns12 = "http://www.w3.org/2003/05/soap-envelope";
const media = "application/soap+xml";
const request = envelope("Request", 512).toString().replace(ns11, ns12);
const repeated = request.replace("</m:value>", "</m:value><m:value>second</m:value>");
const reply = envelope("Response", 512).toString().replace(ns11, ns12);
const cp = makeCp();
const plane = serveCp(cp);
let calls = 0;
const origin = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(incoming) {
    calls++;
    const body = await incoming.text();
    assert(body === request || body === repeated);
    return new Response(new URL(incoming.url).searchParams.has("bad") ? reply.replaceAll("m:value", "m:extra") : reply,
      { headers: { "content-type": media } });
  },
});
let gateway: ReturnType<typeof Bun.spawn> | undefined;
try {
  const api = await publishApi(cp, {
    kind: "soap", name: "rust-soap-twelve", backendUrl: origin.url.origin,
    spec: wsdl(1).replace("http://schemas.xmlsoap.org/wsdl/soap/", "http://schemas.xmlsoap.org/wsdl/soap12/")
      .replaceAll('<xsd:element name="value" type="xsd:string"/>',
        '<xsd:element name="value" type="xsd:string" maxOccurs="2"/>'),
    policy: { validate: { request: "blocking", response: "blocking" } },
    subscribe: false,
  });
  gateway = Bun.spawn([binary], { stderr: "inherit", stdout: "inherit", env: {
    ...process.env, DP_PORT: String(port), GATEWAY_CP_URL: plane.url, GATEWAY_TOKEN: cp.token,
    DP_NAME: "rust-soap-twelve-probe", POLL_INTERVAL_SEC: "1", TOKIO_WORKER_THREADS: "1",
  } });
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    const response = await fetch(gatewayUrl + "/readyz").catch(() => undefined);
    if (response?.ok && (await response.json()).fullySupportedRoutes === 1) {
      ready = true;
      break;
    }
    await Bun.sleep(125);
  }
  assert(ready, await (await fetch(gatewayUrl + "/healthz")).text());
  const call = (action: string, body = request, suffix = "") => fetch(gatewayUrl + api.basePath + suffix, {
    method: "POST",
    headers: { "content-type": `${media}; action="${action}"`, soapaction: '"unused"' },
    body,
  });
  const action = "urn:lab:enterprise:Read";
  const accepted = await call(action);
  assert.equal(accepted.status, 200);
  assert.equal(await accepted.text(), reply);
  const second = await call(action, repeated);
  assert.equal(second.status, 200);
  assert.equal(await second.text(), reply);
  for (const [result, status, code] of [
    [await call("wrong-action"), 400, "s:Sender"],
    [await call(action, request.replace(ns12, ns11)), 400, "s:Sender"],
    [await call(action, request.replaceAll("m:value", "m:extra")), 400, "s:Sender"],
    [await call(action, request, "?bad=1"), 502, "s:Receiver"],
  ] as const) {
    assert.equal(result.status, status);
    assert(result.headers.get("content-type")?.startsWith(media));
    const fault = await result.text();
    assert(fault.includes(ns12) && fault.includes(code));
    assert(fault.includes(`<apim:requestId>${result.headers.get("x-request-id")}</apim:requestId>`));
  }
  assert.equal(calls, 3);
  const result = JSON.stringify({ probes: 6, originCalls: calls, fullySupportedRoutes: 1 });
  await Bun.write(report, result + "\n");
  console.log(result);
} finally {
  gateway?.kill();
  await gateway?.exited;
  origin.stop(true);
  plane.stop();
  cp.close();
}
