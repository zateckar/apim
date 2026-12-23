import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { pemBlocks, parseCertificate, MAX_CERTIFICATE_PEM_BYTES } from "../control-plane/src/certificates.ts";
import { withoutSecrets } from "../control-plane/src/projection-read.ts";
import { runInactivityMail } from "../control-plane/src/inactivity-mail.ts";
import { emitIntegration } from "../control-plane/src/integrations.ts";
import { UptimeMonitor } from "../control-plane/src/uptime.ts";
import { decodeRecordSet, FrameSplitter, oauthToken, WireClient } from "../control-plane/src/kafka-wire.ts";
import { runOperations } from "../control-plane/src/operations.ts";
import { TelemetryAggregator } from "../control-plane/src/telemetry.ts";
import { normalizeSpec } from "../control-plane/src/normalize.ts";
import { diffModels } from "../shared/diff.ts";
import { lintPattern, validateUnit } from "../shared/policy.ts";
import type { ApiModel } from "../shared/types.ts";
import { SchemaCompiler, SchemaUnsupported } from "../shared/jsonschema.ts";
import { MAX_REF_CHAIN } from "../shared/schema-bounds.ts";
import type { GatewayConfig } from "../shared/config-doc.ts";
import { compileXsdSet, xsdPatternToJs, XSD_NS } from "../shared/xsd.ts";
import { matchingDenyRule } from "../control-plane/src/egress.ts";
import { parseDocument } from "../shared/xml.ts";
import { existsSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { backupHealth, startBackups } from "../control-plane/src/backup-schedule.ts";
import { sweepScratch } from "../control-plane/src/recovery.ts";
import { newId } from "../control-plane/src/db.ts";
import { enqueueArtifactBackfill } from "../control-plane/src/jobs.ts";
import { emptyTotals, fold, summarise } from "../control-plane/src/metric-totals.ts";
import { trustedFetch } from "../control-plane/src/trust-store.ts";
import { decodeJwt } from "../shared/jwt.ts";
import { ipv4ToInt, ipv6ToBytes, mappedIpv4 } from "../shared/net.ts";
import { inDoubleQuotes, shellWord } from "../shared/shell.ts";
import { generateCertificate } from "./x509.ts";
import { MINI_SPEC, makeCp, ORIGIN, poll, prepareEnvironment, promote, publishApi, startBackend, type TestCp } from "./helpers.ts";

/**
 * The control plane's half of the review of 2026-12-23, one block per finding. Each test fails on the
 * code as it was before that review.
 */

let cp: TestCp;
let backend: ReturnType<typeof startBackend>;
beforeEach(() => {
  cp = makeCp();
  backend = startBackend();
});
afterEach(() => {
  cp.close();
  backend.stop();
});

const xsd = (body: string) =>
  compileXsdSet([parseDocument(`<xs:schema xmlns:xs="${XSD_NS}">${body}</xs:schema>`)]);

describe("§H2, §H3: a definition cannot cost more than it looks like", () => {
  test("an XSD pattern that backtracks is refused, and an ordinary one is not", () => {
    const pattern = (value: string) =>
      xsd(`<xs:simpleType name="t"><xs:restriction base="xs:string"><xs:pattern value="${value}"/></xs:restriction></xs:simpleType>`);
    expect(() => pattern("([a-z]+)+X")).toThrow("pattern is not supported");
    expect(() => pattern("[A-Z]{2}-\\d{4}")).not.toThrow();
  });

  test("XSD groups that double are refused before they are written out", () => {
    const levels = 30;
    const groups = Array.from({ length: levels }, (_, i) =>
      `<xs:group name="g${i}"><xs:sequence>${
        i + 1 === levels ? '<xs:element name="e" type="xs:string"/>' : `<xs:group ref="g${i + 1}"/><xs:group ref="g${i + 1}"/>`
      }</xs:sequence></xs:group>`).join("");
    const started = performance.now();
    expect(() => xsd(`${groups}<xs:element name="r"><xs:complexType><xs:group ref="g0"/></xs:complexType></xs:element>`))
      .toThrow("expands to more than");
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  const compile = (schemas: Record<string, unknown>) =>
    new SchemaCompiler({ dialect: "2020-12", components: { d: schemas } }).hoist({ $ref: "#/d/s0" }, "body");

  test("JSON references that double are refused", () => {
    const schemas: Record<string, unknown> = { s18: { type: "string" } };
    for (let i = 0; i < 18; i++) schemas[`s${i}`] = { properties: { a: { $ref: `#/d/s${i + 1}` }, b: { $ref: `#/d/s${i + 1}` } } };
    expect(() => compile(schemas)).toThrow(SchemaUnsupported);
    expect(() => compile(schemas)).toThrow("expands it to more than");
  });

  test("a schema that contains itself is still legal", () => {
    expect(() =>
      compile({ s0: { type: "object", properties: { left: { $ref: "#/d/s0" }, right: { $ref: "#/d/s0" } } } }),
    ).not.toThrow();
  });

  test("a schema nested deeper than the gateway reads, or a chain of references without end, is refused", () => {
    let deep: unknown = { type: "string" };
    for (let i = 0; i < 60; i++) deep = { properties: { a: deep } };
    expect(() => compile({ s0: deep })).toThrow("deeper than a gateway reads");
    const chain: Record<string, unknown> = { [`s${MAX_REF_CHAIN + 5}`]: {} };
    for (let i = 0; i < MAX_REF_CHAIN + 5; i++) chain[`s${i}`] = { $ref: `#/d/s${i + 1}` };
    expect(() => compile(chain)).toThrow("references lead on");
  });
});

describe("§H4, §M4: an operation that has not been applied", () => {
  async function pendingConfigure() {
    const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false, policy: { timeoutMs: 30_000 } });
    const editor = await cp.call("GET", `/api/resources/${api.resourceId}/editor?environment=dev`, { cookie: api.pavel });
    const response = await cp.call("POST", `/api/resources/${api.resourceId}/configure?environment=dev`, {
      cookie: api.pavel,
      headers: { "idempotency-key": "first", "if-match": editor.headers.get("etag") ?? "*" },
      body: { environment: "dev", policy: { timeoutMs: 29_000 } },
    });
    const operation = (await response.json()) as { id: string; detail?: string };
    if (response.status !== 202) throw new Error(`${response.status} ${operation.detail}`);
    return { api, operation };
  }
  const setTimeoutUnit = (api: { resourceId: string; pavel: string }, value: number) =>
    cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/timeoutMs?environment=dev`, { cookie: api.pavel, body: { value } });
  const stored = (id: string) =>
    cp.app.db.query<{ v: string }, [string]>("SELECT value_json AS v FROM policy_entry WHERE resource_id=? AND environment='dev' AND unit_key='timeoutMs'").get(id)?.v;

  test("holds back a part edit it would undo, and says so", async () => {
    const { api, operation } = await pendingConfigure();
    const refused = await setTimeoutUnit(api, 5_000);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "operation_pending", operationId: operation.id });
    for (const [method, path, body] of [
      ["DELETE", "policy/units/timeoutMs?environment=dev", undefined],
      ["PUT", "binding", { environment: "dev", urls: [backend.url] }],
      ["PUT", "routes", { environment: "dev", host: "*", basePath: api.basePath }],
    ] as const) {
      const response = await cp.call(method, `/api/resources/${api.resourceId}/${path}`, { cookie: api.pavel, body });
      expect([path, response.status]).toEqual([path, 409]);
    }
    runOperations(cp.app);
    expect(stored(api.resourceId)).toBe("29000");
    // Applied, whatever the fleet says about it: the edit no longer races the copy.
    expect((await setTimeoutUnit(api, 5_000)).status).toBe(200);
    runOperations(cp.app);
    expect(stored(api.resourceId)).toBe("5000");
  });

  test("can be cancelled by its owner, once, and only before it is applied", async () => {
    const { api, operation } = await pendingConfigure();
    cp.app.db.run("UPDATE operation SET state='blocked', attempts=9 WHERE id=?", [operation.id]);
    const cancel = (cookie: string) => cp.call("POST", `/api/operations/${operation.id}/cancel`, { cookie });
    expect((await cancel(api.clara)).status).toBe(403);
    const done = await cancel(api.pavel);
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ state: "superseded", cancelled: [operation.id] });
    expect((await cancel(api.pavel)).status).toBe(409);
    runOperations(cp.app);
    expect(stored(api.resourceId)).toBe("30000");
    expect((await setTimeoutUnit(api, 5_000)).status).toBe(200);
  });

  test("takes the promotion captured from it along, and leaves an applied one alone", async () => {
    const { api, operation } = await pendingConfigure();
    cp.app.db.run(
      `INSERT INTO operation (id, application_id, actor, kind, resource_id, environment, state, input_json, attempts, created_at, updated_at, idempotency_key)
       SELECT 'op_child', application_id, actor, 'promote', resource_id, 'test', 'queued', json_object('sourceOperationId', id), 0, created_at, updated_at, 'child'
         FROM operation WHERE id=?`,
      [operation.id],
    );
    const done = await cp.call("POST", `/api/operations/${operation.id}/cancel`, { cookie: api.pavel });
    expect((await done.json()).cancelled).toEqual([operation.id, "op_child"]);
    cp.app.db.run("UPDATE operation SET state='waiting-for-gateways' WHERE id=?", [operation.id]);
    expect((await cp.call("POST", `/api/operations/${operation.id}/cancel`, { cookie: api.pavel })).status).toBe(409);
  });
});

describe("round 2: what a pending change carries", () => {
  const command = (id: string, cookie: string, action: string, key: string, body: Record<string, unknown>) =>
    cp.call("GET", `/api/resources/${id}/editor?environment=${body.environment}`, { cookie }).then((editor) =>
      cp.call("POST", `/api/resources/${id}/${action}?environment=${body.environment}`, {
        cookie, headers: { "idempotency-key": key, "if-match": editor.headers.get("etag") ?? "*" }, body,
      }));

  test("§F1: cancelling it cancels what was built on it, in its stage and the next", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false, policy: { timeoutMs: 30_000 } });
    const ids: string[] = [];
    for (const [action, body] of [
      ["promote", { environment: "test", backendUrl: backend.url }],
      ["configure", { environment: "test", policy: { timeoutMs: 29_000 } }],
      ["promote", { environment: "prod", backendUrl: backend.url }],
    ] as const) {
      const response = await command(api.resourceId, api.pavel, action, `k${ids.length}`, body);
      expect([action, response.status]).toEqual([action, 202]);
      ids.push(((await response.json()) as { id: string }).id);
    }
    const done = await cp.call("POST", `/api/operations/${ids[0]}/cancel`, { cookie: api.pavel });
    expect(((await done.json()) as { cancelled: string[] }).cancelled.sort()).toEqual([...ids].sort());
    runOperations(cp.app);
    const live = cp.app.db.query("SELECT environment FROM release WHERE resource_id=? AND state='converged'").all(api.resourceId);
    expect(live).toEqual([{ environment: "dev" }]);
  });

  test("§F2, §F3: a copied policy and a release are refused while it would undo them", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false, policy: { timeoutMs: 30_000 } });
    await prepareEnvironment(cp, api.pavel, api.resourceId, "test", api.basePath, backend.url);
    expect((await promote(cp, api.pavel, api.resourceId, "test")).status).toBe(202);
    const held = await command(api.resourceId, api.pavel, "configure", "held", { environment: "test", policy: { timeoutMs: 29_000 } });
    const { id } = (await held.json()) as { id: string };
    cp.app.db.run("UPDATE operation SET state='retrying', next_attempt_at='2099-01-01T00:00:00.000Z' WHERE id=?", [id]);
    for (const [path, body] of [
      ["policy/copy-from", { fromEnvironment: "dev", environment: "test", units: ["timeoutMs"] }],
      ["releases?dryRun=1", { environment: "test" }],
      ["releases", { environment: "test" }],
    ] as const) {
      const response = await cp.call("POST", `/api/resources/${api.resourceId}/${path}`, { cookie: api.pavel, body });
      expect([path, response.status, ((await response.json()) as { operationId?: string }).operationId]).toEqual([path, 409, id]);
    }
  });
});

describe("round 2: a TLS exception for one backend", () => {
  test("is not applied to the others in its pool", async () => {
    const [a, b] = ["https://127.0.0.1:8443", "https://127.0.0.1:9443"];
    const api = await publishApi(cp, { backendUrl: a, subscribe: false });
    cp.app.db.run("UPDATE binding SET backend_json=? WHERE resource_id=? AND environment='dev'", [JSON.stringify({ pool: [{ url: a }, { url: b }] }), api.resourceId]);
    const except = (id: string, url: string | null, mode: string) => cp.app.db.run(
      `INSERT INTO tls_exception (id, resource_id, environment, backend_url, mode, reason, created_by, created_at, expires_at)
       VALUES (?, ?, 'dev', ?, ?, 'a reason for the test', 'pavel', ?, ?)`,
      [id, api.resourceId, url, mode, new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString()]);
    const served = async () => (await poll(cp)).config!.routes.find((r) => r.resourceId === api.resourceId)!.backend;
    except("tlsx_a", a, "insecure");
    let backend = await served();
    expect(backend.tls).toEqual({ mode: "verify" });
    expect(backend.pool.map((entry) => entry.tls?.mode)).toEqual(["insecure", undefined]);
    except("tlsx_all", null, "skip-hostname");
    backend = await served();
    expect(backend.tls.mode).toBe("skip-hostname");
    expect(backend.pool.map((entry) => entry.tls?.mode)).toEqual(["insecure", undefined]);
  });
});

describe("round 2: the smaller findings", () => {
  test("warnings a switched-off policy keeps back do not hold up a suspension notice", async () => {
    const { app } = cp;
    app.config.inactivityMail = { url: "https://mail.example.test", token: "t" };
    app.config.inactivity = { ...app.config.inactivity, enabled: false };
    app.db.run("UPDATE principal SET email=id||'@example.test'");
    const queue = (name: string, kind: string, at: string, suspended: number | null) => {
      const id = emitIntegration(app, "application_orders", "email", kind, name, { subject: name, body: "b", id: name, kind: "api", graceDays: null });
      app.db.run("UPDATE integration_event SET created_at=? WHERE id=?", [at, id]);
      app.db.run("INSERT INTO usage_activity(kind,id,notice_id,warned,suspended) VALUES('api',?,?,1,?)", [name, id, suspended]);
    };
    for (let i = 0; i < 50; i++) queue(`warning ${i}`, "inactivity.warning", "2026-01-01T00:00:00.000Z", null);
    queue("suspended", "inactivity.suspended", "2026-06-01T00:00:00.000Z", 1);
    const sent: string[] = [];
    await runInactivityMail(app, async (_url, options) => {
      sent.push(JSON.parse(String(options.body)).subject);
      return new Response(null, { status: 202 });
    });
    expect(sent).toEqual(["suspended"]);
  });

  test("a list of applications is not one application", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false });
    const response = await cp.call("POST", "/api/products", {
      cookie: api.pavel, body: { applicationId: ["app_it_solution", "app_other"], name: "two owners" },
    });
    expect(response.status).toBe(400);
  });

  test("an API's texts are text", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false });
    const patch = (body: unknown) => cp.call("PATCH", `/api/resources/${api.resourceId}`, { cookie: api.pavel, headers: { "if-match": "*" }, body });
    for (const body of [{ icon: { a: 1 } }, { icon: 5 }, { icon: "x".repeat(33) }, { summary: 5 }]) {
      expect((await patch(body)).status).toBe(400);
    }
  });

  test("a gateway registered after the start is probed on its own timer, and a removed one is not", () => {
    const monitor = new UptimeMonitor(cp.app);
    monitor.start();
    try {
      cp.app.db.run("INSERT INTO target (id, environment, name, adapter) SELECT 'tgt_late', environment, 'late', adapter FROM target WHERE environment='dev' LIMIT 1");
      monitor.syncTimers();
      expect(monitor.timed).toContain("fleet:dev:late");
      cp.app.db.run("DELETE FROM target WHERE id='tgt_late'");
      monitor.syncTimers();
      expect(monitor.timed).not.toContain("fleet:dev:late");
    } finally {
      monitor.stop();
    }
  });

  test("the identity provider's redirect is not followed with the client's secret", async () => {
    let followed = false;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
      if (new URL(req.url).pathname === "/next") { followed = true; return Response.json({ access_token: "t" }); }
      return new Response(null, { status: 307, headers: { location: "/next" } });
    } });
    try {
      await expect(oauthToken(`http://127.0.0.1:${server.port}/token`, "id", "secret", { deadline: Date.now() + 5_000 })).rejects.toThrow("307");
      expect(followed).toBe(false);
    } finally {
      server.stop(true);
    }
  });
});

