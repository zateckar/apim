import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applicationMetadata, ensureApplicationMetadata, runIntegrationEvents } from "../control-plane/src/integrations.ts";
import { LeanIxClient, runLeanIx, type LeanIxConfig } from "../control-plane/src/leanix.ts";
import { makeCp, type TestCp } from "./helpers.ts";

/**
 * LeanIX against a fake pathfinder API: the calls the predecessor portal made (suggestions filtered
 * to the Application group, then the fact sheet), with its key, its timeout and its error mapping.
 */

interface Seen {
  method: string;
  path: string;
  query: string;
  key: string | null;
  body: any;
}

function pathfinder(sheets: Record<string, { displayName: string; leanixId?: string; description?: string }>) {
  const seen: Seen[] = [];
  let refuse = false;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? await req.json() : null;
      seen.push({
        method: req.method,
        path: url.pathname,
        query: url.searchParams.get("q") ?? "",
        key: req.headers.get("ocp-apim-subscription-key"),
        body,
      });
      if (refuse) return new Response("no", { status: 403 });
      if (url.pathname.endsWith("/suggestions")) {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        return Response.json({
          data: [
            // Another type's group first, so the filter by type is what picks the answer.
            { type: "Interface", suggestions: [{ displayName: `x | ${q}`, objectId: "iface-1" }] },
            {
              type: "Application",
              suggestions: Object.entries(sheets)
                .filter(([, s]) => s.displayName.toLowerCase().includes(q))
                .map(([id, s]) => ({ displayName: s.displayName, objectId: id })),
            },
          ],
        });
      }
      if (url.pathname.endsWith("/graphql")) {
        const sheet = sheets[body.variables.id];
        return Response.json({
          data: {
            factSheet: sheet
              ? {
                  id: body.variables.id,
                  displayName: sheet.displayName,
                  description: sheet.description ?? null,
                  leanixId: sheet.leanixId ? { externalId: sheet.leanixId } : null,
                }
              : null,
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    seen,
    refuse: (on: boolean) => (refuse = on),
    config: (overrides: Partial<LeanIxConfig> = {}): LeanIxConfig => ({
      provider: "leanix",
      url: `http://127.0.0.1:${server.port}/portfolio/leanix-pathfinder/v5/`,
      subscriptionKey: "lx-key",
      subscriptionKeyHeader: "Ocp-Apim-Subscription-Key",
      clientCertFile: null,
      clientKeyFile: null,
      caFile: null,
      timeoutMs: 2000,
      ...overrides,
    }),
    stop: () => server.stop(true),
  };
}

describe("the LeanIX client", () => {
  const lx = pathfinder({
    "fs-1": { displayName: "Payments", leanixId: "32112", description: "Card payments" },
    "fs-2": { displayName: "Payments Archive", leanixId: "999" },
  });
  afterAll(() => lx.stop());

  test("matches the application's name exactly, then reads its LeanIX id as a GraphQL variable", async () => {
    const found = await new LeanIxClient(lx.config()).applicationByName("payments");
    expect(found).toEqual({ factSheetId: "fs-1", displayName: "Payments", description: "Card payments", leanixId: "32112" });
    const [suggest, graphql] = lx.seen.slice(-2);
    expect(suggest!.path).toBe("/portfolio/leanix-pathfinder/v5/suggestions");
    expect(suggest!.key).toBe("lx-key");
    expect(graphql!.path).toBe("/portfolio/leanix-pathfinder/v5/graphql");
    // Never interpolated into the query text.
    expect(graphql!.body.variables).toEqual({ id: "fs-1" });
    expect(graphql!.body.query).not.toContain("fs-1");
  });

  test("a name nothing is called is no match, not a near one", async () => {
    expect(await new LeanIxClient(lx.config()).applicationByName("Paym")).toBeNull();
  });

  test("the gateway refusing the key is the operator's 502, not the user's 401/403", async () => {
    lx.refuse(true);
    try {
      await expect(new LeanIxClient(lx.config()).applicationByName("Payments")).rejects.toMatchObject({ status: 502 });
    } finally {
      lx.refuse(false);
    }
  });

  test("an unreachable pathfinder is reported by the probe, not thrown", async () => {
    const probe = await new LeanIxClient(lx.config({ url: "http://127.0.0.1:1/", timeoutMs: 250 })).probe();
    expect(probe.reachable).toBe(false);
  });
});

describe("LeanIX events with the real provider", () => {
  let cp: TestCp;
  const lx = pathfinder({});
  beforeAll(() => {
    cp = makeCp({ leanix: lx.config() });
  });
  afterAll(() => {
    cp.close();
    lx.stop();
  });

  test("are left alone by the simulation and delivered from the pathfinder answer", async () => {
    const name = cp.app.db.query<{ id: string; name: string }, []>("SELECT id, name FROM application LIMIT 1").get()!;
    ensureApplicationMetadata(cp.app);
    runIntegrationEvents(cp.app);
    const pending = cp.app.db
      .query<{ state: string }, [string]>(
        "SELECT state FROM integration_event WHERE integration='leanix' AND kind='metadata' AND subject=?",
      )
      .get(name.id);
    // The simulation did not invent an `LX-…` id for it.
    expect(pending!.state).toBe("queued");

    await runLeanIx(cp.app);
    const metadata = applicationMetadata(cp.app).get(name.id);
    // Nothing in LeanIX is called that: delivered, with no id, and not simulated.
    expect(metadata).toEqual({ leanixId: null, description: null, ownerContact: null, simulated: false });
    expect(lx.seen.some((s) => s.path.endsWith("/suggestions") && s.query === name.name)).toBe(true);
  });
});
