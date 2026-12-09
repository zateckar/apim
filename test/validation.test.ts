import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readArtifact } from "../control-plane/src/artifacts.ts";
import { makeCp, makeDp, poll, publishApi, serveCp, setFleetSettings, startBackend, type TestCp } from "./helpers.ts";
import type { DataPlane } from "../data-plane/src/server.ts";
import {
  FIXTURE_ORIGIN,
  Normaliser,
  writeArtifactFixture,
  writeFixture,
} from "./fixtures.ts";

/**
 * Goal 1 (design section 5.1): request and response validation, headers and bodies, REST and SOAP,
 * against the contract's own definition.
 *
 * The gateway half of these guarantees is tested in Rust (`data-plane-rust/src/tests/validation.rs`)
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

describe("the fixtures the Rust gateway loads", () => {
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
});

// --------------------------------------------------------------------------- control plane

describe("disabled requires a reason, and the reason reaches the config document", () => {
  test("a disabled request state without a reason is refused; with one, the document carries it", async () => {
    const backend = startBackend();
    const cpServer = serveCp(cp);
    try {
      const api = await publishApi(cp, { backendUrl: backend.url, spec: SPEC, basePath: "/shop" });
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
    } finally {
      backend.stop();
      cpServer.stop();
    }
  });
});

describe("what the instance reports", () => {
  test("the validation counters a poll carries are stored on the instance row", async () => {
    const validation = { observed: 0, rejected: 2, sampleDropped: 0, unavailable: 0, budgetShed: 0 };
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

// --------------------------------------------------------------------------- parity
//
// Kept in bun until the Rust gateway matches it. `data-plane-rust/src/tests/validation.rs` holds the
// same assertion as `#[ignore = "parity: validation counters are cumulative, not subtracted on accept"]`.
// The Rust gateway sends `observed` and `sampleDropped` as running totals (`config.rs`, the poll's
// `telemetry.validation`), and `rejected` as totals that are never acknowledged; the spec
// (`openspec/specs/data-plane-gateway/spec.md`, "Validation counters are acknowledged") says the
// instance subtracts what each report carried. This is the only gateway case left in this file, and
// it is the reason this file still imports the Bun gateway.

let worldSeq = 0;

interface World {
  dp: DataPlane;
  key: string;
  basePath: string;
  backend: ReturnType<typeof startBackend>;
  stop: () => void;
}

async function world(policy: Record<string, unknown>): Promise<World> {
  const basePath = `/shop-${++worldSeq}`;
  const backend = startBackend(() => Response.json({ orderId: "ord_1" }));
  const cpServer = serveCp(cp);
  const api = await publishApi(cp, {
    backendUrl: backend.url,
    basePath,
    spec: SPEC,
    policy: { ...AUTH, ...policy },
  });
  const dp = makeDp(cpServer.url, cp.token, cp.dir, { name: `dp-${worldSeq}` });
  await dp.start();
  if (!dp.client.table) throw new Error(`config did not activate: ${dp.client.activationBlocked}`);
  return {
    dp,
    key: api.key!,
    basePath: api.basePath,
    backend,
    stop: () => {
      dp.stop();
      cpServer.stop();
      backend.stop();
    },
  };
}

describe("validation counters are acknowledged (parity with the Rust gateway)", () => {
  test("validation counters travel on the poll and are cleared when it is accepted", async () => {
    const w = await world({ validate: { request: "blocking" } });
    try {
      await w.dp.fetchHttp(
        new Request(`http://gw${w.basePath}/orders?channel=web`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": w.key, "x-tenant": "acme" },
          body: JSON.stringify({ sku: "nope", qty: 1 }),
        }),
        "127.0.0.1",
      );
      expect(w.dp.counters.snapshot().rejected).toBe(1);

      expect(await w.dp.client.pollOnce()).not.toBe("error");
      // Cleared, so a re-sent report cannot double-count.
      expect(w.dp.counters.snapshot().rejected).toBe(0);

      const process = cp.app.db
        .query<{ process_json: string }, []>("SELECT process_json FROM gateway_instance LIMIT 1")
        .get()!;
      expect(JSON.parse(process.process_json).validation.rejected).toBe(1);
    } finally {
      w.stop();
    }
  });
});
