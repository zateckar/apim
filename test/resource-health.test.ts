import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bucketIndex, emptyBuckets, windowStartOf, type TelemetryReport } from "../shared/telemetry.ts";
import { HEALTH_SPARK_POINTS } from "../control-plane/src/dashboard.ts";
import { makeCp, poll, publishApi, startBackend, type TestCp } from "./helpers.ts";

/**
 * `GET /api/dashboard/resources` — the health the APIs list draws beside each row (workspace-api-
 * catalog, "Show each API's health beside its name"; dashboard-health, "Serve per-API health").
 *
 * The properties worth protecting:
 *
 *  - **one request answers every API the application publishes**, the ones with no traffic included.
 *  - **the figures are the dashboard's own**: the same `rowsFor` aggregation, so a row and the
 *    dashboard's traffic table cannot disagree about one API.
 *  - **refused and failed are separate**, and a share of nothing is `null`, not `0`.
 *  - **the window is bounded by retention and says which window it answered.**
 *  - **a caller outside the application is answered, with `visible: false`** — the one authorization
 *    rule is "you may read everything", and the telemetry scope is what hides the traffic.
 */

let cp: TestCp;
let backend: ReturnType<typeof startBackend>;

beforeEach(() => {
  cp = makeCp();
  backend = startBackend();
});
afterEach(() => {
  backend.stop();
  cp.close();
});

interface HealthItem {
  resourceId: string;
  name: string;
  apiVersion: string;
  kind: string;
  requests: number;
  gatewayRejections: number;
  upstreamErrors: number;
  gatewayRejectedShare: number | null;
  upstreamFailedShare: number | null;
  series: number[];
}

interface Health {
  applicationId: string;
  environment: string;
  sinceMin: number;
  sparkPoints: number;
  visible: boolean;
  truncated: boolean;
  items: HealthItem[];
}

const PLATFORM = "application_platform";

async function health(cookie: string, query = `?applicationId=${PLATFORM}&environment=dev`): Promise<Health> {
  const response = await cp.call("GET", `/api/dashboard/resources${query}`, { cookie });
  if (!response.ok) throw new Error(`resources: ${response.status} ${await response.text()}`);
  return (await response.json()) as Health;
}

function iso(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

/** A resource with nothing attached, straight into the table, as the dashboard suite does. */
function makeResource(name: string, applicationId = PLATFORM): string {
  const id = `res_${name}`;
  cp.app.db.run(
    `INSERT INTO resource (id, kind, name, application_id, api_version, lifecycle, created_at, updated_at)
     VALUES (?, 'rest', ?, ?, 'v1', 'active', ?, ?)`,
    [id, name, applicationId, iso(0), iso(0)],
  );
  return id;
}

type Series = TelemetryReport["windows"][number]["series"][number];

/** One series entry; the buckets are the latency, which these tests do not look at. */
function entry(resourceId: string, outcome: Series["outcome"], status: number, count: number): Series {
  const buckets = emptyBuckets();
  buckets[bucketIndex(10)] = count;
  return {
    resourceId,
    subscriptionId: "",
    outcome,
    status,
    count,
    durationMsSum: count * 10,
    durationMsMax: 10,
    bytesIn: 0,
    bytesOut: 0,
    buckets,
    gatewayBuckets: buckets,
    backendMsSum: 0,
    backendCount: 0,
  };
}

async function report(windows: Array<{ windowStart: string; series: Series[] }>): Promise<void> {
  await poll(cp, { telemetry: { droppedSeries: 0, droppedWindows: 0, windows } });
  cp.app.telemetry.flushNow();
}

const CLOSED = windowStartOf(Date.now() - 120_000);

describe("one answer for every API the application publishes", () => {
  test("every owned API is listed, and the three traffic figures are separate", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url });
    const idle = makeResource("idle-api");
    await report([
      {
        windowStart: CLOSED,
        series: [
          entry(api.resourceId, "ok", 200, 7),
          entry(api.resourceId, "validation-rejected", 400, 2),
          entry(api.resourceId, "upstream-error", 502, 1),
        ],
      },
    ]);

    const body = await health(api.pavel);
    expect(body.visible).toBe(true);
    expect(body.sparkPoints).toBe(HEALTH_SPARK_POINTS);
    expect(body.sinceMin).toBe(1440);
    expect(body.items.map((item) => item.resourceId).sort()).toEqual([idle, api.resourceId].sort());

    const busy = body.items.find((item) => item.resourceId === api.resourceId)!;
    expect(busy.requests).toBe(10);
    expect(busy.gatewayRejections).toBe(2);
    expect(busy.upstreamErrors).toBe(1);
    expect(busy.gatewayRejectedShare).toBeCloseTo(0.2);
    expect(busy.upstreamFailedShare).toBeCloseTo(0.1);
  });

  test("the figures are the dashboard's own, for the same environment and window", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url });
    await report([{ windowStart: CLOSED, series: [entry(api.resourceId, "ok", 200, 5)] }]);

    const dash = (await (
      await cp.call("GET", "/api/dashboard?environment=dev&sinceMin=1440", { cookie: api.pavel })
    ).json()) as { owner: { topApis: Array<{ resourceId: string; requests: number; gatewayRejections: number; upstreamErrors: number }> } };
    const fromDashboard = dash.owner.topApis.find((row) => row.resourceId === api.resourceId)!;

    const item = (await health(api.pavel)).items.find((row) => row.resourceId === api.resourceId)!;
    expect(item.requests).toBe(fromDashboard.requests);
    expect(item.gatewayRejections).toBe(fromDashboard.gatewayRejections);
    expect(item.upstreamErrors).toBe(fromDashboard.upstreamErrors);
  });

  test("an API with no traffic says so with null shares rather than zero percent", async () => {
    const idle = makeResource("quiet-api");
    const body = await health((await cp.login("pavel")));
    const quiet = body.items.find((item) => item.resourceId === idle)!;
    expect(quiet.requests).toBe(0);
    expect(quiet.gatewayRejectedShare).toBeNull();
    expect(quiet.upstreamFailedShare).toBeNull();
    expect(quiet.series).toEqual(new Array(HEALTH_SPARK_POINTS).fill(0));
  });
});

