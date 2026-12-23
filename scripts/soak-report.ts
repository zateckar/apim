// Independently reconcile the supervisor log against the intended schedule and
// the offline recovery result. A partial log is never a successful qualification.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const profiles: Record<string, number> = {
  denied: 401,
  "bad-request": 400,
  "bad-response": 502,
  validated: 200,
  read: 200,
  bulk: 200,
  quota: 200,
};
type Sample = { count: number; statuses: Record<string, number>; errors: number; ms: number[] };
type Client = {
  run: string;
  id: string;
  errors: number;
  missed: number;
  late: number;
  scheduled: number;
  attempts: number;
  seconds: number;
  origins: number;
  quota: number;
  covered: number;
  upstreams: Record<string, number>;
  profiles: Record<string, Sample>;
};
type Recovery = { verified: number; revisions: number; schema: number; admission: boolean };

export function reconcile(
  text: string,
  recovery: Recovery,
  seconds = 3600,
  families = 5000,
  local = 200,
  remote = 20,
) {
  const events = text
    .split(/\r?\n/)
    .filter((s) => s.startsWith('{"event":'))
    .map((s) => JSON.parse(s));
  const select = (name: string) => events.filter((e) => e.event === name);
  const one = (name: string) => {
    const selected = select(name);
    assert.equal(selected.length, 1, "Missing or repeated " + name);
    return selected[0];
  };
  const joined = one("joined"),
    final = one("PASS soak"),
    accounting = one("accounting");
  assert.equal(joined.routes, families * 3);
  assert.equal(joined.seconds, seconds);
  assert.equal(final.run, joined.run);
  assert.equal(final.seconds, seconds);
  assert.equal(final.report.revisions, families * 9);
  assert.equal(final.report.verified, families * 54);
  assert.equal(recovery.admission, false);
  for (const key of ["verified", "revisions", "schema"] as const)
    assert.equal(recovery[key], final.report[key], key);
  const edits = select("edit");
  assert.equal(edits.length, final.rounds);
  assert(edits.length >= Math.max(1, Math.floor(seconds / 120)));
  const stream = one("stream-complete");
  assert.equal(stream.ticks, seconds < 180 ? 6 : 120);
  assert(stream.served > 0);
  const memberships = select("membership").map((e) => e.active as number[]);
  assert.deepEqual(
    memberships.map((m) => m.length),
    [2, 1, 2],
  );
  const [before, during, after] = memberships;
  assert.deepEqual(
    before!.filter((port) => port !== stream.drained),
    during,
  );
  assert(after!.includes(during![0]!));
  const ports = new Set([...before!, ...after!].map((port) => "127.0.0.1:" + port));
  const clients = select("client") as Client[];
  assert.deepEqual(clients.map((c) => c.id).sort(), ["A", "B", "epsilon"]);
  let attempts = 0,
    quota = 0,
    origins = 0;
  const statuses: Record<string, number> = {};
  for (const c of clients) {
    assert.equal(c.run, joined.run);
    assert.equal(c.scheduled, (c.id === "epsilon" ? remote : local) * seconds);
    assert.equal(c.attempts, c.scheduled);
    assert.equal(c.errors, 0);
    assert.equal(c.missed, 0);
    assert(c.seconds >= seconds - 1);
    if (seconds >= 3600) assert.equal(c.covered, joined.routes - 1);
    assert.deepEqual(new Set(Object.keys(c.upstreams)), ports);
    assert.equal(
      Object.values(c.upstreams).reduce((a, b) => a + b, 0),
      c.attempts,
    );
    let received = 0;
    for (const [name, p] of Object.entries(c.profiles)) {
      const expected = profiles[name];
      assert(expected && p.count > 0 && p.errors === 0, name);
      assert.deepEqual(p.statuses, { [expected]: p.count });
      received += p.count;
      statuses[expected] = (statuses[expected] ?? 0) + p.count;
    }
    assert.equal(received, c.attempts);
    assert.equal(c.quota, c.profiles.quota!.count);
    assert.equal(c.origins, c.attempts - c.profiles.denied!.count - c.profiles["bad-request"]!.count);
    assert.equal(c.origins, accounting.origins[c.id]);
    attempts += c.attempts;
    quota += c.quota;
    origins += c.origins;
  }
  assert.equal(attempts, accounting.attempts);
  assert.equal(attempts + 1, accounting.telemetry);
  assert.equal(quota, accounting.quota);
  const diagnostic = select("metrics-check").length ? one("metrics-check") : undefined;
  if (diagnostic) {
    assert.equal(diagnostic.summary.requests, attempts + 1);
    assert.equal(diagnostic.summary.gatewayAttributed, attempts);
    assert.equal(diagnostic.summary.backendCount, origins);
    assert.deepEqual(diagnostic.statuses, { ...statuses, "200": statuses["200"]! + 1 });
    assert.equal(diagnostic.summary.ok, statuses["200"]! + 1);
    assert.equal(diagnostic.summary.gatewayRejections, attempts - statuses["200"]!);
    assert.equal(diagnostic.summary.upstreamErrors, 0);
  }
  const polls = text.match(/^independent polls (\d+) max ms (\d+)/m);
  assert(polls && Number(polls[1]) > 0 && Number(polls[2]) <= 10000);
  const range = (key: string) => [
    Math.min(...edits.map((e) => e[key])),
    Math.max(...edits.map((e) => e[key])),
  ];
  return {
    run: joined.run,
    seconds,
    attempts,
    origins,
    quota,
    statuses,
    telemetry: accounting.telemetry,
    edits: edits.length,
    dashboardMs: range("dashboardMs"),
    confirmedMs: range("confirmedMs"),
    polls: Number(polls[1]),
    slowestMs: Number(polls[2]),
    stream,
    peakKiB: accounting.peakKiB,
    core: accounting.core,
    metrics: accounting.metrics,
    metricsWal: accounting.metricsWal,
    metricsCheck: diagnostic,
    clients: clients.map((c) => ({
      id: c.id,
      attempts: c.attempts,
      late: c.late,
      covered: c.covered,
      readMs: c.profiles.read!.ms,
      validatedMs: c.profiles.validated!.ms,
      bulkMs: c.profiles.bulk?.ms,
    })),
  };
}

if (import.meta.main) {
  const [, , log, recovery, ...args] = Bun.argv;
  assert(
    log && recovery,
    "Pass the supervisor log and recovery JSON, then optional seconds, families, local and remote rates",
  );
  console.log(
    JSON.stringify(
      reconcile(readFileSync(log, "utf8"), JSON.parse(readFileSync(recovery, "utf8")), ...args.map(Number)),
      null,
      2,
    ),
  );
}