describe("§H5: a session's id does not open it", () => {
  test("what the lists return cannot be used as a cookie, and still revokes", async () => {
    const clara = await cp.login("clara");
    const alice = await cp.login("alice");
    const listed = (await (await cp.call("GET", "/api/my/sessions", { cookie: clara })).json()).items as { id: string }[];
    const seen = JSON.stringify(await (await cp.call("GET", "/api/users/clara", { cookie: alice })).json());
    const token = clara.split("=")[1]!;
    expect(seen).toContain(listed[0]!.id);
    expect(seen).not.toContain(token);
    expect(JSON.stringify(cp.app.db.query("SELECT * FROM session").all())).not.toContain(token);
    expect((await cp.call("GET", "/api/my/sessions", { cookie: `apim_session=${listed[0]!.id}` })).status).toBe(401);

    const other = await cp.login("clara");
    const others = (await (await cp.call("GET", "/api/my/sessions", { cookie: clara })).json()).items as { id: string; current: boolean }[];
    const target = others.find((session) => !session.current)!;
    expect((await cp.call("DELETE", `/api/my/sessions/${target.id}`, { cookie: clara })).status).toBe(200);
    expect((await cp.call("GET", "/api/my/sessions", { cookie: other })).status).toBe(401);
  });
});

describe("§H6: a certificate field is read once", () => {
  test("a megabyte of headers with no end takes no time", () => {
    const hostile = "-----BEGIN CERTIFICATE-----\n".repeat(37_000);
    const started = performance.now();
    expect(pemBlocks(hostile, "CERTIFICATE")).toEqual([]);
    expect(performance.now() - started).toBeLessThan(200);
    expect(() => parseCertificate({ certPem: hostile, keyPem: "" })).toThrow(`larger than ${MAX_CERTIFICATE_PEM_BYTES}`);
  });
  test("blocks are found in order, between other text and other labels", () => {
    const block = (label: string, body: string) => `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`;
    const file = `Bag\n${block("CERTIFICATE", "a")}\n${block("PRIVATE KEY", "k")}\ntext ${block("CERTIFICATE", "b")}`;
    expect(pemBlocks(file, "CERTIFICATE")).toEqual([block("CERTIFICATE", "a"), block("CERTIFICATE", "b")]);
  });
});

