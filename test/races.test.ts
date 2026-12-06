import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runDueJobs } from "../control-plane/src/jobs.ts";
import { dispatch } from "../control-plane/src/router.ts";
import { InstanceTelemetry } from "../data-plane/src/telemetry.ts";
import { ValidationCounterSet } from "../data-plane/src/validate.ts";
import { CONFIG_VERSION } from "../shared/config-doc.ts";
import { makeCp, ORIGIN, type TestCp } from "./helpers.ts";

/**
 * Races between a check and the write it guards, with an `await` between them — the only kind the
 * control plane can have, being one process on a synchronous database. Each test holds one
 * request's body open, so its handler is parked in `readJson` having done whatever it does before
 * the body; lets a second request change what the first one checked; then releases the body.
 * Deterministic: the interleaving is the one the Lean models name, not one a timer happened to hit
 * (`formal/Formal/Revocation.lean`, `formal/Formal/StaleWrite.lean`).
 */

let cp: TestCp;
beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

interface Held {
  response: Promise<Response>;
  release(): Promise<Response>;
}

/** A request whose body does not arrive until `release()`. */
async function held(
  method: string,
  path: string,
  options: { body: unknown; cookie?: string; headers?: Record<string, string> },
): Promise<Held> {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const bytes = new TextEncoder().encode(JSON.stringify(options.body));
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await gate;
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const headers = new Headers(options.headers ?? {});
  headers.set("content-type", "application/json");
  headers.set("origin", ORIGIN);
  if (options.cookie) headers.set("cookie", options.cookie);
  const response = dispatch(
    cp.app,
    cp.router,
    new Request(`${ORIGIN}${path}`, { method, headers, body: stream, duplex: "half" } as RequestInit),
  );
  // Long enough for dispatch to authenticate and the handler to reach its body.
  await Bun.sleep(20);
  return {
    response,
    release: () => {
      open();
      return response;
    },
  };
}

