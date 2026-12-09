import { describe, expect, test } from "bun:test";
import { DEFAULT_TIMEOUT_MS, lintDocument, validateUnit } from "../shared/policy.ts";
import { makeCp, poll, publishApi, setFleetSettings } from "./helpers.ts";
import { FIXTURE_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";

/**
 * Plan G7: a slow backend must not be able to take the gateway down.
 *
 * The gateway's half of this (route and instance ceilings, shed answers, a streaming body holding
 * its slot, a disconnected caller freeing its slot) is in `data-plane-rust/src/tests/concurrency.rs`,
 * which loads the fixtures written at the bottom of this file. What stays here is what the control
 * plane decides: the lint that warns about a route with no ceiling, and the unit's own validation.
 *
 * Dropped with the Bun gateway: the ConcurrencyGate unit tests (the gateway's counting is tested
 * through requests in Rust), and the outbound-queue ceiling check (`assertOutboundCeiling`), which
 * is a Bun runtime limit that the Rust gateway does not have.
 */

describe("the concurrency gate's fixtures", () => {
  test("concurrency*.json are what this control plane produces", async () => {
    const plane = makeCp();
    try {
      const norm = new Normaliser();
      const common = { backendUrl: FIXTURE_ORIGIN };
      const open = { rewrite: { stripBasePath: false } };
      const key = { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" } };

      const slow = await publishApi(plane, {
        ...common,
        name: "slow",
        basePath: "/slow",
        policy: { ...open, concurrency: { maxInFlight: 2, per: "instance", retryAfterSec: 3 }, timeoutMs: 60_000 },
      });
      const fast = await publishApi(plane, { ...common, name: "fast", basePath: "/fast", policy: open });
      const body = await publishApi(plane, {
        ...common,
        name: "body",
        basePath: "/body",
        policy: { ...open, concurrency: { maxInFlight: 1, per: "instance" } },
      });
      const one = await publishApi(plane, {
        ...common,
        name: "one",
        basePath: "/one",
        policy: { ...open, concurrency: { maxInFlight: 1, per: "instance" }, timeoutMs: 60_000 },
      });
      for (const api of [slow, fast, body, one]) norm.key(api.key!, `sk_dev_fixture_${api.name}`);
      await publishApi(plane, {
        ...common,
        name: "closed",
        basePath: "/closed",
        subscribe: false,
        policy: { ...open, ...key, concurrency: { maxInFlight: 1, per: "instance" } },
      });
      const { config } = await poll(plane);
      await writeFixture("concurrency", norm.document(config as unknown as Record<string, unknown>));
    } finally {
      plane.close();
    }

    // The instance ceiling is a fleet setting, so it needs a plane of its own: `plain` has no unit,
    // so only the instance ceiling can shed it, and `sick` shows which ceiling is checked first.
    const capped = makeCp();
    try {
      setFleetSettings(capped, { maxConcurrentRequests: 1 });
      const open = { rewrite: { stripBasePath: false } };
      const capNorm = new Normaliser();
      const plain = await publishApi(capped, { backendUrl: FIXTURE_ORIGIN, name: "plain", basePath: "/plain", policy: { ...open, timeoutMs: 60_000 } });
      const sick = await publishApi(capped, {
        backendUrl: FIXTURE_ORIGIN,
        name: "sick",
        basePath: "/sick",
        policy: { ...open, concurrency: { maxInFlight: 1, per: "instance" }, timeoutMs: 60_000 },
      });
      for (const api of [plain, sick]) capNorm.key(api.key!, `sk_dev_fixture_${api.name}`);
      const { config } = await poll(capped);
      await writeFixture("concurrency_capped", capNorm.document(config as unknown as Record<string, unknown>));
    } finally {
      capped.close();
    }
  });
});

describe("the policy lint warns about the trap it cannot enforce", () => {
  test("a route with no concurrency ceiling is warned about, with the arithmetic", () => {
    const warnings = lintDocument({ rewrite: { stripBasePath: true }, timeoutMs: 30_000 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("No concurrency limit");
    expect(warnings[0]).toContain("6000 requests held at once");
  });

  test("the default timeout is named as a default when no unit sets one", () => {
    expect(lintDocument({})[0]).toContain(`the default ${DEFAULT_TIMEOUT_MS} ms`);
  });

  test("attaching the ceiling clears the warning", () => {
    expect(
      lintDocument({
        "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
        concurrency: { maxInFlight: 64, per: "instance" },
      }),
    ).toEqual([]);
  });

  test("a ceiling on an open route is flagged, because the ceiling is then anyone's to consume", () => {
    const warnings = lintDocument({ concurrency: { maxInFlight: 64, per: "instance" } });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("any caller can consume the ceiling");
  });
});

describe("the concurrency unit is validated on write", () => {
  test("accepts a well-formed unit", () => {
    expect(validateUnit("concurrency", { maxInFlight: 64, per: "instance", retryAfterSec: 1 })).toEqual([]);
    expect(validateUnit("concurrency", { maxInFlight: 1, per: "instance" })).toEqual([]);
    expect(validateUnit("concurrency", { maxInFlight: 1, per: "instance", retryAfterSec: 0 })).toEqual([]);
  });

  test("rejects a limit that is not a usable integer", () => {
    expect(validateUnit("concurrency", { maxInFlight: 0, per: "instance" })[0]).toContain("maxInFlight");
    expect(validateUnit("concurrency", { maxInFlight: -1, per: "instance" })[0]).toContain("maxInFlight");
    expect(validateUnit("concurrency", { maxInFlight: 1.5, per: "instance" })[0]).toContain("maxInFlight");
    expect(validateUnit("concurrency", { maxInFlight: 1_000_000, per: "instance" })[0]).toContain(
      "maxInFlight",
    );
  });

  test("rejects a scope that is not implemented, and unknown fields", () => {
    expect(validateUnit("concurrency", { maxInFlight: 8, per: "fleet" })[0]).toContain("per");
    expect(validateUnit("concurrency", { maxInFlight: 8, per: "instance", queue: 10 })[0]).toContain(
      "unknown field",
    );
    expect(
      validateUnit("concurrency", { maxInFlight: 8, per: "instance", retryAfterSec: -1 })[0],
    ).toContain("retryAfterSec");
  });
});
