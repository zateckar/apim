import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildConfig } from "../control-plane/src/config-build.ts";
import { fleetApplied } from "../control-plane/src/operations.ts";
import { readSettingOverrides, settingsFor } from "../control-plane/src/settings.ts";
import { GATEWAY_SETTING_DEFS } from "../shared/gateway-settings.ts";
import { makeCp, poll, publishApi, setFleetSettings, type TestCp } from "./helpers.ts";
import { FIXTURE_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";

/**
 * Gateway settings, end to end: the three layers in the database, the resolved block in the
 * configuration document, and a running gateway applying it without a restart.
 *
 * `test/gateway-settings.test.ts` holds the resolver on its own. What is here is everything that
 * needs a control plane, a gateway, or both.
 */

let cp: TestCp;
let admin: string;
let member: string;

/** The gateway `TARGETS_FILE` starts DEV with, which every seeded replica belongs to. */
function devGateway(): { id: string; name: string } {
  return cp.app.db
    .query<{ id: string; name: string }, []>(
      "SELECT id, name FROM target WHERE environment = 'dev' ORDER BY name",
    )
    .get()!;
}

async function addGateway(name: string): Promise<string> {
  const response = await cp.call("POST", "/api/gateways", {
    body: { environment: "dev", name },
    cookie: admin,
  });
  expect(response.status).toBe(201);
  return cp.app.db
    .query<{ id: string }, [string]>("SELECT id FROM target WHERE environment = 'dev' AND name = ?")
    .get(name)!.id;
}

function patch(body: unknown, cookie = admin) {
  return cp.call("PATCH", "/api/gateway-settings", { body, cookie });
}

beforeEach(async () => {
  cp = makeCp();
  admin = await cp.login("alice");
  member = await cp.login("pavel");
});

afterEach(() => {
  cp.close();
});

describe("the settings endpoints", () => {
  test("anybody may read the model, and it carries the table, the layers and the gateways", async () => {
    const response = await cp.call("GET", "/api/gateway-settings", { cookie: member });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      defs: Record<string, { env: string; label: string }>;
      scopes: string[];
      environments: string[];
      gateways: Array<{ id: string; environment: string; name: string }>;
      overrides: unknown[];
      effective: {
        fleet: Record<string, { value: unknown; scope: string | null }>;
        environments: Record<string, unknown>;
        gateways: Record<string, unknown>;
      };
    };
    expect(body.scopes).toEqual(["fleet", "environment", "gateway"]);
    expect(body.defs.maxBodyBytes!.env).toBe("MAX_BODY_BYTES");
    expect(body.environments).toContain("dev");
    expect(body.gateways.some((gateway) => gateway.environment === "dev")).toBe(true);
    expect(body.overrides).toEqual([]);
    // Every layer resolves to something, so the screen never has a blank field to explain.
    expect(body.effective.fleet.maxBodyBytes).toEqual({
      value: GATEWAY_SETTING_DEFS.maxBodyBytes.default,
      scope: null,
    });
    expect(Object.keys(body.effective.gateways)).toContain(devGateway().id);
  });

  test("writing is admin-only", async () => {
    const refused = await patch(
      { scope: "fleet", scopeId: "", values: { maxBodyBytes: 65536 } },
      member,
    );
    expect(refused.status).toBe(403);
    expect((await refused.json()).detail).toContain("admin-only");
    expect(readSettingOverrides(cp.app.db)).toEqual([]);
  });

  test("a value outside its bounds is refused, naming the setting and the variable", async () => {
    const response = await patch({
      scope: "fleet",
      scopeId: "",
      values: { validatePoolSize: 9999 },
    });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain(
      "validatePoolSize (VALIDATE_POOL_SIZE): expected 1–256",
    );
    // Refused as a whole: nothing lands, so a screen's worth of edits is never half-applied.
    expect(readSettingOverrides(cp.app.db)).toEqual([]);
  });

  test("a set is all-or-nothing", async () => {
    const response = await patch({
      scope: "fleet",
      scopeId: "",
      values: { maxBodyBytes: 65536, validatePoolSize: 0 },
    });
    expect(response.status).toBe(400);
    expect(readSettingOverrides(cp.app.db)).toEqual([]);
  });

  test("a removed setting is refused as not a setting, and nothing lands with it", async () => {
    // validateQueueDepth and artifactCacheMaxBytes were removed: the key is no longer in the table,
    // so the same refusal as any other unknown key applies, and the rest of the set is not applied.
    const response = await patch({
      scope: "fleet",
      scopeId: "",
      values: { maxBodyBytes: 65536, validateQueueDepth: 0 },
    });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("validateQueueDepth is not a gateway setting");
    expect(readSettingOverrides(cp.app.db)).toEqual([]);
  });

  test("a scope id that names nothing is refused rather than stored", async () => {
    const badEnvironment = await patch({
      scope: "environment",
      scopeId: "staging",
      values: { telemetry: false },
    });
    expect(badEnvironment.status).toBe(400);
    expect((await badEnvironment.json()).detail).toContain("not an environment in PROMOTION_CHAIN");

    const badGateway = await patch({
      scope: "gateway",
      scopeId: "tgt_nope",
      values: { telemetry: false },
    });
    expect(badGateway.status).toBe(400);
    expect((await badGateway.json()).detail).toContain("not a gateway");

    const fleetWithId = await patch({
      scope: "fleet",
      scopeId: "dev",
      values: { telemetry: false },
    });
    expect(fleetWithId.status).toBe(400);
    expect((await fleetWithId.json()).detail).toContain("takes no scope id");
  });

  test("an unknown setting is refused and the message lists the ones that exist", async () => {
    const response = await patch({ scope: "fleet", scopeId: "", values: { turboMode: 1 } });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("turboMode is not a gateway setting");
    expect((await patch({ scope: "sideways", scopeId: "", values: {} })).status).toBe(400);
  });

  test("null clears an override, and the layer below is inherited again", async () => {
    await patch({ scope: "fleet", scopeId: "", values: { jwksMinRefetchSec: 300 } });
    await patch({ scope: "environment", scopeId: "dev", values: { jwksMinRefetchSec: 30 } });
    const gateway = devGateway();
    expect(settingsFor(cp.app.db, { environment: "dev", targetId: gateway.id }).jwksMinRefetchSec).toBe(30);

    const cleared = await patch({
      scope: "environment",
      scopeId: "dev",
      values: { jwksMinRefetchSec: null },
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ changed: [], cleared: ["jwksMinRefetchSec"] });
    expect(settingsFor(cp.app.db, { environment: "dev", targetId: gateway.id }).jwksMinRefetchSec).toBe(300);
  });

  test("a write is audited, and the entry names a sensitive setting as sensitive", async () => {
    await patch({ scope: "fleet", scopeId: "", values: { accessLog: false, maxBodyBytes: 65536 } });
    const audit = cp.app.db
      .query<{ action: string; subject: string; detail: string }, []>(
        "SELECT action, subject, detail FROM audit WHERE action = 'gateway-settings.write'",
      )
      .all();
    expect(audit).toHaveLength(1);
    expect(audit[0]!.subject).toBe("fleet:*");
    const detail = JSON.parse(audit[0]!.detail) as {
      set: Record<string, unknown>;
      sensitive: string[];
    };
    expect(detail.set).toEqual({ accessLog: false, maxBodyBytes: 65536 });
    // The access log is a compliance record, so turning it off is the event worth finding later.
    expect(detail.sensitive).toEqual(["accessLog"]);
  });

  test("removing a gateway takes its overrides with it", async () => {
    const id = await addGateway("onprem");
    await patch({ scope: "gateway", scopeId: id, values: { maxConcurrentRequests: 256 } });
    expect(readSettingOverrides(cp.app.db)).toHaveLength(1);

    const removed = await cp.call("DELETE", "/api/gateways/dev/onprem", { cookie: admin });
    expect(removed.status).toBe(200);
    // Otherwise the next gateway to be handed this id would inherit a stranger's ceiling.
    expect(readSettingOverrides(cp.app.db)).toEqual([]);
  });
});

