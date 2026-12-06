import assert from "node:assert/strict";
import { Control } from "./estate.ts";

const budgetMiB = Number(process.argv[2]);
const port = Number(process.argv[3]);
const readOnly = process.argv[4] === "read";
assert(Number.isInteger(budgetMiB) && budgetMiB >= 1 && budgetMiB <= 8192);
assert(Number.isInteger(port) && port > 0 && port <= 65535);
const ready = async () => {
  const response = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(2000) });
  assert(response.ok);
  return response.json() as Promise<{ configDigest: string; fullySupportedRoutes: number; runId: string }>;
};
const before = await ready();
const admin = new Control();
await admin.login("alice");
const bytes = budgetMiB * 1024 * 1024;
if (!readOnly) {
  await admin.request("PATCH", "/api/gateway-settings", { scope: "fleet", values: { blockingBufferBudgetBytes: bytes } });
}
const target = await (await admin.request("GET", "/api/targets/dev/health")).json() as {
  instances: { name: string; gateway: string; targetId: string; revoked: boolean }[];
  gateways: { name: string; configDigest: string }[];
};
const instance = target.instances.find(instance => instance.name === "rust-primary-strict" && !instance.revoked);
assert(instance, "control plane did not report the gateway instance");
const expected = target.gateways.find(gateway => gateway.name === instance?.gateway)?.configDigest;
assert(expected, "control plane did not report the buffer settings digest");
const settings = await (await admin.request("GET", "/api/gateway-settings")).json() as {
  effective: { gateways: Record<string, { blockingBufferBudgetBytes: { value: number } }> };
};
assert.equal(settings.effective.gateways[instance.targetId]?.blockingBufferBudgetBytes.value, bytes);
const deadline = Date.now() + 120_000;
while (Date.now() < deadline) {
  const status = await ready().catch(() => undefined);
  if (status?.configDigest === expected && status.fullySupportedRoutes === 1000 && status.runId === before.runId) {
    console.log(JSON.stringify({ blockingBufferBudgetBytes: bytes, ...status }));
    process.exit(0);
  }
  await Bun.sleep(200);
}
throw new Error("gateway did not apply the buffer budget");