describe("§M1: the configuration preview", () => {
  test("names every reference and shows no secret", () => {
    const shown = withoutSecrets({
      digest: "sha256:x",
      references: {
        issuers: { a: { issuer: "https://idp", algorithms: ["RS256"], introspectionCredential: "S1" }, b: { issuer: "https://b", algorithms: [] } },
        tokenProviders: { t: { tokenUrl: "https://t", grant: "client_credentials", credential: "S2" } },
        hmacSchemes: { h: { appId: "id", appKey: "S3" } },
        secretHashes: { c: "S4" },
        secrets: { d: "S5" },
      },
    } as unknown as GatewayConfig);
    expect(JSON.stringify(shown)).not.toMatch(/"S[1-5]"/);
    expect(shown).toMatchObject({
      digest: "sha256:x",
      references: { issuers: { b: { issuer: "https://b" } }, hmacSchemes: { h: { appId: "id" } }, secrets: { d: "(hidden)" } },
    });
  });
});

describe("§M2, §M5: malformed requests are the caller's mistake", () => {
  test("a stray percent sign is a 400 in the path and ignored in a cookie", async () => {
    const alice = await cp.login("alice");
    expect((await cp.call("GET", "/api/users/%E0%A4%A", { cookie: alice })).status).toBe(400);
    expect((await cp.call("GET", "/healthz", { cookie: "other=%zz" })).status).toBe(200);
    expect((await cp.call("GET", "/api/users", { cookie: `other=%zz; ${alice}` })).status).toBe(200);
  });

  test("an unexpected error is not described to the caller", async () => {
    const alice = await cp.login("alice");
    cp.app.db.exec("DROP TABLE egress_deny_rule");
    const response = await cp.call("GET", "/api/trust/deny-rules", { cookie: alice });
    expect(response.status).toBe(500);
    const body = (await response.json()) as { detail: string; requestId: string };
    expect(body.detail).not.toContain("egress_deny_rule");
    expect(body.detail).toContain(body.requestId);
  });

  test("a poll that declares no length is cut off at the limit", async () => {
    let sent = 0;
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    const limit = cp.app.config.maxReportBytes;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.length;
        if (sent > limit * 20) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const { dispatch } = await import("../control-plane/src/router.ts");
    const response = await dispatch(
      cp.app,
      cp.router,
      new Request(`${ORIGIN}/api/gateway/poll`, { method: "POST", headers: { authorization: `Bearer ${cp.token}` }, body }),
    );
    expect(response.status).toBe(413);
    expect(sent).toBeLessThan(limit * 2);
  });
});

describe("§M3: a broker's malformed answer", () => {
  test("lengths that would move a reader backwards are refused, not looped over", () => {
    expect(() => new FrameSplitter().push(Buffer.from([0xff, 0xff, 0xff, 0xff]))).toThrow();
    // A batch whose length is -12 would be read again from its own first byte, for ever.
    const batch = Buffer.alloc(24);
    batch.writeInt32BE(-12, 8);
    expect(() => decodeRecordSet(0, batch)).toThrow("negative length");
  });

  test("a frame too short to name its request fails that request, not the process", async () => {
    const ca = generateCertificate({ cn: "broker CA", ca: true });
    const { certPem, keyPem } = generateCertificate({ cn: "broker", ipAddresses: ["127.0.0.1"], issuer: ca });
    const broker = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: certPem, key: keyPem },
      socket: { data: (socket) => void socket.write(Buffer.from([0, 0, 0, 2, 1, 2])) },
    });
    try {
      const client = new WireClient({
        host: "127.0.0.1", port: broker.port, ca: ca.certPem, auth: { kind: "oauth", token: "t" }, deadline: Date.now() + 5_000,
      });
      await expect(client.metadata("orders")).rejects.toThrow("ended early");
      client.close();
    } finally {
      broker.stop(true);
    }
  });
});

