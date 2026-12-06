import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { connectH2 } from "./estate-http2.ts";

const [action, manifest, output, extra, port, result] = process.argv.slice(2);
assert(action && manifest && output && extra);
const { json, streams } = JSON.parse(await readFile(manifest, "utf8"));
const payload = JSON.stringify({ id: 1, title: "issue", rows: Array.from({ length: 2048 }, (_, id) => ({ id, message: "x".repeat(224) })) });
const sha = (input: string) => createHash("sha256").update(input).digest("hex");

if (action === "render") {
  const [baseFile, snippetFile] = extra.split(",");
  assert(baseFile && snippetFile && /^[a-z0-9]+$/i.test(port ?? ""));
  assert(/^\/[a-z0-9/-]+$/.test(json[0].path), "unsafe location in fixture manifest");
  const settings = (await readFile(baseFile, "utf8")).replaceAll("\r\n", "\n");
  const snippet = (await readFile(snippetFile, "utf8")).replaceAll("\r\n", "\n");
  const primary = settings.match(/    server \{\n        listen 127\.0\.0\.1:19084;\n([\s\S]*?)\n    \}/)?.[1];
  assert(primary, "base ingress server did not match");
  const location = primary.match(/        location \/ \{\n([\s\S]*?)\n        \}/);
  assert(location?.[1], "base ingress location did not match");
  const common = primary.replace(location[0], "").replace("client_max_body_size 0;", "client_max_body_size 48m;")
    .replace(/^\s*include \/etc\/nginx\/estate-replay\.d\/\*\.conf;$/m, "");
  const path = json[0].path + "/write";
  const log = "log_format replay '$http_x_lab_audit $http_x_request_id $status $upstream_status $upstream_addr';";
  const servers = [19089, 19090, 19091].map(listener => {
    const upstream = `forced_${listener}_${port}`;
    const peers = [19181, 19184, 19186, 19188, 19182, 19185, 19187, 19189].map((p, index) =>
      `server 127.0.0.1:${p} max_fails=1 fail_timeout=60s${index >= 4 ? " backup" : ""};`).join("\n");
    const ordinary = location[1]!.replace("http://gateways", `http://${upstream}`);
    const replay = snippet.replaceAll("@UPSTREAM@", upstream).replaceAll("@PATH@", path);
    return `upstream ${upstream} { zone ${upstream} 64k; keepalive 128; ${peers} }
      server {
        listen 127.0.0.1:${listener};
        access_log /tmp/apim-replay-access.log replay buffer=32k flush=1s;
        ${common}
        location / { ${ordinary} }
        ${listener === 19090 ? `location = ${path} { ${replay} }` : ""}
      }`;
  });
  const closing = settings.lastIndexOf("}");
  assert(closing > 0);
  await writeFile(output, settings.slice(0, closing) + log + "\n" + servers.join("\n") + "\n}\n");
} else if (action === "hold") {
  assert(port && result);
  const ca = process.env.APIM_INGRESS_HTTP2_CA;
  const origin = `${ca ? "https" : "http"}://127.0.0.1:${port}`;
  const h2 = ca ? await connectH2(origin, await readFile(ca, "utf8"), 1) : undefined;
  const stream = port === "19091";
  const id = crypto.randomUUID().replaceAll("-", "");
  const cohort = `hold-${id}`;
  const path = stream ? streams[0].path + "/events?lab-hold=1" : json[0].path + "/write?result=bulk&lab-hold=1";
  const headers = { "x-lab-audit": cohort, "x-request-id": id, "idempotency-key": id, "content-type": "application/json" };
  const fetchResponse = () => (h2?.request ?? fetch)(origin + path, { method: stream ? "GET" : "POST", headers,
    body: stream ? undefined : payload, signal: AbortSignal.timeout(10_000) });
  const bunDb = process.versions.bun ? await import("bun:sqlite") : undefined;
  const nodeDb = process.versions.bun ? undefined : await import("node:sqlite");
  type Receipt = { attempts: number; transport: string };
  const query = "SELECT attempts, transport FROM exchanges WHERE cohort=? AND id=?";
  const audit = process.versions.bun
    ? (() => {
        const db = new bunDb!.Database(extra, { readonly: true });
        db.exec("PRAGMA busy_timeout=1000");
        return db.query<Receipt, [string, string]>(query);
      })()
    : (() => {
        const db = new nodeDb!.DatabaseSync(extra, { readOnly: true });
        db.exec("PRAGMA busy_timeout=1000");
        const statement = db.prepare(query);
        return { get: (auditCohort: string, auditId: string) => statement.get(auditCohort, auditId) as Receipt | undefined };
      })();
  const began = performance.now();
  const responsePromise = fetchResponse();
  let response: Response | undefined;
  let first = "";
  let replayedBody = false;
  let streamError: string | undefined;
  if (stream) {
    response = await responsePromise;
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const firstChunk = await reader.read();
    first = Buffer.from(firstChunk.value ?? []).toString();
    assert.equal(first, "data: first\n\n");
    await writeFile(result, cohort);
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        replayedBody ||= Buffer.from(next.value).includes("data: last");
      }
    } catch (error) { streamError = String(error); }
  } else {
    const deadline = Date.now() + 7000;
    while (!audit.get(cohort, id) && Date.now() < deadline) await sleep(10);
    assert.equal(audit.get(cohort, id)?.attempts, 1, "origin did not record the first attempt");
    await writeFile(result, cohort);
  }
  response ??= await responsePromise;
  const verified = stream ? replayedBody : response.ok
    && response.headers.get("x-request-id") === id
    && response.headers.get("x-lab-request-sha256") === sha(payload)
    && sha(await response.text()) === sha(payload);
  await response.body?.cancel().catch(() => undefined);
  const evidence = { id, cohort, port: Number(port), status: response.status, verified, durationMs: performance.now() - began,
    first, streamError, origin: audit.get(cohort, id) };
  await writeFile(output, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  h2?.close();
} else if (action === "guard") {
  const ca = process.env.APIM_INGRESS_HTTP2_CA;
  const origin = `${ca ? "https" : "http"}://127.0.0.1:19090`;
  const h2 = ca ? await connectH2(origin, await readFile(ca, "utf8"), 1) : undefined;
  const base = `${origin}${json[0].path}/write?result=bulk`;
  const id = crypto.randomUUID().replaceAll("-", "");
  const cohort = `guard-${id}`;
  const submit = async (content: string | undefined, key?: string, method = "POST", url = base) => {
    const res = await (h2?.request ?? fetch)(url, { method, body: content, signal: AbortSignal.timeout(5000), headers:
      { "x-lab-audit": cohort, "x-request-id": id, "content-type": "application/json", ...(key && { "idempotency-key": key }) } });
    await res.arrayBuffer();
    return res.status;
  };
  const observed = { wrongMethod: await submit(undefined, id, "GET"),
    nonCanonicalPath: await submit(payload, id, "POST", base.replace("/write?", "/%77rite?")),
    missingKey: await submit(payload), invalidKey: await submit(payload, "invalid"),
    oversized: await submit("x".repeat(1024 * 1024 + 1), id), original: await submit(payload, id),
    payloadConflict: await submit(payload.replace('"id":1', '"id":2'), id) };
  assert.deepEqual(observed, { wrongMethod: 405, nonCanonicalPath: 400,
    missingKey: 400, invalidKey: 400, oversized: 413, original: 200, payloadConflict: 409 });
  await writeFile(output, JSON.stringify(observed, null, 2));
  console.log(JSON.stringify(observed));
  h2?.close();
} else throw new Error("expected render, hold, or guard");
