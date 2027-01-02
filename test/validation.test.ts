import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { compileArtifact, readArtifact } from "../control-plane/src/artifacts.ts";
import { normalizeSpec } from "../control-plane/src/normalize.ts";
import { makeCp, poll, publishApi, setFleetSettings, type TestCp } from "./helpers.ts";
import {
  FIXTURE_ORIGIN,
  Normaliser,
  writeArtifactFixture,
  writeFixture,
} from "./fixtures.ts";

// The fixture test publishes every API the gateway's tests call, about five seconds' work on a busy machine.
setDefaultTimeout(30_000);

/**
 * Goal 1 (design section 5.1): request and response validation, headers and bodies, REST and SOAP,
 * against the contract's own definition.
 *
 * The gateway half of these guarantees is tested in Rust (`data-plane/src/tests/validation.rs`)
 * against the documents this file writes: `validation.json` (every policy state, on its own API) and
 * `validation_budget.json` (a body-buffer budget of one mebibyte), each with the one bundle the
 * control plane compiled for SPEC. What stays here is what the control plane decides: that a
 * disabled state needs a reason, that the reason reaches the document, and that the counters a
 * gateway reports are stored on its instance row.
 */

const SPEC = {
  openapi: "3.0.0",
  info: { title: "shop", version: "1.0.0" },
  paths: {
    "/orders": {
      post: {
        operationId: "createOrder",
        parameters: [
          { name: "channel", in: "query", required: true, schema: { type: "string", enum: ["web", "app"] } },
          { name: "x-tenant", in: "header", required: true, schema: { type: "string", minLength: 3 } },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["sku", "qty"],
                properties: {
                  sku: { type: "string", pattern: "^[A-Z]{3}-[0-9]{4}$" },
                  qty: { type: "integer", minimum: 1, maximum: 99 },
                  note: { type: "string" },
                },
                additionalProperties: false,
              },
            },
          },
        },
        responses: {
          "200": {
            description: "ok",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["orderId"],
                  properties: { orderId: { type: "string" } },
                  additionalProperties: false,
                },
              },
            },
          },
        },
      },
    },
    "/orders/{orderId}": {
      get: {
        operationId: "getOrder",
        parameters: [
          { name: "orderId", in: "path", required: true, schema: { type: "string", pattern: "^ord_[0-9]+$" } },
        ],
        responses: { "200": { description: "ok" } },
      },
    },
  },
};

/**
 * An API that takes files beside JSON. The binary body is written as OpenAPI 3.1 writes one, with no schema.
 * The gateway's half is `data-plane/src/tests/validation.rs`, over `uploads.json`.
 */
const NAMED = { type: "object", required: ["name"], properties: { name: { type: "string" } } };
const ANSWER = {
  "200": {
    description: "ok",
    content: { "application/json": { schema: NAMED }, "application/pdf": { schema: { type: "string", format: "binary" } } },
  },
};
const UPLOADS = {
  openapi: "3.1.0",
  info: { title: "uploads", version: "1.0.0" },
  paths: {
    "/files": {
      post: {
        operationId: "putFile",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: NAMED },
            "application/octet-stream": {},
            "multipart/form-data; boundary=x": { schema: { type: "object", required: ["file"] } },
          },
        },
        responses: ANSWER,
      },
    },
    "/raw": {
      post: { operationId: "putRaw", requestBody: { required: true, content: { "application/octet-stream": {} } }, responses: ANSWER },
    },
    "/any": {
      post: { operationId: "putAny", requestBody: { required: true, content: { "*/*": { schema: NAMED } } }, responses: ANSWER },
    },
  },
};