describe("the sparkline", () => {
  test("one slot per slice of the window, with each slot at its own time", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url });
    const recent = windowStartOf(Date.now() - 5 * 60_000);
    const earlier = windowStartOf(Date.now() - 125 * 60_000);
    await report([
      { windowStart: recent, series: [entry(api.resourceId, "ok", 200, 4)] },
      { windowStart: earlier, series: [entry(api.resourceId, "ok", 200, 9)] },
    ]);

    const item = (await health(api.pavel)).items.find((row) => row.resourceId === api.resourceId)!;
    expect(item.series).toHaveLength(HEALTH_SPARK_POINTS);
    // Five minutes ago is in the last hour-long slice; 125 minutes ago is two slices earlier.
    expect(item.series[HEALTH_SPARK_POINTS - 1]).toBe(4);
    expect(item.series[HEALTH_SPARK_POINTS - 3]).toBe(9);
    expect(item.series.reduce((sum, n) => sum + n, 0)).toBe(item.requests);
  });
});

describe("whose traffic it is", () => {
  test("only the named application's APIs are listed", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url });
    const elsewhere = makeResource("orders-only", "application_orders");
    const body = await health(api.pavel);
    expect(body.items.map((item) => item.resourceId)).not.toContain(elsewhere);
  });

  test("a caller outside the application is answered with zeros and visible false", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url });
    await report([{ windowStart: CLOSED, series: [entry(api.resourceId, "ok", 200, 3)] }]);

    // Readable by anyone, not a 403: the one authorization rule is "you may read everything". The
    // telemetry scope is what hides the traffic, and `visible` says so rather than letting zero
    // read as a quiet API.
    const body = await health(api.clara);
    expect(body.visible).toBe(false);
    expect(body.items.every((item) => item.requests === 0)).toBe(true);
  });

  test("an administrator sees the traffic of any application", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url });
    await report([{ windowStart: CLOSED, series: [entry(api.resourceId, "ok", 200, 3)] }]);
    const body = await health(await cp.login("alice"));
    expect(body.visible).toBe(true);
    expect(body.items.find((item) => item.resourceId === api.resourceId)!.requests).toBe(3);
  });
});

describe("the window and the request", () => {
  test("the window defaults to a day when none is named", async () => {
    const pavel = await cp.login("pavel");
    expect((await health(pavel)).sinceMin).toBe(1440);
  });

  test("a window past retention is refused by name, never clamped", async () => {
    const pavel = await cp.login("pavel");
    const refused = await cp.call("GET", `/api/dashboard/resources?applicationId=${PLATFORM}&environment=dev&sinceMin=2881`, {
      cookie: pavel,
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { detail: string }).detail).toContain("between 1 and 2880");
  });

  test("an environment is required and is one of the chain, never all", async () => {
    const pavel = await cp.login("pavel");
    for (const query of [`?applicationId=${PLATFORM}`, `?applicationId=${PLATFORM}&environment=all`]) {
      const response = await cp.call("GET", `/api/dashboard/resources${query}`, { cookie: pavel });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { detail: string }).detail).toContain("expected one of");
    }
  });

  test("an application is required, and an unknown one is 404", async () => {
    const pavel = await cp.login("pavel");
    expect((await cp.call("GET", "/api/dashboard/resources?environment=dev", { cookie: pavel })).status).toBe(400);
    expect(
      (await cp.call("GET", "/api/dashboard/resources?applicationId=missing&environment=dev", { cookie: pavel })).status,
    ).toBe(404);
  });

  test("the response names the application, the environment and the window it answered", async () => {
    const pavel = await cp.login("pavel");
    const body = await health(pavel, `?applicationId=${PLATFORM}&environment=test&sinceMin=60`);
    expect(body).toMatchObject({ applicationId: PLATFORM, environment: "test", sinceMin: 60 });
  });
});