describe("the configuration document", () => {
  test("carries the settings resolved for the gateway that asked", async () => {
    const managed = devGateway();
    const onprem = await addGateway("onprem");
    await patch({ scope: "fleet", scopeId: "", values: { maxConcurrentRequests: 4096 } });
    await patch({ scope: "gateway", scopeId: onprem, values: { maxConcurrentRequests: 512 } });

    const forManaged = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config, managed.id);
    const forOnprem = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config, onprem);
    expect(forManaged.settings.maxConcurrentRequests).toBe(4096);
    expect(forOnprem.settings.maxConcurrentRequests).toBe(512);
    // Two gateways in one environment, two documents, and the difference is visible in the digest
    // — which is what makes convergence trackable without a second mechanism.
    expect(forManaged.digest).not.toBe(forOnprem.digest);
  });

  test("the TLS key exchange is chosen per environment and refused when it names no policy", async () => {
    const gateway = devGateway();
    expect(buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config, gateway.id).settings.tlsKeyExchange).toBe(
      "hybrid-preferred",
    );
    const refused = await patch({ scope: "environment", scopeId: "dev", values: { tlsKeyExchange: "x25519" } });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("expected one of hybrid-preferred, hybrid-only, classical");
    expect((await patch({ scope: "environment", scopeId: "dev", values: { tlsKeyExchange: "hybrid-only" } })).status).toBe(200);
    expect(buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config, gateway.id).settings.tlsKeyExchange).toBe(
      "hybrid-only",
    );
    // Cleared, the layer above — here the build's default — applies again.
    await patch({ scope: "environment", scopeId: "dev", values: { tlsKeyExchange: null } });
    expect(buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config, gateway.id).settings.tlsKeyExchange).toBe(
      "hybrid-preferred",
    );
  });

  test("a settings change is a new digest, so the fleet view already tracks it", () => {
    const gateway = devGateway();
    const before = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config, gateway.id);
    setFleetSettings(cp, { responseCacheMaxEntries: 50 });
    const after = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config, gateway.id);
    expect(after.digest).not.toBe(before.digest);
    expect(after.settings.responseCacheMaxEntries).toBe(50);
  });
});