describe("§M8: telemetry is acknowledged when it is stored", () => {
  test("including a window from hours ago, so a gateway that was cut off can let go of it", () => {
    const telemetry = new TelemetryAggregator(cp.app.db, 16);
    const windowStart = "2026-01-01T00:00:00.000Z";
    const report = {
      droppedSeries: 0,
      droppedWindows: 0,
      windows: [{ windowStart, series: [{
        resourceId: "r", subscriptionId: "", outcome: "ok" as const, status: 200, count: 2, durationMsSum: 1, durationMsMax: 1,
        bytesIn: 0, bytesOut: 0, buckets: [], gatewayBuckets: [], backendMsSum: 0, backendCount: 0,
      }] }],
    };
    const instance = cp.app.db.query<{ id: string }, []>("SELECT id FROM gateway_instance LIMIT 1").get()!.id;
    expect(telemetry.accept("dev", instance, "run", report)).toEqual([]);
    telemetry.flushNow();
    expect(telemetry.accept("dev", instance, "run", report)).toEqual([windowStart]);

    // The gateway cut that report down, and sends the rest of the same minute now.
    const rest = structuredClone(report);
    rest.windows[0]!.series[0]!.status = 503;
    expect(telemetry.accept("dev", instance, "run", rest)).toEqual([]);
    // The two together, half of which was stored before.
    rest.windows[0]!.series.push(report.windows[0]!.series[0]!);
    telemetry.flushNow();
    expect(telemetry.accept("dev", instance, "run", rest)).toEqual([]);
    telemetry.flushNow();
    expect(telemetry.accept("dev", instance, "run", rest)).toEqual([windowStart]);
  });
});

describe("the smaller findings", () => {
  test("a playground path parameter cannot leave the API, nor its headers claim an address", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false, spec: MINI_SPEC });
    const { composeCall } = await import("../control-plane/src/playground.ts");
    const { userFor } = await import("../control-plane/src/principals.ts");
    const user = userFor(cp.app.db, "pavel")!;
    const compose = (petId: string) =>
      composeCall(cp.app, user, {
        resourceId: api.resourceId,
        environment: "dev",
        operationId: "getPet",
        pathParams: { petId },
        headers: [{ name: "X-Forwarded-For", value: "10.0.0.1" }, { name: "X-Real", value: "1" }],
      } as never);
    expect(() => compose("..")).toThrow('path segment "." or ".."');
    const call = compose("a/../b");
    expect(call.url).toContain("/pet/a%2F..%2Fb");
    expect(call.droppedHeaders).toEqual(["X-Forwarded-For"]);
  });

  test("a withdrawn request leaves the publisher nothing to decide", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false });
    const created = await cp.call("POST", "/api/subscriptions", {
      cookie: api.clara,
      body: { productId: api.productId, applicationId: "application_orders", environment: "dev", purpose: "a test consumer" },
    });
    const { id, state } = (await created.json()) as { id: string; state: string };
    expect(state).toBe("pending");
    expect((await cp.call("DELETE", `/api/subscriptions/${id}`, { cookie: api.clara })).status).toBe(200);
    expect(cp.app.db.query("SELECT state FROM integration_event WHERE subject=? AND integration='skonet'").get(id)).toEqual({ state: "cancelled" });
  });
});

describe("round 3: a reference stands for what it names", () => {
  const normalized = (paths: unknown, extra: Record<string, unknown> = {}, v2 = false) =>
    normalizeSpec(JSON.stringify({ ...(v2 ? { swagger: "2.0" } : { openapi: "3.0.3" }), info: { title: "t", version: "1" }, paths, ...extra }))
      .model.operations[0]!;

  test("a shared parameter, body, response, header and path item are read like written ones", () => {
    const Limit = { name: "limit", in: "query", required: true, schema: { type: "integer" } };
    const Body = { required: true, content: { "application/json": { schema: { type: "object" } } } };
    const Trace = { required: true, schema: { type: "string" } };
    const direct = { get: { operationId: "a", parameters: [Limit], requestBody: Body, responses: { "200": { description: "ok", headers: { "x-trace": Trace } } } } };
    const ref = (kind: string, name: string) => ({ $ref: `#/components/${kind}/${name}` });
    const referenced = normalized({ "/x": ref("pathItems", "X") }, {
      components: {
        parameters: { Limit: ref("parameters", "Real"), Real: Limit },
        requestBodies: { Body },
        headers: { Trace },
        responses: { Ok: { description: "ok", headers: { "x-trace": ref("headers", "Trace") } } },
        pathItems: { X: { get: { operationId: "a", parameters: [ref("parameters", "Limit")], requestBody: ref("requestBodies", "Body"), responses: { "200": ref("responses", "Ok") } } } },
      },
    });
    expect(referenced).toEqual(normalized({ "/x": direct }));
    expect(referenced.requestBody).toEqual({ required: true, content: { "application/json": { type: "object" } } });
  });

  test("one that leads back to itself is refused", () => {
    expect(() => normalized({ "/x": { get: { parameters: [{ $ref: "#/parameters/A" }] } } }, { parameters: { A: { $ref: "#/parameters/A" } } }, true))
      .toThrow("leads back to itself");
  });

  test("an operation's own parameter and media types replace the shared ones", () => {
    const op = normalized({ "/x": {
      parameters: [{ name: "q", in: "query", required: true, type: "string" }, { name: "b", in: "body", schema: { type: "string" } }],
      post: { consumes: ["application/xml"], parameters: [{ name: "q", in: "query", type: "integer" }, { name: "mine", in: "body", schema: { type: "object" } }] },
    } }, { consumes: ["application/json"] }, true);
    expect(op.parameters.map((p) => [p.name, p.required])).toEqual([["q", false], ["mine", false]]);
    expect(op.requestBody!.content).toEqual({ "application/xml": { type: "object" } });
  });

  test("two operations cannot share an id", () => {
    expect(() => normalized({ "/x": { get: { operationId: "a" }, post: { operationId: "a" } } })).toThrow('the same operationId "a"');
  });
});

test("round 3: a pattern the gateway could not run is refused when it is written", () => {
  const runs = (count: number) => `^${[..."abcdefghijkl"].slice(0, count).map((c) => `${c}{1,1000}`).join("")}$`;
  expect(lintPattern(runs(6)).join()).toContain("add up to more than");
  expect(lintPattern(`^(?:${"[a-f0-9]".repeat(12)}){1,1000}$`).join()).toContain("add up to more than");
  for (const fine of [runs(4), "^[A-Z]{2}\\p{L}{1,40}(?:-\\d\\d){0,3}$", "^(?:cat|dog)$", "^\\u{1F600}?x*$", "[{]3,4}"]) {
    expect(lintPattern(fine)).toEqual([]);
  }
});

describe("round 3: the diff sees through aliases and allOf", () => {
  const details = (was: unknown, now: unknown, components: Record<string, unknown> = {}, nowComponents = components) => {
    const model = (schema: unknown, schemas: unknown) => ({
      title: "t", version: "1", servers: [], components: { components: { schemas } },
      operations: [{ operationId: "a", method: "GET", path: "/a", parameters: [], responses: { "200": { content: { "application/json": schema } } } }],
    }) as unknown as ApiModel;
    return diffModels(model(was, components), model(now, nowComponents)).operations[0]?.details?.map((d) => `${d.path} ${d.now}`) ?? [];
  };
  const both = { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } };
  const one = { type: "object", properties: { id: { type: "string" } } };
  const A = { $ref: "#/components/schemas/A" };

  test("a property removed behind an alias of an alias", () => {
    const schemas = (B: unknown) => ({ A: { $ref: "#/components/schemas/B" }, B });
    expect(details(A, A, schemas(both), schemas(one))).toEqual(["200/properties/name gone"]);
  });
  test("a property removed from an allOf member, and none when it only moved", () => {
    expect(details({ allOf: [both, { properties: { x: {} } }] }, { allOf: [one, { properties: { x: {} } }] })).toEqual(["200/properties/name gone"]);
    expect(details({ allOf: [one, { properties: { name: { type: "string" } } }] }, both)).toEqual([]);
  });
  test("two inline schemas replaced by one reference are both compared", () => {
    const wrap = (p: unknown, q: unknown) => ({ type: "object", properties: { p, q } });
    expect(details(wrap(one, both), wrap(A, A), { A: one })).toEqual(["200/properties/q/properties/name gone"]);
  });
  test("a schema that contains itself ends", () => {
    const loop = { allOf: [{ properties: { next: A } }, A] };
    expect(details(A, A, { A: loop })).toEqual([]);
  });
});

