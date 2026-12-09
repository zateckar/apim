import { describe, expect, test } from "bun:test";
import { gatewayNamed, settingsInForce, uptimeMonitorOf } from "../src/views/GatewayDetailView.tsx";
import { initialLayer } from "../src/views/GatewaySettingsView.tsx";
import type { GatewayRow, SettingDef } from "../src/api.ts";

/**
 * The decisions behind one gateway's page: which row is the gateway, which uptime strip is its own,
 * where each setting in force comes from, and which layer the settings screen opens on when a gateway
 * links to it. The markup is not tested here; these are the answers the page shows.
 */

function row(environment: string, name: string): GatewayRow {
  return {
    environment,
    name,
    id: `${environment}-${name}-id`,
    adapter: "rust",
    label: null,
    publicUrl: null,
    intranetUrl: null,
    addresses: [],
    enforce: true,
    paused: false,
    replicas: 0,
    liveReplicas: 0,
    maxReplicas: 4,
    published: 0,
  };
}

describe("a gateway is found by its environment and its name", () => {
  test("the same name in two environments is two gateways", () => {
    const rows = [row("dev", "managed"), row("prod", "managed"), row("dev", "onprem")];
    expect(gatewayNamed(rows, "prod", "managed")?.environment).toBe("prod");
    expect(gatewayNamed(rows, "dev", "onprem")?.name).toBe("onprem");
  });

  test("a gateway that is not in the list is not guessed at", () => {
    expect(gatewayNamed([row("dev", "managed")], "dev", "missing")).toBeNull();
    expect(gatewayNamed([row("dev", "managed")], "test", "managed")).toBeNull();
  });
});

describe("a gateway's uptime strip is matched by its environment and name", () => {
  const monitor = (id: string, name: string) => ({
    id,
    name,
    host: null,
    buckets: [],
    availability: null,
    lastError: null,
  });
  const snapshot = {
    simulated: true,
    environments: [
      { environment: "dev", monitors: [monitor("apim-dev-managed", "managed")] },
      { environment: "prod", monitors: [monitor("apim-prod-managed", "managed")] },
    ],
  } as unknown as Parameters<typeof uptimeMonitorOf>[0];

  test("the strip is the one for this environment, not another environment's of the same name", () => {
    expect(uptimeMonitorOf(snapshot, "prod", "managed")?.id).toBe("apim-prod-managed");
  });

  test("no strip when the gateway has not reported, or nothing has loaded yet", () => {
    expect(uptimeMonitorOf(snapshot, "test", "managed")).toBeNull();
    expect(uptimeMonitorOf(null, "dev", "managed")).toBeNull();
  });
});

describe("the settings in force say which layer each value came from", () => {
  const defs: Record<string, SettingDef> = {
    concurrency: { env: "MAX_CONCURRENT", kind: "count", default: 100, label: "Concurrency", purpose: "Requests at once." },
    accessLog: { env: "ACCESS_LOG", kind: "flag", default: true, label: "Access log", purpose: "Records requests." },
  } as unknown as Record<string, SettingDef>;

  test("a value set on this gateway says so, and one it inherits names the layer above", () => {
    const rows = settingsInForce(
      defs,
      {
        concurrency: { value: 250, scope: "gateway" },
        accessLog: { value: true, scope: "environment" },
      } as never,
      "dev",
    );
    expect(rows.find((entry) => entry.key === "concurrency")).toMatchObject({ value: "250", from: "this gateway" });
    expect(rows.find((entry) => entry.key === "accessLog")).toMatchObject({ value: "On", from: "DEV" });
  });

  test("a setting nobody overrode is the built-in default, and a missing key is not shown as blank", () => {
    const rows = settingsInForce(defs, { concurrency: { value: 100, scope: null } } as never, "dev");
    expect(rows.find((entry) => entry.key === "concurrency")?.from).toBe("the built-in default");
    expect(rows.find((entry) => entry.key === "accessLog")).toMatchObject({ value: "On", from: "the built-in default" });
  });
});

describe("a gateway's settings link opens on that gateway's layer", () => {
  test("the layer in the address is the one the picker opens on", () => {
    expect(initialLayer("?layer=gateway:abc123")).toBe("gateway:abc123");
  });

  test("no layer in the address opens on the fleet, as the screen always did", () => {
    expect(initialLayer("")).toBe("fleet:");
    expect(initialLayer("?other=1")).toBe("fleet:");
  });
});