const VALID_BODY = { sku: "ABC-1234", qty: 2 };
const MIB = 1024 * 1024;
const AUTH = { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" }, rewrite: { stripBasePath: true } };
const REASON = "asserting the gateway half of this state in the Rust validator tests";

/** Every API the Rust validation tests call. `backend` is the prefix its origin answers under. */
const APIS: Array<{ name: string; backend: string; policy: Record<string, unknown> }> = [
  { name: "default", backend: "ok", policy: {} },
  { name: "body-only", backend: "ok", policy: { validate: { request: "blocking", headers: false, body: true } } },
  { name: "headers-only", backend: "ok", policy: { validate: { request: "blocking", headers: true, body: false } } },
  {
    name: "warning",
    backend: "ok",
    policy: { validate: { request: "warning", downgradeReason: REASON, sample: { rate: 1 } } },
  },
  { name: "baseline-off", backend: "ok", policy: { validate: { request: "disabled", downgradeReason: REASON } } },
  {
    name: "always-blocking",
    backend: "ok",
    policy: { validate: { request: "blocking", always: { maxBodyBytes: 2048, maxDepth: 4 } } },
  },
  {
    name: "always-warning",
    backend: "ok",
    policy: {
      validate: { request: "warning", downgradeReason: REASON, always: { maxBodyBytes: 2048, maxDepth: 4 }, sample: { rate: 1 } },
    },
  },
  {
    name: "always-disabled",
    backend: "ok",
    policy: { validate: { request: "disabled", downgradeReason: REASON, always: { maxBodyBytes: 2048, maxDepth: 4 } } },
  },
  {
    name: "dupe-reject",
    backend: "ok",
    policy: { validate: { request: "blocking", always: { json: { duplicateKeys: "reject" } } } },
  },
  {
    name: "dupe-last",
    backend: "ok",
    policy: { validate: { request: "blocking", always: { json: { duplicateKeys: "last-wins" } } } },
  },
  { name: "resp-bad", backend: "bad", policy: { validate: { request: "blocking", response: "blocking" } } },
  { name: "resp-good", backend: "good", policy: { validate: { request: "blocking", response: "blocking" } } },
  {
    name: "resp-warn",
    backend: "bad",
    policy: { validate: { request: "blocking", response: "warning", sample: { rate: 1 } } },
  },
  { name: "resp-off", backend: "bad", policy: {} },
];

/** The budget document's APIs: one mebibyte of buffer, so these bodies are over it on purpose. */
const BUDGET_APIS: Array<{ name: string; backend: string; policy: Record<string, unknown> }> = [
  { name: "budget-charge", backend: "ok", policy: { validate: { request: "blocking", response: "blocking" } } },
  {
    name: "budget-replay",
    backend: "big",
    policy: { validate: { request: "blocking", response: "warning", sample: { rate: 1 } } },
  },
  {
    name: "budget-shed",
    backend: "ok",
    policy: { validate: { request: "blocking", always: { maxBodyBytes: 4 * MIB } } },
  },
];

/** The fixture's name for a subscription key: a Rust test presents exactly this string. */
const fixtureKey = (name: string) => `sk_dev_fixture_${name}`;

/** The control plane's configuration as a poll that has never seen a document receives it. */
async function fullConfig(plane: TestCp) {
  const { config } = await poll(plane);
  if (!config) throw new Error("the control plane did not answer a full poll");
  return config as unknown as Record<string, unknown> & { routes: Array<{ artifacts: Array<{ digest: string }> }> };
}

/** The one bundle a document names, as the control plane stores it: the bytes its digest is over. */
function bundleOf(plane: TestCp, document: { routes: Array<{ artifacts: Array<{ digest: string }> }> }): string {
  const digests = new Set(document.routes.flatMap((route) => route.artifacts.map((ref) => ref.digest)));
  if (digests.size !== 1) throw new Error(`expected one bundle for SPEC, found ${digests.size}`);
  const [digest] = [...digests];
  const stored = readArtifact(plane.app.db, digest!);
  if (!stored) throw new Error(`the bundle ${digest} is not stored`);
  return stored.bytes;
}

let cp: TestCp;

beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

describe("the fixtures the gateway loads", () => {
  test("validation*.json and validation_bundle.json are what this control plane produces", async () => {
    const apis: Record<string, Awaited<ReturnType<typeof publishApi>>> = {};
    for (const api of APIS) {
      apis[api.name] = await publishApi(cp, {
        backendUrl: `${FIXTURE_ORIGIN}/${api.backend}`,
        name: api.name,
        basePath: `/${api.name}`,
        spec: SPEC,
        policy: { ...AUTH, ...api.policy },
      });
    }
    const norm = new Normaliser();
    for (const api of APIS) norm.key(apis[api.name]!.key!, fixtureKey(api.name));
    const document = await fullConfig(cp);
    await writeFixture("validation", norm.document(document));
    await writeArtifactFixture("validation_bundle", bundleOf(cp, document));

    // The budget plane: a fleet setting, so a plane of its own. One mebibyte of body buffer, and a
    // body ceiling large enough that the over-budget bodies are shed for the budget, not the ceiling.
    const budget = makeCp();
    try {
      setFleetSettings(budget, { blockingBufferBudgetBytes: MIB, maxBodyBytes: 8 * MIB });
      for (const api of BUDGET_APIS) {
        const published = await publishApi(budget, {
          backendUrl: `${FIXTURE_ORIGIN}/${api.backend}`,
          name: api.name,
          basePath: `/${api.name}`,
          spec: SPEC,
          policy: { ...AUTH, ...api.policy },
        });
        norm.key(published.key!, fixtureKey(api.name));
      }
      const budgetDocument = await fullConfig(budget);
      await writeFixture("validation_budget", norm.document(budgetDocument));
      // The same SPEC is the same bundle, so the budget document names the file already written.
      expect(bundleOf(budget, budgetDocument)).toBe(bundleOf(cp, document));
    } finally {
      budget.close();
    }
  });

  test("uploads.json and uploads_bundle.json are what this control plane produces", async () => {
    const norm = new Normaliser();
    const always = {
      contentType: ["application/json", "application/octet-stream", "multipart/form-data", "text/plain"],
    };
    const modes = { request: "blocking", response: "blocking", always };
    const watched = { request: "warning", response: "warning", downgradeReason: REASON, sample: { rate: 1 }, always };
    for (const [name, validate] of [["uploads", modes], ["uploads-warning", watched]] as const) {
      const api = await publishApi(cp, {
        backendUrl: FIXTURE_ORIGIN, name, basePath: `/${name}`, spec: UPLOADS, policy: { ...AUTH, validate },
      });
      norm.key(api.key!, fixtureKey(name));
    }
    const document = await fullConfig(cp);
    await writeFixture("uploads", norm.document(document), "test/validation.test.ts");
    await writeArtifactFixture("uploads_bundle", bundleOf(cp, document), "test/validation.test.ts");
  });
});

// --------------------------------------------------------------------------- bodies that are not JSON

describe("a declared body that is not JSON", () => {
  const compile = (spec: object) => compileArtifact(normalizeSpec(JSON.stringify(spec)).model);
  const operation = (requestBody: object | undefined, extra: object = {}) => ({
    openapi: "3.1.0",
    info: { title: "t", version: "1" },
    paths: { "/f": { post: { operationId: "f", ...(requestBody ? { requestBody } : {}), responses: { "200": { description: "ok" } }, ...extra } } },
  });
  const typed = { parameters: [{ name: "q", in: "query", schema: { type: "integer" } }] };

  test("keeps its declaration without a schema, and the import says it is not checked", () => {
    const { artifact, notes } = compile(UPLOADS);
    if (artifact?.kind !== "json-schema") throw new Error("no bundle");
    expect(Object.keys(artifact.operations.putFile!.request!.content)).toEqual([
      "application/json", "application/octet-stream", "multipart/form-data; boundary=x",
    ]);
    expect(notes).toEqual([
      expect.stringContaining("putFile: a body sent as application/octet-stream or multipart/form-data"),
      expect.stringContaining("putRaw: a body sent as application/octet-stream"),
    ]);
  });

  test("does not make an operation count as validated", () => {
    const { artifact } = compile({ ...operation({ content: { "application/octet-stream": {} } }), paths: {
      ...operation({ content: { "application/octet-stream": {} } }).paths,
      "/g": { get: { operationId: "g", ...typed, responses: {} } },
    } });
    expect(artifact!.operations.f!.state).toBe("no-schema");
    expect(artifact!.operations.g!.state).toBe("ok");
  });

  test("is known to the gateway when the operation is validated for something else", () => {
    // Left out of the contract, the body is one the operation does not declare, and the gateway refuses it.
    const bare = compile(operation({ required: true, content: { "application/json": {} } }, typed)).artifact!;
    expect(Object.keys(bare.operations.f!.request!.content)).toEqual(["application/json"]);
    expect(compile(operation(undefined, typed)).artifact!.operations.f!.request).toBeUndefined();
  });

  test("is known when Swagger 2.0 lists the fields of a form", () => {
    const { artifact } = compile({
      swagger: "2.0",
      info: { title: "t", version: "1" },
      paths: { "/pet/{petId}/image": { post: {
        operationId: "uploadFile", consumes: ["multipart/form-data"],
        parameters: [
          { name: "petId", in: "path", required: true, type: "integer" },
          { name: "file", in: "formData", required: true, type: "file" },
        ],
        responses: { "200": { description: "ok" } },
      } } },
    });
    expect(artifact!.operations.uploadFile!.request).toMatchObject({
      required: true, content: { "multipart/form-data": expect.any(String), "application/x-www-form-urlencoded": expect.any(String) },
    });
  });
});

// --------------------------------------------------------------------------- control plane

describe("disabled requires a reason, and the reason reaches the config document", () => {
  test("a disabled request state without a reason is refused; with one, the document carries it", async () => {
    const api = await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, spec: SPEC, basePath: "/shop" });
    // No reason: refused at write time, not silently accepted.
    const refused = await cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/validate`, {
      cookie: api.pavel,
      body: { value: { request: "disabled" } },
    });
    expect(refused.status).toBe(400);
    expect((await refused.json()).detail).toContain("downgradeReason");

    const accepted = await cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/validate`, {
      cookie: api.pavel,
      body: {
        value: {
          request: "disabled",
          downgradeReason: "the upstream contract is wrong and is being corrected in APIM-412",
        },
      },
    });
    expect(accepted.status).toBe(200);

    const { config } = await poll(cp);
    const unit = (config as unknown as { routes: Array<{ policy: { validate: Record<string, unknown> } }> })
      .routes[0]!.policy.validate;
    expect(unit.request).toBe("disabled");
    expect(String(unit.downgradeReason)).toContain("APIM-412");
  });
});

describe("what the instance reports", () => {
  test("the validation counters a poll carries are stored on the instance row", async () => {
    const validation = { observed: 0, rejected: 2, sampleDropped: 0, unavailable: 0, budgetShed: 0, responseTooLarge: 1 };
    const { response } = await poll(cp, {
      telemetry: { droppedSeries: 0, droppedWindows: 0, windows: [], validation } as never,
    });
    expect(response.status).toBe(200);
    const row = cp.app.db
      .query<{ process_json: string }, []>("SELECT process_json FROM gateway_instance LIMIT 1")
      .get()!;
    expect(JSON.parse(row.process_json).validation).toEqual(validation);
  });
});

// The gateway half of the counters (the poll's running totals, subtracted when accepted) is
// data-plane/src/tests/validation.rs, validation_counters_travel_on_the_poll_and_are_subtracted_when_it_is_accepted.