test("round 3: a search for a word FTS5 has a meaning for is a search", async () => {
  const alice = await cp.login("alice");
  for (const word of ["OR", "NOT pet", "AND", "NEAR"]) {
    expect((await cp.call("GET", `/api/catalog?q=${encodeURIComponent(word)}`, { cookie: alice })).status).toBe(200);
  }
});

test("round 3: a gateway is paused with true and false, not with words", async () => {
  const alice = await cp.login("alice");
  const target = cp.app.db.query<{ environment: string; name: string }, []>("SELECT environment, name FROM target LIMIT 1").get()!;
  const refused = await cp.call("PATCH", `/api/gateways/${target.environment}/${target.name}`, { cookie: alice, body: { paused: "false" } });
  expect(refused.status).toBe(400);
});

describe("round 4", () => {
  const model = (properties: Record<string, unknown>, schemas: Record<string, unknown>) => ({
    title: "t", version: "1", servers: [], components: { components: { schemas } },
    operations: [{ operationId: "a", method: "POST", path: "/a", parameters: [], requestBody: { required: true, content: { "application/json": { type: "object", properties } } } }],
  }) as unknown as ApiModel;
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

  test("schemas that double in allOf are given up, not walked", () => {
    const schemas: Record<string, unknown> = { S0: { type: "object", properties: { x: {} } } };
    for (let i = 1; i <= 40; i++) schemas[`S${i}`] = { allOf: [ref(`S${i - 1}`), ref(`S${i - 1}`)] };
    const started = performance.now();
    const diff = diffModels(model({ p: ref("S40") }, schemas), model({ p: ref("S40") }, schemas));
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(diff.operations[0]).toMatchObject({ tooLargeToDiff: true, breaking: false });
  });

  test("a pair cut short at the depth bound is compared where it is reached by a shorter path", () => {
    const deep = (levels: number): unknown => (levels ? { type: "object", properties: { d: deep(levels - 1) } } : ref("P"));
    const schemas = (gc: unknown) => ({ P: { type: "object", properties: { child: ref("C") } }, C: gc });
    const was = schemas({ type: "object", properties: { gc: { type: "string" } } });
    const now = schemas({ type: "object", required: ["added"], properties: { gc: { type: "string" }, added: {} } });
    for (let levels = 26; levels <= 34; levels++) {
      const diff = diffModels(model({ deep: deep(levels), shallow: ref("P") }, was), model({ deep: deep(levels), shallow: ref("P") }, now));
      expect(diff.operations[0]!.breaking).toBe(true);
    }
  });

  test("an example is data, and a property named example is not", () => {
    const upload = (schema: unknown) => () =>
      normalizeSpec(JSON.stringify({ openapi: "3.0.3", info: { title: "t", version: "1" }, paths: { "/x": { get: { responses: { "200": { description: "ok", content: { "application/json": { schema } } } } } } } }));
    expect(upload({ type: "object", example: { $ref: "https://docs.example/other.json" } })).not.toThrow();
    expect(upload({ type: "object", properties: { example: { $ref: "https://docs.example/other.json" } } })).toThrow("self-contained");
  });

  test("operations without an id get different ones", () => {
    const ids = (paths: unknown) => normalizeSpec(JSON.stringify({ openapi: "3.0.3", info: { title: "t", version: "1" }, paths })).model.operations.map((o) => o.operationId);
    const get = { responses: {} };
    expect(new Set(ids({ "/a-b": { get }, "/a/b": { get }, "/c": { get: { operationId: "get_a_b", responses: {} } } })).size).toBe(3);
    expect(ids({ "/a-b": { get } })).toEqual(["get_a_b"]);
  });

  test("an agent card is asked for in the path, before a query", async () => {
    const { cardUrlsFor } = await import("../control-plane/src/normalize-a2a.ts");
    expect(cardUrlsFor("https://agent.example/a2a/?key=1#x")[0]).toBe("https://agent.example/a2a/.well-known/agent-card.json?key=1");
    expect(cardUrlsFor("https://agent.example")[0]).toBe("https://agent.example/.well-known/agent-card.json");
  });

  test("a day that does not exist is refused", async () => {
    const alice = await cp.login("alice");
    expect((await cp.call("GET", "/api/audit?from=2026-02-30", { cookie: alice })).status).toBe(400);
    expect((await cp.call("GET", "/api/audit?from=2024-02-29&to=2026-12-31", { cookie: alice })).status).toBe(200);
  });

  test("the exchanges with one system are not pushed off by another's, nor counted for other applications", async () => {
    const add = cp.app.db.query(
      "INSERT INTO integration_event(id,integration,kind,application_id,subject,payload_json,state,created_at,updated_at) VALUES(?1,?2,'k',?3,?1,'{}',?4,?5,?6)");
    add.run("old", "skonet", "application_orders", "retrying", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z");
    add.run("theirs", "skonet", "application_platform", "retrying", "2020-01-02T00:00:00.000Z", "2020-01-02T00:00:00.000Z");
    for (let i = 0; i < 510; i++) add.run(`m${i}`, "email", "application_orders", "delivered", "2030-01-01T00:00:00.000Z", "2030-01-01T00:00:00.000Z");
    const clara = await cp.login("clara");
    const items = async (path: string) => ((await (await cp.call("GET", path, { cookie: clara })).json()) as { items: Array<Record<string, unknown>> }).items;
    expect((await items("/api/integration-events")).some((e) => e.id === "old")).toBe(false);
    expect((await items("/api/integration-events?integration=skonet")).map((e) => e.id)).toEqual(["old"]);
    expect((await items("/api/integrations")).find((i) => i.name === "skonet")!.last).toEqual({ state: "retrying", updatedAt: "2020-01-01T00:00:00.000Z", retrying: 1 });
  });
});

test("round 5: a product's list is not written over one changed meanwhile", async () => {
  const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false });
  const pavel = await cp.login("pavel");
  const put = (resourceIds: string[], was?: string[]) =>
    cp.call("PUT", `/api/products/${api.productId}/members`, { cookie: pavel, body: { resourceIds, was } });
  expect((await put([], [])).status).toBe(409);
  expect((await put([], [api.resourceId])).status).toBe(200);
  expect((await put([api.resourceId], [api.resourceId])).status).toBe(409);
  expect((await put([api.resourceId])).status).toBe(200);
});