describe("authority is decided after the body, not before it", () => {
  test("an instance revoked while its report is in flight is not handed the document", async () => {
    const alice = await cp.login("alice");
    const pending = await held("POST", "/api/gateway/poll", {
      headers: { authorization: `Bearer ${cp.token}` },
      body: {
        wireVersion: CONFIG_VERSION,
        instance: {
          name: "test-1",
          runId: "run_race",
          startedAt: new Date().toISOString(),
          activeDigest: null,
          process: { rssBytes: 1, cpuUserMs: 1, cpuSystemMs: 1, uptimeSec: 1 },
          requestsTotal: 0,
        },
        telemetry: { droppedSeries: 0, droppedWindows: 0, windows: [] },
      },
    });

    // Revoke every instance, so whichever one `cp.token` names is among them.
    const ids = cp.app.db.query<{ id: string }, []>("SELECT id FROM gateway_instance").all();
    expect(ids.length).toBeGreaterThan(0);
    for (const { id } of ids) {
      expect((await cp.call("DELETE", `/api/instances/${id}`, { cookie: alice })).ok).toBe(true);
    }

    const response = await pending.release();
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('"config"');
  });

  test("an administrator disabled while their own PATCH is in flight does not re-enable themselves", async () => {
    const alice = await cp.login("alice");
    expect(
      (await cp.call("PATCH", "/api/users/pavel", { cookie: alice, body: { role: "admin" } })).status,
    ).toBe(200);
    const pavel = await cp.login("pavel");

    const pending = await held("PATCH", "/api/users/pavel", { cookie: pavel, body: { disabled: false } });
    expect(
      (await cp.call("PATCH", "/api/users/pavel", { cookie: alice, body: { disabled: true } })).status,
    ).toBe(200);

    expect((await pending.release()).status).toBe(401);
    const row = cp.app.db
      .query<{ disabled_at: string | null }, [string]>("SELECT disabled_at FROM principal WHERE id = ?")
      .get("pavel")!;
    expect(row.disabled_at).not.toBeNull();
  });

  test("an owner removed from the application while their policy edit is in flight does not write it", async () => {
    const alice = await cp.login("alice");
    const pavel = await cp.login("pavel");
    const resource = (await (
      await cp.call("POST", "/api/resources", {
        cookie: pavel,
        body: {
          kind: "rest",
          name: "race-owner",
          applicationId: "application_platform",
          apiVersion: "v1",
          domain: "Sales",
          subdomain: "Orders",
        },
      })
    ).json()) as { id: string };

    // Ownership is checked before the body; the membership goes while the body is still arriving.
    const pending = await held("PUT", `/api/resources/${resource.id}/policy/units/cors`, {
      cookie: pavel,
      body: { value: { origins: ["https://example.test"] } },
    });
    expect(
      (await cp.call("DELETE", "/api/users/pavel/applications/application_platform", { cookie: alice })).status,
    ).toBe(200);

    const response = await pending.release();
    expect(response.status).toBe(403);
    expect(((await response.json()) as { code?: string }).code).toBe("authority_changed");
    const rows = cp.app.db
      .query<{ n: number }, [string]>("SELECT count(*) AS n FROM policy_entry WHERE resource_id = ?")
      .get(resource.id)!;
    expect(rows.n).toBe(0);
  });

  test("a topic deleted while a subscribe is in flight gets no access row", async () => {
    const pavel = await cp.login("pavel");
    const created = await cp.call("POST", "/api/kafka/topics", {
      cookie: pavel,
      body: {
        applicationId: "application_platform",
        displayName: "Order Created",
        domain: "Sales",
        subdomain: "Orders",
      },
    });
    expect(created.status).toBe(202);
    const { id } = (await created.json()) as { id: string };
    runDueJobs(cp.app);

    const pending = await held("POST", `/api/kafka/topics/${id}/subscribe`, {
      cookie: pavel,
      body: {
        applicationId: "application_platform",
        purpose: "Own consumer",
        authType: "mtls",
        principal: "CN=platform-consumer,O=apim-test",
        operations: ["read"],
      },
    });
    expect((await cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie: pavel })).ok).toBe(true);

    expect((await pending.release()).status).toBe(409);
    const access = cp.app.db
      .query<{ n: number }, [string]>("SELECT count(*) AS n FROM kafka_access WHERE topic_id = ?")
      .get(id)!;
    expect(access.n).toBe(0);
  });
});

