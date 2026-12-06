import assert from "node:assert/strict";
import { Control } from "../estate.ts";

const enabled = process.argv[2] === "on";
const key = process.argv[3] ?? "serverTiming";
assert((enabled || process.argv[2] === "off") && (key === "serverTiming" || key === "accessLog"),
  "usage: gateway-timing.ts on|off [serverTiming|accessLog]");
const defaultEnabled = key === "accessLog";
const admin = new Control();
await admin.login("alice");
await admin.request("PATCH", "/api/gateway-settings", { scope: "fleet", values: { [key]: enabled === defaultEnabled ? null : enabled } });
const deadline = Date.now() + 120_000;
while (Date.now() < deadline) {
  const states = await Promise.all([19181, 19182].map(async port => {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) });
    return response.json();
  })).catch(() => []);
  if (states.length === 2 && states.every(state => state.settings?.[key] === enabled && state.routes === 1000)) {
    console.log(JSON.stringify({ [key]: enabled, digests: states.map(state => state.configDigest), at: new Date().toISOString() }));
    process.exit(0);
  }
  await Bun.sleep(300);
}
throw new Error("both gateways did not apply the timing setting");
