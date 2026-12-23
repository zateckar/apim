// Run only after observed withdrawal at the edge. Stopping a gateway ends its
// poller and closes upgraded streams even when the container has ample stop time.
import { existsSync, readFileSync } from "node:fs";
import { Client, endpointFromEnv } from "./client.ts";

export type InstanceReport = {
  name: string;
  revoked: boolean;
  stale: boolean;
  lastSeenAt: string | null;
  process: {
    runId?: string;
    quotaReportQueued?: number;
    usageQueued?: number;
    telemetrySeriesHeld?: number;
    telemetrySeriesLimit?: number;
  } | null;
};
type Health = {
  name: string;
  runId: string;
  process: { inFlight: number };
  streams: { open: number };
  telemetry: { enabled: boolean };
};

export async function waitDrained(
  name: string,
  port: number,
  list: () => Promise<{ items: InstanceReport[] }>,
  timeoutMs = 300_000,
) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid private gateway port");
  const deadline = performance.now() + timeoutMs;
  let previous: string | null = null;
  let idleSince = 0;
  let runId: string | undefined;
  while (performance.now() < deadline) {
    const response = await fetch("http://127.0.0.1:" + port + "/healthz", {
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!response.ok) throw Error(name + " failed the private drain check");
    const health = (await response.json()) as Health;
    if (health.name !== name || !health.runId || (runId && runId !== health.runId))
      throw Error(name + " changed process during drain");
    runId = health.runId;
    if (health.process.inFlight === 0 && health.streams.open === 0) {
      const instance = (await list()).items.find(
        (i) => i.name === name && !i.revoked && i.process?.runId === runId,
      );
      const gauges = instance?.process;
      if (!instance || instance.stale || !instance.lastSeenAt || !gauges)
        throw Error(name + " has no current control-plane report");
      if (previous === null) {
        previous = instance.lastSeenAt;
        idleSince = performance.now();
      } else if (instance.lastSeenAt !== previous && performance.now() < deadline) {
        if (
          gauges.quotaReportQueued === 0 &&
          (gauges.usageQueued ?? 0) === 0 &&
          (!health.telemetry.enabled || gauges.telemetrySeriesHeld === 0)
        )
          return;
        if (
          gauges.usageQueued === undefined &&
          gauges.telemetrySeriesLimit === undefined &&
          gauges.quotaReportQueued === undefined &&
          gauges.telemetrySeriesHeld === undefined &&
          performance.now() - idleSince >= 65_000
        ) {
          console.warn(name + " has no backlog gauges. Idle for 65 seconds, final reports unverified.");
          return;
        }
      }
    } else {
      previous = null;
    }
    await Bun.sleep(1000);
  }
  throw Error(name + " still has work or unconfirmed reports. Leaving it drained.");
}

if (import.meta.main) {
  const [, , environment, name, port] = Bun.argv;
  if (!environment || !name || !port) throw Error("Expected environment, name and private port");
  const file = process.env.RW_ADMIN_PASSWORD_FILE ?? "/secrets/admin-password";
  const password = readFileSync(existsSync(file + ".current") ? file + ".current" : file, "utf8").trim();
  const client = await Client.signIn(endpointFromEnv(), process.env.RW_ADMIN_USER ?? "rwadmin", password);
  await waitDrained(name, Number(port), () =>
    client.get("/api/targets/" + encodeURIComponent(environment) + "/instances"),
  );
}