describe("a row is written back only over the version it was read at", () => {
  test("two PATCHes holding the same ETag: the second is a 412, not a silent revert", async () => {
    const pavel = await cp.login("pavel");
    const resource = (await (
      await cp.call("POST", "/api/resources", {
        cookie: pavel,
        body: {
          kind: "rest",
          name: "race-api",
          applicationId: "application_platform",
          apiVersion: "v1",
          domain: "Sales",
          subdomain: "Orders",
        },
      })
    ).json()) as { id: string };
    const etag = (await cp.call("GET", `/api/resources/${resource.id}`, { cookie: pavel })).headers.get(
      "etag",
    )!;
    expect(etag).toBeTruthy();

    const slow = await held("PATCH", `/api/resources/${resource.id}`, {
      cookie: pavel,
      headers: { "if-match": etag },
      body: { summary: "from the slow editor" },
    });
    const fast = await cp.call("PATCH", `/api/resources/${resource.id}`, {
      cookie: pavel,
      headers: { "if-match": etag },
      body: { description: "from the fast editor" },
    });
    expect(fast.status).toBe(200);

    expect((await slow.release()).status).toBe(412);
    const row = cp.app.db
      .query<{ summary: string | null; description: string | null }, [string]>(
        "SELECT summary, description FROM resource WHERE id = ?",
      )
      .get(resource.id)!;
    expect(row.description).toBe("from the fast editor");
  });

  test("a label-only edit to a gateway does not un-pause it", async () => {
    const alice = await cp.login("alice");
    const gateway = cp.app.db
      .query<{ environment: string; name: string }, []>("SELECT environment, name FROM target ORDER BY name LIMIT 1")
      .get()!;
    const path = `/api/gateways/${gateway.environment}/${gateway.name}`;

    const relabel = await held("PATCH", path, { cookie: alice, body: { label: "renamed" } });
    expect((await cp.call("PATCH", path, { cookie: alice, body: { paused: true } })).status).toBe(200);
    expect((await relabel.release()).status).toBe(200);

    const row = cp.app.db
      .query<{ label: string | null; paused: number }, [string, string]>(
        "SELECT label, paused FROM target WHERE environment = ? AND name = ?",
      )
      .get(gateway.environment, gateway.name)!;
    expect(row).toEqual({ label: "renamed", paused: 1 });
  });

  test("partitions checked against a topic read before the body cannot go down", async () => {
    const pavel = await cp.login("pavel");
    const created = await cp.call("POST", "/api/kafka/topics", {
      cookie: pavel,
      body: {
        applicationId: "application_platform",
        displayName: "Order Created",
        domain: "Sales",
        subdomain: "Orders",
        partitions: 3,
      },
    });
    expect(created.status).toBe(202);
    const { id } = (await created.json()) as { id: string };
    runDueJobs(cp.app);

    const slow = await held("PATCH", `/api/kafka/topics/${id}`, { cookie: pavel, body: { partitions: 4 } });
    expect(
      (await cp.call("PATCH", `/api/kafka/topics/${id}`, { cookie: pavel, body: { partitions: 6 } })).status,
    ).toBe(200);

    expect((await slow.release()).status).toBe(400);
    const row = cp.app.db
      .query<{ partitions: number }, [string]>("SELECT partitions FROM kafka_topic WHERE id = ?")
      .get(id)!;
    expect(row.partitions).toBe(6);
  });
});

describe("counters reported on the poll", () => {
  test("a validation count made while the poll was away is in the next report", () => {
    const counters = new ValidationCounterSet();
    counters.rejected();
    const sent = counters.snapshot();
    // The poll's round trip: this one is in no report yet.
    counters.rejected();
    counters.observed();
    counters.acknowledge(sent);
    expect(counters.snapshot()).toEqual({
      rejected: 1,
      observed: 1,
      sampleDropped: 0,
      unavailable: 0,
      budgetShed: 0,
    });
  });

  function record(telemetry: InstanceTelemetry, atMs: number): void {
    telemetry.record({
      resourceId: "r",
      subscriptionId: "s",
      outcome: "ok",
      status: 200,
      durationMs: 1,
      bytesIn: 0,
      bytesOut: 0,
      completedAtMs: atMs,
    });
  }

  function counts(telemetry: InstanceTelemetry): Record<string, number> {
    return Object.fromEntries(
      telemetry.snapshot().windows.map((w) => [w.windowStart, w.series.reduce((n, s) => n + s.count, 0)]),
    );
  }

  test("a window still open here when the report was read is not cleared, whatever the control plane accepted", () => {
    const telemetry = new InstanceTelemetry({ maxSeries: 100, maxWindowsPerReport: 10 });
    const minute = Date.parse("2026-09-26T12:00:00.000Z");
    record(telemetry, minute + 59_000);
    const readAt = minute + 59_900;
    // Filed in the same minute after the report was read, by this instance's clock.
    record(telemetry, minute + 59_950);
    // The control plane's clock is ahead: it has left the minute, so it accepts it.
    telemetry.clearAccepted([new Date(minute).toISOString()], readAt);
    expect(counts(telemetry)).toEqual({ [new Date(minute).toISOString()]: 2 });

    // Read again after the minute closed here, and accepted again: now it goes, whole.
    telemetry.clearAccepted([new Date(minute).toISOString()], minute + 60_100);
    expect(counts(telemetry)).toEqual({});
  });
});
