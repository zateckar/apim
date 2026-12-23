// Hourly verification driver adapted from tools/production-validation/estate-soak.ts (a9dcbb0).
// Only loopback ingress is supported. A remote worker uses a loopback SSH forward.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const smallJson = JSON.stringify({ id: 1, title: "issue", rows: [] });
const largeJson = JSON.stringify({
  id: 1,
  title: "issue",
  rows: Array.from({ length: 2048 }, (_, id) => ({ id, message: "x".repeat(224) })),
});
interface Stats {
  count: number;
  errors: number;
  limited: number;
  failures: Record<string, number>;
  histogram: Record<number, number>;
  ttfb: Record<number, number>;
  statuses: Record<string, number>;
  firstErrors: string[];
  bytes: number;
}
type Metrics = Record<string, Stats>;
export const blank = (): Stats => ({
  count: 0,
  errors: 0,
  limited: 0,
  failures: {},
  histogram: {},
  ttfb: {},
  statuses: {},
  firstErrors: [],
  bytes: 0,
});
export const add = (record: Record<string | number, number>, key: string | number, increment = 1) => {
  record[key] = (record[key] ?? 0) + increment;
};
export const histogramBucket = (ms: number) => Math.round(Math.log2(Math.max(0.001, ms)) * 20);

export function percentiles(hist: Stats["histogram"]) {
  const buckets = Object.entries(hist)
    .map(([k, v]) => [Number(k), v] as const)
    .sort((a, b) => a[0] - b[0]);
  const total = buckets.reduce((sum, [, count]) => sum + count, 0);
  return [0.5, 0.95, 0.99].map((p) => {
    let remaining = Math.ceil(p * total);
    for (const [bucket, count] of buckets)
      if ((remaining -= count) <= 0) return +(2 ** (bucket / 20)).toFixed(3);
    return null;
  });
}

// Synthetic dev keys exist only in the disposable fixture, never the deployed estate.
export function testKey(route: number) {
  return (
    "sk_dev_" +
    createHash("sha256")
      .update("apim-disposable:" + route)
      .digest("base64url")
      .slice(0, 32)
  );
}