describe("a running gateway", () => {
  test("the document carries a changed setting on the next poll", async () => {
    await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      basePath: "/petstore",
      policy: { rewrite: { stripBasePath: true } },
    });
    expect((await poll(cp)).config!.settings.maxBodyBytes).toBe(GATEWAY_SETTING_DEFS.maxBodyBytes.default);

    setFleetSettings(cp, { maxBodyBytes: 1024 });
    // The gateway's half (the 413 on the next poll, and the live components following the document) is
    // data-plane-rust/src/tests/gateway_settings.rs, on the documents the producer below writes.
    expect((await poll(cp)).config!.settings.maxBodyBytes).toBe(1024);
  });

  test("a setting of the only gateway's own still converges", async () => {
    await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      basePath: "/petstore",
      policy: { rewrite: { stripBasePath: true } },
    });
    const gateways = cp.app.db
      .query<{ id: string }, []>("SELECT id FROM target WHERE environment = 'dev'")
      .all();
    expect(gateways).toHaveLength(1);
    // The fixture's second replica acknowledged once and will not poll again; only the running one
    // is under test.
    cp.app.db.run(
      "UPDATE gateway_instance SET revoked_at = ? WHERE target_id = ? AND name <> 'dev-1'",
      [new Date().toISOString(), gateways[0]!.id],
    );
    await patch({ scope: "gateway", scopeId: gateways[0]!.id, values: { maxConcurrentRequests: 512 } });
    const applied = await poll(cp);
    expect(applied.config!.settings.maxConcurrentRequests).toBe(512);
    // A replica reports the digest it has activated on the poll after it activated it.
    await poll(cp, { activeDigest: applied.config!.digest });

    // The environment-wide document has no gateway layer, so it differs from what the replica
    // runs. Both checks used to compare against it when there was one gateway, and read the
    // replica as behind forever (real-world run, 2026-12-08).
    const health = (await (
      await cp.call("GET", "/api/targets/dev/health", { cookie: admin })
    ).json()) as { inSync: boolean; gateways: Array<{ inSync: boolean }> };
    expect(health.gateways[0]!.inSync).toBe(true);
    expect(health.inSync).toBe(true);
    expect(fleetApplied(cp.app, "dev")).toBe(true);
  });

  test("comes back on the fleet's settings after a restart during an outage", async () => {
    // The gateway's half (a restarted instance with the control plane down serves on the settings it saved)
    // is data-plane-rust/src/tests/gateway_settings.rs. Here: the fleet's settings are what it is handed.
    await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      basePath: "/petstore",
      policy: { rewrite: { stripBasePath: true } },
    });
    setFleetSettings(cp, { responseCacheMaxEntries: 7, telemetry: false });
    const { config } = await poll(cp);
    expect(config!.settings.responseCacheMaxEntries).toBe(7);
    expect(config!.settings.telemetry).toBe(false);
  });

  test("the documents the Rust gateway loads: the defaults, a changed body cap, and the fleet settings", async () => {
    const published = await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      name: "settings",
      basePath: "/petstore",
      policy: { rewrite: { stripBasePath: true } },
    });
    const norm = new Normaliser();
    norm.key(published.key!, "sk_dev_fixture_settings");
    const document = async () => norm.document((await poll(cp)).config as unknown as Record<string, unknown>);

    await writeFixture("gateway_settings", await document(), "test/gateway-settings-api.test.ts");
    setFleetSettings(cp, { maxBodyBytes: 1024 });
    await writeFixture("gateway_settings_phase1", await document(), "test/gateway-settings-api.test.ts");
    setFleetSettings(cp, { responseCacheMaxEntries: 7, telemetry: false });
    await writeFixture("gateway_settings_phase2", await document(), "test/gateway-settings-api.test.ts");
  });
});
