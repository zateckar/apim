import { expect, test } from "bun:test";
import { waitDrained, type InstanceReport } from "../realworld/wait-drained.ts";

function listener(health: () => { name?: string; open?: number; inFlight?: number } = () => ({})) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      const row = health();
      return Response.json({
        name: row.name ?? "one",
        runId: "boot",
        telemetry: { enabled: true },
        process: { inFlight: row.inFlight ?? 0 },
        streams: { open: row.open ?? 0 },
      });
    },
  });
}

function report(observation: string, held = 0, queued = 0, usageQueued?: number): InstanceReport {
  return {
    name: "one",
    revoked: false,
    stale: false,
    lastSeenAt: observation,
    process: { runId: "boot", telemetrySeriesHeld: held, quotaReportQueued: queued, usageQueued },
  };
}

test("a managed replacement waits for a new idle observation and all reporting queues", async () => {
  const gateway = listener();
  const observations = [
    report("first"),
    report("first"),
    report("next", 1),
    report("again", 0, 1),
    report("usage", 0, 0, 1),
    report("empty", 0, 0, 0),
  ];
  try {
    await waitDrained("one", gateway.port!, async () => ({ items: [observations.shift()!] }), 9000);
    expect(observations).toHaveLength(0);
  } finally {
    await gateway.stop(true);
  }
}, 11000);

test("active requests and upgraded streams prevent a stop even with empty report queues", async () => {
  let reads = 0;
  const gateway = listener(() => (++reads === 1 ? { inFlight: 1 } : { open: 1 }));
  try {
    let calls = 0;
    await expect(
      waitDrained(
        "one",
        gateway.port!,
        async () => {
          calls++;
          return { items: [report("idle")] };
        },
        1500,
      ),
    ).rejects.toThrow("Leaving it drained");
    expect(reads).toBeGreaterThan(1);
    expect(calls).toBe(0);
  } finally {
    await gateway.stop(true);
  }
});

test("a stale, revoked or replaced instance is not proof of a completed drain", async () => {
  const gateway = listener();
  try {
    for (const row of [
      { ...report("t"), stale: true },
      { ...report("t"), revoked: true },
      { ...report("t"), process: { runId: "previous" } },
    ]) {
      await expect(waitDrained("one", gateway.port!, async () => ({ items: [row] }))).rejects.toThrow(
        "no current",
      );
    }
  } finally {
    await gateway.stop(true);
  }
});
