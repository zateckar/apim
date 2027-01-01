import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { assertGatewayUrlsAllowed, type CpConfig, loadConfig } from "../control-plane/src/config.ts";
import { checkEgress, setResolverForTests } from "../control-plane/src/egress.ts";

/** `config/production` is what a deployment copies, so it has to load and to deny what it says it denies. */
const root = new URL("../config/production/", import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1");
const before = { INTEGRATIONS_FILE: process.env.INTEGRATIONS_FILE, TARGETS_FILE: process.env.TARGETS_FILE };
let config: CpConfig;

beforeAll(() => {
  process.env.INTEGRATIONS_FILE = `${root}integrations.json`;
  process.env.TARGETS_FILE = `${root}targets.json`;
  config = loadConfig({ authProviders: ["local"], promotionChain: ["dev", "test", "prod"] });
});
afterAll(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const withGateway = (url: string): CpConfig => ({
  ...config,
  targets: [{ ...config.targets[0]!, config: { gatewayUrls: [{ label: "dev-1", url }] } }],
});

describe("the production configuration samples", () => {
  test("one gateway per stage, public over HTTPS, with NGINX limits checked", () => {
    expect(config.targets.map((target) => target.environment)).toEqual(["dev", "test", "prod"]);
    for (const target of config.targets) {
      expect(target.publicUrl).toStartWith("https://");
      expect(target.config?.nginx).not.toBe(false);
    }
  });

  test("a flush interval no timer can keep is refused by name", () => {
    const load = (over: Partial<CpConfig>) => () => loadConfig({ authProviders: ["local"], promotionChain: ["dev", "test", "prod"], ...over });
    for (const [key, name] of [["telemetryFlushIntervalSec", "TELEMETRY_FLUSH_INTERVAL_SEC"], ["usageFlushIntervalSec", "USAGE_FLUSH_INTERVAL_SEC"]] as const) {
      for (const seconds of [0, 2_147_484]) expect(load({ [key]: seconds })).toThrow(`${name} must be between 1 and 2147483`);
      for (const seconds of [1, 2_147_483]) expect(load({ [key]: seconds })()[key]).toBe(seconds);
    }
  });

  test("loopback and the metadata service are denied, private backends are not", async () => {
    const check = (url: string) => checkEgress(url, "backend", { integrations: config.integrations });
    for (const url of ["http://127.0.0.1:8080", "http://169.254.169.254/", "http://0.0.0.0/"]) {
      expect(await check(url), url).toHaveLength(1);
    }
    expect(await check("http://10.1.2.3/")).toEqual([]);
  });

  test("a gateway that has no address yet does not stop the control plane, a denied one does", async () => {
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    await assertGatewayUrlsAllowed(withGateway("http://gateway.invalid:8081"));
    expect(warned.mock.calls.flat().join()).toContain('dev gateway "dev-1"');
    warned.mockRestore();
    await expect(assertGatewayUrlsAllowed(withGateway("http://127.0.0.1:8081"))).rejects.toThrow(/denied range/);
  });

  test("a resolver that does not answer holds the start for a second, not for each gateway in turn", async () => {
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    setResolverForTests(() => new Promise(() => {}));
    try {
      const urls = [1, 2, 3].map((n) => ({ label: `dev-${n}`, url: `http://gateway-${n}.internal:8081` }));
      const started = performance.now();
      await assertGatewayUrlsAllowed({ ...config, targets: [{ ...config.targets[0]!, config: { gatewayUrls: urls } }] });
      expect(performance.now() - started).toBeLessThan(2500);
      expect(warned.mock.calls.flat().filter((line) => String(line).includes("within a second"))).toHaveLength(3);
    } finally {
      setResolverForTests(null);
      warned.mockRestore();
    }
  });
});