describe("round 5", () => {
  const upload = (doc: Record<string, unknown>) =>
    normalizeSpec(JSON.stringify({ openapi: "3.0.3", info: { title: "t", version: "1" }, paths: {}, ...doc })).model;
  const body = (schema: unknown) => ({ post: { operationId: "a", requestBody: { content: { "application/json": { schema } } }, responses: {} } });

  test("the revision list names the live revision", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false });
    const list = await (await cp.call("GET", `/api/resources/${api.resourceId}/revisions`, { cookie: await cp.login("pavel") })).json() as { live: unknown; items: Array<{ rev: number }> };
    expect(list.live).toEqual({ dev: list.items[0]!.rev });
  });

  test("two schemas whose names differ only in punctuation stay two", () => {
    const compiler = new SchemaCompiler({ components: { components: { schemas: { "a-b": { type: "string" }, "a.b": { type: "integer" } } } } } as never);
    const type = (ref: string) => {
      const id = compiler.hoist({ $ref: ref }, ref);
      return JSON.stringify(compiler.defs[compiler.defs[id]!.$ref as string]!.type);
    };
    expect([type("#/components/schemas/a-b"), type("#/components/schemas/a.b")]).toEqual(['["string"]', '["integer"]']);
  });

  test("a reference is read as the URI fragment it is", () => {
    const schemas = { "My Pet": { type: "string" }, "50%": { type: "string" } };
    for (const name of ["My%20Pet", "50%"]) {
      expect(() => upload({ paths: { "/x": body({ $ref: `#/components/schemas/${name}` }) }, components: { schemas } })).not.toThrow();
    }
    expect(() => upload({ paths: { "/x": body({ $ref: "#/components/schemas/constructor" }) }, components: { schemas } })).toThrow("does not resolve");
  });

  test("an XSD restriction leaves its base alone, and what it derives from comes along", () => {
    const types = xsd(`
      <xs:simpleType name="Base"><xs:restriction base="xs:string"><xs:pattern value="[a-z]+"/><xs:enumeration value="ab"/><xs:enumeration value="abc"/></xs:restriction></xs:simpleType>
      <xs:simpleType name="Derived"><xs:restriction base="Base"><xs:pattern value="[a-z]{2}"/><xs:enumeration value="ab"/></xs:restriction></xs:simpleType>
      <xs:simpleType name="Ids"><xs:list itemType="xs:int"/></xs:simpleType>
      <xs:simpleType name="FewIds"><xs:restriction base="Ids"><xs:maxLength value="3"/></xs:restriction></xs:simpleType>
      <xs:complexType name="Money"><xs:simpleContent><xs:extension base="xs:decimal"><xs:attribute name="currency" type="xs:string" use="required"/></xs:extension></xs:simpleContent></xs:complexType>
      <xs:complexType name="Price"><xs:simpleContent><xs:extension base="Money"><xs:attribute name="vat" type="xs:string"/></xs:extension></xs:simpleContent></xs:complexType>
      <xs:complexType name="Item"><xs:sequence><xs:element name="a" type="xs:string"/></xs:sequence><xs:attribute name="id" type="xs:string"/><xs:attribute name="old" type="xs:string"/></xs:complexType>
      <xs:complexType name="Strict"><xs:complexContent><xs:restriction base="Item"><xs:sequence><xs:element name="a" type="xs:string"/></xs:sequence><xs:attribute name="old" type="xs:string" use="prohibited"/></xs:restriction></xs:complexContent></xs:complexType>`).types as Record<string, any>;
    expect(types.Base.facets).toEqual({ patterns: ["^(?:[a-z]+)$"], enumeration: ["ab", "abc"] });
    expect(types.Derived.facets).toEqual({ patterns: ["^(?:[a-z]{2})$"], basePatterns: [["^(?:[a-z]+)$"]], enumeration: ["ab"] });
    expect(types.FewIds).toMatchObject({ variety: "list", itemRef: `{${XSD_NS}}int`, facets: { maxLength: 3 } });
    expect(types.Price.textTypeRef).toBe(`{${XSD_NS}}decimal`);
    expect(types.Price.attributes.map((a: any) => a.qname).sort()).toEqual(["currency", "vat"]);
    expect(types.Strict.attributes.map((a: any) => [a.qname, a.use])).toEqual([["old", "prohibited"], ["id", "optional"]]);
  });

  test("the diff tells a request that takes less from one that takes more", () => {
    const breaking = (was: unknown, now: unknown) =>
      diffModels(upload({ paths: { "/x": body(was) } }), upload({ paths: { "/x": body(now) } })).operations.map((o) => o.breaking);
    expect(breaking({ type: "string" }, { type: "string", enum: ["asc"] })).toEqual([true]);
    expect(breaking({ type: "integer" }, { type: "number" })).toEqual([false]);
    expect(breaking({ type: "number" }, { type: "integer" })).toEqual([true]);
    const named = (type: string) => ({ type: "object", properties: { constructor: { type } } });
    expect(breaking(named("string"), named("integer"))).toEqual([true]);
    expect(breaking({ type: "object" }, { type: "object", required: ["toString"], properties: { toString: {} } })).toEqual([true]);
  });

  test("an export says in 3.1's words what 3.0 and 2.0 said in theirs", async () => {
    const { toOpenApi31 } = await import("../control-plane/src/normalize.ts");
    const Pet = { type: "object", properties: { nullable: { type: "string", nullable: true, enum: ["a"] }, n: { type: "number", minimum: 1, exclusiveMinimum: true }, o: { nullable: true, allOf: [{ type: "object" }] } } };
    const out = toOpenApi31(upload({ paths: { "/x": body({ $ref: "#/components/schemas/Pet" }) }, components: { schemas: { Pet } } })) as any;
    expect(out.components.schemas.Pet.properties).toEqual({
      nullable: { type: ["string", "null"], enum: ["a", null] },
      n: { type: "number", exclusiveMinimum: 1 },
      o: { anyOf: [{ allOf: [{ type: "object" }] }, { type: "null" }] },
    });
    const form = toOpenApi31(normalizeSpec(JSON.stringify({ swagger: "2.0", info: { title: "t", version: "1" }, paths: { "/f": { post: { parameters: [
      { name: "a", in: "formData", type: "integer", required: true }, { name: "f", in: "formData", type: "file" }], responses: {} } } } })).model) as any;
    expect(form.paths["/f"].post.requestBody).toEqual({ required: true, content: { "multipart/form-data": { schema: {
      type: "object", properties: { a: { type: "integer" }, f: { type: "string", format: "binary" } }, required: ["a"] } } } });
  });
});