if (import.meta.main) {
  const [, , id, certificate] = Bun.argv;
  assert(id && ["A", "B", "epsilon"].includes(id) && certificate);
  const base = "https://127.0.0.1:" + (id === "epsilon" ? 27942 : 27941);
  const tls = { ca: readFileSync(certificate, "utf8") };
  const contact = async (result?: unknown) => {
    const r = await fetch(base + "/lab/" + id, {
      tls,
      signal: AbortSignal.timeout(10000),
      ...(result ? { method: "POST", body: JSON.stringify(result) } : {}),
    });
    assert.equal(r.status, 200);
    return (await r.json()) as {
      delay: number | null;
      seconds: number;
      routes: number;
      rate: number;
      run: string;
    };
  };
  let setup = await contact();
  while (setup.delay === null) {
    await Bun.sleep(300);
    setup = await contact();
  }
  const { seconds, routes, rate, run } = setup;
  assert(Number.isSafeInteger(rate) && rate > 0 && rate <= 2000 && seconds <= 86400 && routes > 2);
  const metrics: Metrics = {};
  const scheduled = seconds * rate;
  let missed = 0,
    late = 0,
    peak = 0,
    origins = 0,
    quota = 0,
    attempts = 0,
    errors = 0;
  const seen = new Set<number>();
  const upstreams: Record<string, number> = {};
  async function exercise(i: number) {
    // Every client traverses all deployed versions except the reserved event stream.
    const route = 1 + ((i + (id === "A" ? 0 : id === "B" ? 971 : 2143)) % (routes - 1));
    const validation = route % 10 === 1;
    const variant = Math.floor(i / 10) % 23;
    const denied = i % 37 === 0;
    const invalidRequest = !denied && validation && variant === 0;
    const invalidResponse = !denied && validation && variant === 1;
    const bulk = !denied && validation && variant === 2 && id !== "epsilon";
    const expected = denied ? 401 : invalidRequest ? 400 : invalidResponse ? 502 : 200;
    const label = denied
      ? "denied"
      : invalidRequest
        ? "bad-request"
        : invalidResponse
          ? "bad-response"
          : bulk
            ? "bulk"
            : validation
              ? "validated"
              : route % 10 === 2
                ? "quota"
                : "read";
    const body = validation ? (invalidRequest ? '{"id":"wrong"}' : bulk ? largeJson : smallJson) : undefined;
    const requestId = id + "-" + i;
    const stats = (metrics[label] ??= blank());
    stats.count++;
    attempts++;
    if (expected === 200 || invalidResponse) origins++;
    if (label === "quota") quota++;
    const begin = performance.now();
    let phase = "fetch";
    try {
      const response = await fetch(
        base + "/dev/orders/" + route + "/orders0" + (invalidResponse ? "?result=invalid" : ""),
        {
          tls,
          signal: AbortSignal.timeout(15000),
          method: validation ? "POST" : "GET",
          body,
          headers: {
            "x-lab-id": requestId,
            ...(denied ? {} : { "x-api-key": testKey(route) }),
            ...(validation ? { "content-type": "application/json" } : {}),
          },
        },
      );
      add(stats.ttfb, histogramBucket(performance.now() - begin));
      add(stats.statuses, response.status);
      add(upstreams, response.headers.get("x-lab-upstream") ?? "missing");
      phase = "status";
      const text = await response.text();
      stats.bytes += Buffer.byteLength(text);
      if (response.status !== expected)
        throw Error("expected " + expected + ", received " + response.status + " " + text.slice(0, 120));
      phase = "integrity";
      if (expected === 200) {
        assert.equal(response.headers.get("x-lab-id"), requestId);
        if (text !== (body ?? "scale-ok")) throw Error("body mismatch");
        seen.add(route);
      } else {
        assert(!response.headers.has("x-lab-id") && text.length > 0);
        if (invalidResponse) assert(text.includes("response does not match"));
        if (invalidRequest) assert(/integer|number/.test(text));
      }
    } catch (e) {
      errors++;
      stats.errors++;
      add(stats.failures, phase);
      if (stats.firstErrors.length < 3) {
        stats.firstErrors.push(requestId + " " + phase + " " + String(e).slice(0, 240));
        console.error(label, stats.firstErrors.at(-1));
      }
    } finally {
      add(stats.histogram, histogramBucket(performance.now() - begin));
    }
  }
  const active = new Set<Promise<void>>();
  const start = performance.now() + setup.delay;
  const progress = () =>
    console.log(
      JSON.stringify({
        id,
        run,
        attempts,
        missed,
        late,
        errors,
        peak,
        covered: seen.size,
        origins,
        quota,
        upstreams,
        elapsed: Math.round((performance.now() - start) / 1000),
      }),
    );
  const timer = setInterval(progress, 15000);
  for (let i = 0; i < scheduled; i++) {
    const due = start + (i * 1000) / rate;
    if (performance.now() < due) await Bun.sleep(due - performance.now());
    if (performance.now() - due > 50) late++;
    if (active.size >= 256 || performance.now() - due > 1000) {
      missed++;
      continue;
    }
    const task = exercise(i).finally(() => active.delete(task));
    active.add(task);
    peak = Math.max(peak, active.size);
  }
  await Promise.all(active);
  clearInterval(timer);
  progress();
  const report = {
    id,
    run,
    scheduled,
    attempts,
    missed,
    late,
    errors,
    peak,
    origins,
    quota,
    covered: seen.size,
    upstreams,
    seconds: (performance.now() - start) / 1000,
    profiles: Object.fromEntries(
      Object.entries(metrics).map(([name, s]) => [
        name,
        {
          count: s.count,
          statuses: s.statuses,
          errors: s.errors,
          bytes: s.bytes,
          ms: percentiles(s.histogram),
          ttfb: percentiles(s.ttfb),
          firstErrors: s.firstErrors,
        },
      ]),
    ),
  };
  console.log(JSON.stringify(report));
  await contact(report);
  if (errors || missed || attempts !== scheduled) process.exitCode = 1;
}
