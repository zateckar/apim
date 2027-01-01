/**
 * The migration as an operator runs it, command by command, against a real gateway process. Linux only,
 * like the gateway: `APIM_GATEWAY_BIN=<binary> bun migration/test/gateway.ts` in the WSL lab.
 *
 * It starts its own control plane, gateway and backend on free ports and removes them at the end.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlane, Gateway } from "../../lifecycle/harness.ts";
import { Arm } from "../azure.ts";
import { exportSnapshot } from "../export.ts";
import { fakeAzure, keyOf, SERVICE } from "./source.ts";

const data = mkdtempSync(join(tmpdir(), "apim-migration-"));
const calls: Array<{ path: string; key: string | null; old: string | null }> = [];
const backend = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    calls.push({ path: new URL(request.url).pathname, key: request.headers.get("x-api-key"), old: request.headers.get("ocp-apim-subscription-key") });
    return Response.json({ ok: true });
  },
});
const fake = `http://127.0.0.1:${backend.port}`;
const cp = await ControlPlane.start();
const stops: Array<() => Promise<unknown>> = [() => cp.stop()];

async function migrate(expected: number, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["bun", "migration/migrate.ts", ...args, "--data", data, "--decisions", join(data, "decisions.json")], {
    env: { ...process.env, PORTAL_PUBLIC_URL: cp.publicUrl, PORTAL_USER: "alice" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  assert.equal(await proc.exited, expected, `${args[0]}:\n${text}`);
  console.log(`ok   ${args.join(" ").slice(0, 90)}`);
  return text;
}

try {
  const admin = await cp.login("alice");
  const minted = await admin.post<{ token: string }>("/api/targets/dev/instances", { name: "rehearsal" });
  const gateway = await Gateway.start(cp, { environment: "dev", name: "rehearsal", token: minted.token });
  stops.unshift(() => gateway.stop());

  const { snapshot, secrets } = await exportSnapshot(new Arm({ service: SERVICE, token: "t", fetch: fakeAzure().fetch }), { secrets: true });
  writeFileSync(join(data, "snapshot.json"), JSON.stringify(snapshot));
  writeFileSync(join(data, "secrets.json"), JSON.stringify(secrets));
  writeFileSync(join(data, "leads-v2.json"), snapshot.apis.find((api) => api.id === "leads-v2")!.definition!.replace("/*", "/leads"));
  writeFileSync(join(data, "decisions.json"), JSON.stringify({
    gateways: { managed: "local" },
    applications: { orders: { id: "application_orders" } },
    apis: { legacy: { path: "/sales/crm/leads/legacy" }, "leads-v2": { definition: "leads-v2.json" } },
  }));

  const portal = ["--portal", cp.url, "--fake-backend", fake];
  await migrate(0, "plan");
  assert.match(await migrate(1, "apply", "--portal", cp.url, "--strict"), /wait for a decision/);
  await migrate(0, "apply", ...portal, "--write");
  assert.match(await migrate(0, "apply", ...portal, "--write"), /0 created, 0 updated/);

  const stores = ["--db", join(cp.dir, "apim.sqlite"), "--kek", join(cp.dir, "kek.key")];
  assert.match(await migrate(1, "import-keys", ...stores, "--write"), /writer lock/);
  await cp.proc.stop();
  assert.match(await migrate(0, "import-keys", ...stores), /4 subscriptions would be given/);
  assert.match(await migrate(0, "import-keys", ...stores, "--write"), /4 subscriptions were given/);
  const again = cp.standby();
  stops.unshift(() => again.stop());
  await cp.ready(again);

  // The gateway takes the new keys at its next poll.
  const address = `${gateway.url}/sales/crm/leads/leads/v1/leads/7`;
  const call = (key: string) => fetch(address, { headers: { "Ocp-Apim-Subscription-Key": key } });
  const key = keyOf("parts-leads-v1-00000001", "primary");
  for (let left = 60; (await call(key)).status !== 200; left--) {
    assert.ok(left > 0, "the gateway never took the old key");
    await Bun.sleep(500);
  }
  assert.deepEqual(calls.at(-1), { path: "/leads/7", key: "the-crm-secret", old: null });
  assert.equal((await call("not-a-key")).status, 401);
  console.log("ok   an old key in the old header reaches the backend with the backend's own secret");

  const before = calls.length;
  assert.match(await migrate(0, "verify", ...portal, "--gateway", gateway.url), /10 answers as expected, 0 not/);
  assert.equal(calls.length, before, "verify called a backend");
  console.log("ok   verify reached no backend");
} finally {
  for (const stop of stops) await stop().catch(() => {});
  backend.stop(true);
  rmSync(data, { recursive: true, force: true });
}