describe("round 6", () => {
  const model = (paths: unknown) =>
    normalizeSpec(JSON.stringify({ openapi: "3.0.3", info: { title: "t", version: "1" }, paths })).model;
  const content = (schema: unknown) => ({ content: { "application/json": { schema } } });

  test("an XSD character class means what its author wrote", () => {
    const takes = (pattern: string, value: string) => new RegExp(xsdPatternToJs(pattern, "t"), "u").test(value);
    expect([takes("[^0-9]+", "abc"), takes("[^0-9]+", "123")]).toEqual([true, false]);
    expect([takes("[\\i-]+", "a-b"), takes("[\\i-]+", "a]")]).toEqual([true, false]);
    expect([takes("\\i\\c*", "a1.b"), takes("\\I", "a"), takes("^a$", "^a$"), takes("[a^]", "^")]).toEqual([true, false, true, true]);
    expect([takes("\\w+", "Škoda"), takes("\\i\\c*", "Žluť"), takes("\\s", "\u00a0"), takes("\\p{Lu}\\-", "Š-")]).toEqual([true, true, false, true]);
    for (const pattern of ["[a-z-[aeiou]]", "[\\C]", "\\p{IsBasicLatin}+", "\\b", "a{,3}"]) expect(() => xsdPatternToJs(pattern, "t")).toThrow("not supported");
  });

  test("a restriction of a union, a built-in list and simple content keeps both", () => {
    const types = xsd(`
      <xs:simpleType name="Either"><xs:union memberTypes="xs:int xs:boolean"/></xs:simpleType>
      <xs:simpleType name="One"><xs:restriction base="Either"><xs:enumeration value="1"/></xs:restriction></xs:simpleType>
      <xs:simpleType name="Tokens"><xs:restriction base="xs:NMTOKENS"><xs:maxLength value="2"/></xs:restriction></xs:simpleType>
      <xs:complexType name="Money"><xs:simpleContent><xs:extension base="xs:decimal"><xs:attribute name="currency" type="xs:string"/></xs:extension></xs:simpleContent></xs:complexType>
      <xs:complexType name="Small"><xs:simpleContent><xs:restriction base="Money"><xs:maxInclusive value="100"/></xs:restriction></xs:simpleContent></xs:complexType>`).types as Record<string, any>;
    expect(types.One).toMatchObject({ variety: "union", memberRefs: [`{${XSD_NS}}int`, `{${XSD_NS}}boolean`], facets: { enumeration: ["1"] } });
    expect(types.Tokens).toMatchObject({ variety: "list", itemRef: `{${XSD_NS}}NMTOKEN`, facets: { minLength: 1, maxLength: 2 } });
    expect(types[types.Small.textTypeRef]).toMatchObject({ builtin: "decimal", facets: { maxInclusive: "100" } });
    expect(types.Small.attributes.map((a: any) => a.qname)).toEqual(["currency"]);
    expect(types.Money.textTypeRef).toBe(`{${XSD_NS}}decimal`);
  });

  test("the diff sees an alternative go, and an answer that says less", () => {
    const diff = (side: "request" | "response", was: unknown, now: unknown) => {
      const of = (schema: unknown) => model({ "/x": { post: { operationId: "a", ...(side === "request"
        ? { requestBody: content(schema), responses: {} } : { responses: { 200: { description: "", ...content(schema) } } }) } } });
      return diffModels(of(was), of(now)).operations.map((o) => o.breaking);
    };
    const [text, whole] = [{ type: "string" }, { type: "integer" }];
    expect(diff("request", { oneOf: [text, whole] }, { oneOf: [text] })).toEqual([true]);
    expect(diff("request", { oneOf: [text] }, { oneOf: [whole, text] })).toEqual([false]);
    const object = { type: "object", properties: { a: text } };
    expect(diff("request", object, { ...object, oneOf: [{ required: ["b"] }, { required: ["c"] }] })).toEqual([true]);
    expect(diff("request", text, { oneOf: [text, whole] })).toEqual([false]);
    expect(diff("response", { oneOf: [text, whole] }, {})).toEqual([false]);
    expect(diff("request", { oneOf: [text, whole] }, { oneOf: [whole, text] })).toEqual([]);
    expect(diff("response", { oneOf: [text, whole] }, { oneOf: [text] })).toEqual([false]);
    // Round 8: fewer alternatives, and the one that is left lost a field that each of them had.
    const x = { type: "object", properties: { x: whole } };
    const yz = { type: "object", properties: { y: text, z: whole } };
    const y = { type: "object", properties: { y: text } };
    expect(diff("response", { oneOf: [x, yz] }, { oneOf: [y] })).toEqual([true]);
    expect(diff("response", { oneOf: [y, x] }, { oneOf: [{ ...yz }] })).toEqual([false]);
    expect(diff("response", { type: "number" }, whole)).toEqual([false]);
    expect(diff("response", whole, { type: "number" })).toEqual([true]);
  });

  test("a deny rule holds for a host written with its final dot", () => {
    const rule = (hostPattern: string) => [{ id: "r", environment: null, scheme: null, hostPattern, reason: "x" }] as never;
    expect(matchingDenyRule("https://Legacy.example.com./api", rule("legacy.example.com"), null)).not.toBeNull();
    expect(matchingDenyRule("https://a.corp.example./x", rule("*.corp.example"), null)).not.toBeNull();
    expect(matchingDenyRule("https://corp.example./x", rule("*.corp.example"), null)).toBeNull();
  });

  test("operations without ids never collide, and an export keeps a cookie parameter", async () => {
    const { toOpenApi31 } = await import("../control-plane/src/normalize.ts");
    const get = (parameters: unknown[] = []) => ({ get: { parameters, responses: {} } });
    const session = { name: "session", in: "cookie", required: true, schema: { type: "string" } };
    const it = model({ "/_2f_a_2f_b": get(), "/a-b": get(), "/a/b": get([session]) });
    expect(new Set(it.operations.map((o) => o.operationId)).size).toBe(3);
    expect(diffModels(it, model({ "/a/b": get([session]), "/a-b": get(), "/_2f_a_2f_b": get() })).operations).toEqual([]);
    expect((toOpenApi31(it) as any).paths["/a/b"].get.parameters).toEqual([session]);
  });

  test("a processing instruction is not a declaration, and a member named twice is one", async () => {
    expect(() => parseDocument('<?xml-stylesheet href="a"?><a/>')).toThrow("processing instructions");
    expect(() => parseDocument('<?xml version="1.0"?><a/>')).not.toThrow();
    const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false });
    const reply = await cp.call("PUT", `/api/products/${api.productId}/members`, {
      cookie: await cp.login("pavel"), body: { resourceIds: [api.resourceId, api.resourceId] } });
    expect(await reply.json()).toMatchObject({ resourceIds: [api.resourceId] });
  });
});

describe("round 3: shared", () => {
  test("an IPv6 address that only wraps an IPv4 one is that one", () => {
    for (const ip of ["::ffff:10.0.0.1", "64:ff9b::10.0.0.1", "::ffff:0:10.0.0.1", "::10.0.0.1"]) {
      expect([ip, mappedIpv4(ipv6ToBytes(ip)!)]).toEqual([ip, "10.0.0.1"]);
    }
    for (const ip of ["::", "::1", "2001:db8::a00:1"]) expect([ip, mappedIpv4(ipv6ToBytes(ip)!)]).toEqual([ip, null]);
    expect(ipv4ToInt("1.0.0.1e1")).toBeNull();
    expect(ipv4ToInt("0x7f.0.0.1")).toBeNull();
  });

  test("a range without a prefix length is refused, not read as every address", () => {
    for (const cidr of ["10.0.0.1/", "10.0.0.1", "010.0.0.1/8", "10.0.0.0/8/8", "10.0.0.0/33"]) {
      expect([cidr, validateUnit("ipAllow", [cidr]).length > 0]).toEqual([cidr, true]);
    }
    expect(validateUnit("ipAllow", ["10.0.0.0/8"])).toEqual([]);
  });

  test("a shell passes every quoted value on, and expands only the placeholder", () => {
    expect(shellWord("it's $HOME")).toBe("'it'\\''s $HOME'");
    expect(inDoubleQuotes('a"$b`\\')).toBe('a\\"\\$b\\`\\\\');
  });

  test("a token whose parts are not objects is no token", () => {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    expect(decodeJwt(`${part([])}.${part({})}.x`)).toBeNull();
    expect(decodeJwt(`${part({ alg: "RS256" })}.${part(null)}.x`)).toBeNull();
  });

  test("XML with a repeated attribute or a malformed character reference is refused", () => {
    expect(() => parseDocument('<a b="1" b="2"/>')).toThrow("written twice");
    for (const bad of ["&#1e2;", "&#x4G;", "&#;"]) expect(() => parseDocument("<a>" + bad + "</a>")).toThrow();
  });

  test("the order of an XSD's types does not decide what is checked", () => {
    const base = '<xs:complexType name="B"><xs:sequence><xs:element name="d" type="D" minOccurs="0"/><xs:element name="must" type="xs:string"/></xs:sequence></xs:complexType>';
    const derived = '<xs:complexType name="D"><xs:complexContent><xs:extension base="B"><xs:sequence><xs:element name="own" type="xs:string"/></xs:sequence></xs:extension></xs:complexContent></xs:complexType>';
    const root = '<xs:element name="r" type="B"/>';
    const types = (body: string) => JSON.stringify(xsd(body).types);
    expect(types(root + base + derived)).toContain("must");
    expect(types(root + derived + base).split("must").length).toBe(types(root + base + derived).split("must").length);
    expect(() => xsd('<xs:complexType name="S"><xs:complexContent><xs:extension base="S"/></xs:complexContent></xs:complexType><xs:element name="r" type="S"/>')).toThrow("derived from itself");
    expect(() => xsd('<xs:simpleType name="t"><xs:restriction base="xs:string"><xs:maxLength value="ten"/></xs:restriction></xs:simpleType><xs:element name="r" type="t"/>')).toThrow("not a whole number");
    expect(xsdPatternToJs("a.c", "t")).toContain("[^\\n\\r]");
  });
});

