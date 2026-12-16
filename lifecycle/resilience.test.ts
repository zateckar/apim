import { expect, test } from "bun:test";
import { op, publish, SAMPLE_OPENAPI, startWorld, subscribe } from "./api.ts";
import { Gateway, upstream, waitFor } from "./harness.ts";

const duration = Number(process.env.LIFECYCLE_LOAD_SEC || 1);
if (!Number.isInteger(duration) || duration < 1 || duration > 3600) throw new Error("Invalid load duration");

test("replica churn under traffic and expiry after control loss", async () => {
  const env = { GATEWAY_MAX_UNCONFIRMED_SEC: "5" };
  const world = await startWorld({ gatewayEnv: env });
  const origin = upstream();
  let replica: Gateway | undefined;
  let stop = false;
  let total = 0;
  try {
    const api = await publish(world, {
      name: "resilience", spec: SAMPLE_OPENAPI("resilience", { "/ping": { get: op("ping") } }),
      binding: { urls: [origin.url] },
      policy: { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" } },
    });
    const key = await subscribe(world, api.productId);
    const call = (base: string, authorized = true) => fetch(base + api.basePath + "/ping", {
      headers: authorized ? { "x-api-key": key.primaryKey } : {},
      signal: AbortSignal.timeout(5000),
    });
    const name = "dev-rolling";
    const { token } = await world.admin.post<{token: string}>("/api/targets/dev/instances", { name });
    const start = () => Gateway.start(world.cp, { name, environment: "dev", token, env });
    replica = await start();
    const entry = world.entry("dev");
    const until = performance.now() + duration * 1000;
    async function traffic() {
      do {
        const batch = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
          const response = await call(entry, i !== 0);
          if (!i) {
            await response.arrayBuffer();
            return response.status === 401;
          }
          return response.status === 200 && (await response.json()).path.endsWith("/ping");
        }));
        if (batch.some(ok => !ok)) throw new Error("Unexpected status or origin during replica replacement");
        total += batch.length;
        origin.requests.length = 0;
      } while (!stop && performance.now() < until);
    }
    async function replace() {
      do {
        await replica!.stop();
        replica = await start();
        await waitFor("replacement to converge", () => replica!.ready());
        const response = await call(replica.url);
        expect(response.status).toBe(200);
        await response.arrayBuffer();
        if (duration > 5) await Bun.sleep(5000);
      } while (!stop && performance.now() < until);
    }
    const jobs = [traffic(), replace()];
    try { await Promise.all(jobs); }
    finally { stop = true; await Promise.allSettled(jobs); }
    console.log("Requests checked during replacement", total);
    expect(total).toBeGreaterThan(0);
    await world.cp.proc.stop();
    const first = world.gateways.dev![0]!;
    await waitFor("expired live confirmation", async () => !(await first.ready()), { timeoutMs: 15000 });
    expect((await call(entry)).status).toBe(503);
    expect((await first.health()).admissionBlocked).toContain("confirmation");
  } finally {
    await replica?.stop();
    await world.stop();
    origin.stop();
  }
}, (duration + 60) * 1000);

test("a local standby waits for process exit and recovers the last committed publish", async () => {
  const world = await startWorld({front:false});
  const standby = world.cp.standby();
  const origin = upstream();
  try {
    await waitFor("exclusive writer contention", async () => {
      if (standby.exited) throw new Error(standby.output());
      return standby.output().includes("Waiting for the local writer lock");
    }, {timeoutMs: 5000});
    const api = await publish(world, {
      name: "recovery", spec: SAMPLE_OPENAPI("recovery", { "/ping": { get: op("ping") } }),
      binding: {urls:[origin.url]},
      policy: { "auth.subscriptionKey": { in:"header", name:"X-Api-Key" } },
    });
    expect(standby.exited).toBe(false);
    const start = performance.now();
    await world.cp.proc.crash();
    await world.cp.ready(standby);
    const routes = await world.publisher.get<{items: {basePath: string}[]}>(`/api/resources/${api.resourceId}/routes`);
    expect(routes.items.some(r => r.basePath === api.basePath)).toBe(true);
    console.log("Standby recovered committed route and session in ms", Math.ceil(performance.now()-start));
  } finally {
    await standby.stop();
    await world.stop();
    origin.stop();
  }
});