describe("round 3: control plane", () => {
  const status = async (method: string, path: string, cookie: string, body: unknown) =>
    (await cp.call(method, path, { cookie, body, headers: { "if-match": "*" } })).status;

  test("a body or a field of the wrong type is the caller's mistake", async () => {
    const alice = await cp.login("alice");
    const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false });
    const topic = { applicationId: "application_platform", environment: "test", displayName: "Order Created", domain: "Sales", subdomain: "Orders" };
    const created = (await (await cp.call("POST", "/api/kafka/topics", { cookie: alice, body: topic })).json()) as any;
    expect(created.id).toBeString();
    for (const [method, path, body] of [
      ["POST", "/api/applications", null],
      ["POST", "/api/applications", 5],
      ["PATCH", "/api/users/clara", { disabled: "yes" }],
      ["POST", "/api/applications", { name: {} }],
      ["PATCH", "/api/resources/" + api.resourceId, { domain: 5 }],
      ["POST", "/api/trust/deny-rules", { hostPattern: "a.example.com", reason: "a reason", environment: 5 }],
      ["POST", "/api/kafka/topics", { ...topic, version: 1 }],
      ["POST", "/api/kafka/topics", { ...topic, wikiLink: 5 }],
      ["PATCH", "/api/kafka/topics/" + created.id, { displayName: 5 }],
      ["PATCH", "/api/kafka/topics/" + created.id, { domain: 5 }],
      ["PATCH", "/api/kafka/topics/" + created.id, { wikiLink: 5 }],
    ] as const) {
      expect([method, path, body, await status(method, path, alice, body)]).toEqual([method, path, body, 400]);
    }
  });

  test("a person's change is made whole or not at all", async () => {
    const alice = await cp.login("alice");
    const before = cp.app.db.query("SELECT display_name, role, disabled_at FROM principal WHERE id='pavel'").get();
    expect(await status("PATCH", "/api/users/pavel", alice, { role: "admin", displayName: "" })).toBeGreaterThanOrEqual(400);
    expect(await status("PATCH", "/api/users/pavel", alice, { role: "admin", disabled: 1 })).toBe(400);
    expect(cp.app.db.query("SELECT display_name, role, disabled_at FROM principal WHERE id='pavel'").get()).toEqual(before);
  });

  test("a member reads a fleet's counts and not its replicas", async () => {
    const read = async (who: string) => (await (await cp.call("GET", "/api/targets/dev/health", { cookie: await cp.login(who) })).json()) as any;
    const [admin, member] = [await read("alice"), await read("pavel")];
    expect(admin.instances.length).toBeGreaterThan(0);
    expect(member.instances).toEqual([]);
    expect(member.expectedInstances).toBe(admin.expectedInstances);
    expect(member.gateways.map((g: any) => [g.name, g.inSync, g.configDigest, g.behind])).toEqual(
      admin.gateways.map((g: any) => [g.name, g.inSync, null, []]));
  });

  test("a pruned revision is said to be pruned, and uploading it again brings it back", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false });
    const revision = cp.app.db.query<{ id: string }, [string]>("SELECT id FROM revision WHERE resource_id=?").get(api.resourceId)!;
    cp.app.db.run("UPDATE revision SET model='', original='', index_json=NULL, pruned_at='2026-01-01T00:00:00.000Z' WHERE id=?", [revision.id]);
    const cloned = await cp.call("POST", "/api/resources/" + api.resourceId + "/versions", { cookie: api.pavel, body: { apiVersion: "v2" } });
    expect(cloned.status).toBe(409);
    expect(((await cloned.json()) as { detail: string }).detail).toContain("pruned");
    const again = await cp.call("POST", "/api/resources/" + api.resourceId + "/revisions", { cookie: api.pavel, body: { spec: MINI_SPEC } });
    expect(again.status).toBeLessThan(300);
    expect(cp.app.db.query("SELECT COUNT(*) n FROM revision WHERE resource_id=? AND pruned_at IS NULL").get(api.resourceId)).toEqual({ n: 1 });
  });

  test("a registered CA does not take the caller's TLS name away", async () => {
    const calls: any[] = [];
    const real = globalThis.fetch;
    const pem = generateCertificate({ cn: "review CA", ca: true }).certPem;
    const added = await cp.call("POST", "/api/trust/anchors", { cookie: await cp.login("alice"), body: { name: "review-ca", environments: ["dev"], pem } });
    expect([added.status, await added.text()]).toEqual([201, expect.any(String)]);
    globalThis.fetch = (async (_url: unknown, init: unknown) => { calls.push(init); return new Response("ok"); }) as never;
    try {
      await trustedFetch(cp.app.db)("https://203.0.113.10/spec", { tls: { serverName: "api.example.com" } } as never);
    } finally { globalThis.fetch = real; }
    expect(calls[0].tls.serverName).toBe("api.example.com");
    expect(JSON.stringify(calls[0].tls.ca)).toContain("BEGIN CERTIFICATE");
  });

  test("traffic folded past a gateway's cap is not a failure", () => {
    const row = (outcome: string, status: number) => ({ window_start: "", resource_id: "", subscription_id: "", instance_id: "", outcome, status,
      count: 5, duration_ms_sum: 5, duration_ms_max: 1, bytes_in: 0, bytes_out: 0, buckets_json: "[]", gateway_buckets_json: "[]", backend_ms_sum: 0, backend_count: 0 });
    const totals = emptyTotals();
    fold(totals, row("ok", 200));
    fold(totals, row("overflow", 0));
    expect(summarise(totals)).toMatchObject({ requests: 10, ok: 5, upstreamErrors: 0, unclassified: 5, errorRate: 0 });
    // With no outcome known at all, 0% would be a claim nobody can make.
    expect(summarise(fold(emptyTotals(), row("overflow", 0))).errorRate).toBeNull();
    expect(summarise(emptyTotals()).errorRate).toBe(0);
  });

  test("one backfill waits at a time", () => {
    cp.app.db.run("DELETE FROM job WHERE kind='compile-artifacts'");
    const id = newId("revision");
    cp.app.db.run("INSERT INTO resource (id, application_id, name, api_version, kind, created_at, updated_at) SELECT 'res_backfill', id, 'backfill', 'v1', 'rest', '2026-01-01', '2026-01-01' FROM application LIMIT 1");
    cp.app.db.run("INSERT INTO revision (id, resource_id, rev, version_digest, model, original, original_format, created_at, created_by) VALUES (?, 'res_backfill', 1, 'd', '{}', '{}', 'json', '2026-01-01', 'alice')", [id]);
    for (let i = 0; i < 3; i++) enqueueArtifactBackfill(cp.app.db);
    expect(cp.app.db.query("SELECT COUNT(*) n FROM job WHERE kind='compile-artifacts'").get()).toEqual({ n: 1 });
  });

  test("an interrupted backup's copy is swept, and nothing else is", () => {
    const old = new Date(Date.now() - 3 * 3_600_000);
    const at = (name: string) => join(cp.dir, name);
    for (const name of [".apim-backup-abc123", ".apim-replica-abc123", "apim-restore-abc123", ".apim-backup-young1", "mine"]) mkdirSync(at(name));
    for (const name of [".apim-backup-abc123", ".apim-replica-abc123", "apim-restore-abc123", "mine"]) utimesSync(at(name), old, old);
    sweepScratch(cp.dir);
    expect([".apim-backup-abc123", ".apim-replica-abc123", "apim-restore-abc123", ".apim-backup-young1", "mine"].map((name) => existsSync(at(name)))).toEqual([false, false, false, true, true]);
  });

  test("a backup that never ends is stopped and reported", async () => {
    await publishApi(cp, { backendUrl: backend.url, subscribe: false });
    cp.app.config.backupDir = join(cp.dir, "snapshots");
    await startBackups(cp.app, 1)();
    expect(backupHealth(cp.app)).toMatchObject({ running: false, failed: true, recoveryPoint: null });
  });

  test("a shutdown ends a running backup instead of waiting for it, and does not call it failed", async () => {
    await publishApi(cp, { backendUrl: backend.url, subscribe: false });
    cp.app.config.backupDir = join(cp.dir, "snapshots");
    await startBackups(cp.app)(true);
    expect(backupHealth(cp.app)).toMatchObject({ running: false, failed: false, recoveryPoint: null });
  });
});
