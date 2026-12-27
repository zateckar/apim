import { readFileSync } from "node:fs";
import { nowIso, retryAt } from "./db.ts";
import type { IntegrationEvent } from "./integrations.ts";
import type { App } from "./router.ts";

/**
 * LeanIX, the estate's CMDB, read for one thing: what it holds about an application — its LeanIX
 * id and its description — so the portal can quote them beside the application's name.
 *
 * Two implementations behind the outbox's `leanix` events, picked by `LEANIX_PROVIDER`, the way
 * `LOGS_PROVIDER` picks the log index:
 *
 *  - `mock`, the default — `runIntegrationEvents` answers the event with simulated metadata, marked
 *    `simulated: true`, as it answers the other simulated systems.
 *  - `leanix` — this module. The pathfinder API the predecessor portal read (its `leanix/client.ts`,
 *    a port of the legacy `LeanIxServiceImpl`): `suggestions?perType=true&q=` filtered to the
 *    `Application` group, then a GraphQL `factSheet` read for the `leanixId` external id. Called
 *    with the gateway subscription key and, where the gateway checks one, a client certificate,
 *    with an explicit timeout — the transport that portal settled on after the gateway answered
 *    `403` to a key alone.
 *
 * Reads only. The predecessor ported the relation writes (consumer → interface on subscribe) and
 * never wired them; they mutate a CMDB other teams curate, and nothing here decides on them yet.
 *
 * The lookup is by the application's **name**, matched exactly (case-insensitively) against the
 * Application suggestions: an application has no LeanIX id of its own in this portal, and a fuzzy
 * match would quote another team's id beside it. No match is an answer — delivered, with no id —
 * and every screen degrades to showing the name alone, as the reference did when its lookup missed.
 */

export interface LeanIxConfig {
  provider: "mock" | "leanix";
  /** The pathfinder base, ending in `/`: GraphQL at `<base>graphql`, REST at `<base>suggestions`. */
  url: string | null;
  subscriptionKey: string | null;
  subscriptionKeyHeader: string;
  /** PEM files, read per call so a renewed certificate is the next call's. */
  clientCertFile: string | null;
  clientKeyFile: string | null;
  caFile: string | null;
  timeoutMs: number;
}

export interface LeanIxMetadata {
  leanixId: string | null;
  factSheetId: string | null;
  description: string | null;
  displayName: string | null;
}

export class LeanIxError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The pathfinder client. One instance per call site; it holds no state but its configuration. */
export class LeanIxClient {
  constructor(private readonly config: LeanIxConfig) {
    if (!config.url) throw new LeanIxError("LEANIX_URL is required when LEANIX_PROVIDER=leanix", 503);
  }

  private tls(): Record<string, string> | undefined {
    const { clientCertFile, clientKeyFile, caFile } = this.config;
    if (!clientCertFile && !caFile) return undefined;
    const read = (file: string, name: string) => {
      try {
        return readFileSync(file, "utf8");
      } catch (error) {
        throw new LeanIxError(`${name} is set but unreadable: ${(error as Error).message}`, 503);
      }
    };
    return {
      ...(clientCertFile ? { cert: read(clientCertFile, "LEANIX_CLIENT_CERT_FILE") } : {}),
      ...(clientKeyFile ? { key: read(clientKeyFile, "LEANIX_CLIENT_KEY_FILE") } : {}),
      ...(caFile ? { ca: read(caFile, "LEANIX_CA_FILE") } : {}),
    };
  }

  private async call(path: string, init: { method: "GET" | "POST"; body?: unknown }): Promise<unknown> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    if (this.config.subscriptionKey) headers[this.config.subscriptionKeyHeader] = this.config.subscriptionKey;
    const tls = this.tls();
    let response: Response;
    try {
      response = await fetch(`${this.config.url}${path}`, {
        method: init.method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(this.config.timeoutMs),
        redirect: "manual",
        ...(tls ? { tls } : {}),
      } as RequestInit);
    } catch (error) {
      const name = (error as Error).name;
      throw new LeanIxError(
        name === "TimeoutError" || name === "AbortError"
          ? `LeanIX did not answer within ${this.config.timeoutMs} ms`
          : `LeanIX could not be reached: ${(error as Error).message}`,
        504,
      );
    }
    const text = await response.text();
    if (!response.ok) {
      // A 401/403 is the gateway refusing this portal's key or certificate — the operator's to fix,
      // never the signed-in user's, so it is not passed on as an authentication failure.
      const status = response.status === 401 || response.status === 403 ? 502 : response.status;
      throw new LeanIxError(`LeanIX answered ${response.status}: ${text.slice(0, 300) || response.statusText}`, status);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new LeanIxError("LeanIX answered with something that is not JSON", 502);
    }
  }

  /** `suggestions?perType=true`, the group of one fact-sheet type. */
  async suggestions(text: string, type = "Application"): Promise<Array<{ displayName: string; objectId: string }>> {
    const body = (await this.call(`suggestions?perType=true&q=${encodeURIComponent(text)}`, { method: "GET" })) as {
      data?: Array<{ type?: string; suggestions?: Array<{ displayName?: unknown; objectId?: unknown }> }>;
    };
    const group = (body.data ?? []).find((d) => d.type === type);
    return (group?.suggestions ?? [])
      .filter((s) => typeof s.displayName === "string" && typeof s.objectId === "string")
      .map((s) => ({ displayName: s.displayName as string, objectId: s.objectId as string }));
  }

  /** One Application fact sheet, with its LeanIX external id. The id travels as a variable. */
  async factSheet(id: string): Promise<LeanIxMetadata | null> {
    const body = (await this.call("graphql", {
      method: "POST",
      body: {
        query:
          "query($id: ID!) { factSheet(id: $id) { id displayName description " +
          "... on Application { leanixId { externalId } } } }",
        variables: { id },
      },
    })) as {
      data?: { factSheet?: { id?: unknown; displayName?: unknown; description?: unknown; leanixId?: { externalId?: unknown } | null } | null };
      errors?: Array<{ message?: string }>;
    };
    if (body.errors?.length) {
      throw new LeanIxError(`LeanIX GraphQL: ${body.errors.map((e) => e.message).join("; ")}`, 502);
    }
    const sheet = body.data?.factSheet;
    if (!sheet) return null;
    return {
      factSheetId: typeof sheet.id === "string" ? sheet.id : id,
      displayName: typeof sheet.displayName === "string" ? sheet.displayName : null,
      description: typeof sheet.description === "string" && sheet.description.trim() ? sheet.description : null,
      leanixId:
        typeof sheet.leanixId?.externalId === "string" && sheet.leanixId.externalId.trim()
          ? sheet.leanixId.externalId.trim()
          : null,
    };
  }

  /** What LeanIX holds about the application called `name`, or `null` when nothing is called that. */
  async applicationByName(name: string): Promise<LeanIxMetadata | null> {
    const wanted = name.trim().toLowerCase();
    if (!wanted) return null;
    const match = (await this.suggestions(name)).find((s) => s.displayName.trim().toLowerCase() === wanted);
    return match ? this.factSheet(match.objectId) : null;
  }

  /** For the Health screen's component matrix. Never throws. */
  async probe(): Promise<{ reachable: boolean; detail: string; latencyMs: number }> {
    const started = Date.now();
    try {
      await this.suggestions("a");
      return { reachable: true, detail: `pathfinder at ${this.config.url}`, latencyMs: Date.now() - started };
    } catch (error) {
      return { reachable: false, detail: (error as Error).message, latencyMs: Date.now() - started };
    }
  }
}

export function leanixReal(app: Pick<App, "config">): boolean {
  return app.config.leanix.provider === "leanix";
}

const passes = new WeakMap<App, Promise<number>>();

/**
 * Deliver the `leanix` events against the real pathfinder API, one pass at a time. Started from
 * the job loop and not awaited there, like `runKafkaBroker`: a lookup is a network round trip and
 * nothing else in the pass depends on it. A failure is retried on the outbox's schedule with the
 * answer kept as the result, so the External systems console says why an id is missing.
 */
export function runLeanIx(app: App, client?: LeanIxClient): Promise<number> {
  if (!leanixReal(app)) return Promise.resolve(0);
  const running = passes.get(app);
  if (running) return running;
  const pass = (async () => {
    try {
      return await leanixPass(app, client ?? new LeanIxClient(app.config.leanix));
    } finally {
      passes.delete(app);
    }
  })();
  passes.set(app, pass);
  return pass;
}

async function leanixPass(app: App, client: LeanIxClient): Promise<number> {
  const events = app.db
    .query<IntegrationEvent, [string]>(
      `SELECT * FROM integration_event WHERE integration='leanix' AND state IN ('queued','retrying')
         AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY created_at,id LIMIT 50`,
    )
    .all(nowIso());
  let delivered = 0;
  for (const event of events) {
    const attempts = event.attempts + 1;
    const row = app.db
      .query<{ name: string }, [string]>("SELECT name FROM application WHERE id=?")
      .get(event.application_id);
    try {
      const found = row ? await client.applicationByName(row.name) : null;
      app.db.run(
        "UPDATE integration_event SET state='delivered',result_json=?,attempts=?,next_attempt_at=NULL,updated_at=? WHERE id=?",
        [
          JSON.stringify({
            simulated: false,
            applicationName: row?.name ?? null,
            matched: found !== null,
            leanixId: found?.leanixId ?? null,
            factSheetId: found?.factSheetId ?? null,
            description: found?.description ?? null,
            // LeanIX's owner field is not one the predecessor read; quoting a guess would be worse
            // than quoting nothing.
            ownerContact: null,
          }),
          attempts,
          nowIso(),
          event.id,
        ],
      );
      delivered++;
    } catch (error) {
      app.db.run(
        "UPDATE integration_event SET state='retrying',result_json=?,attempts=?,next_attempt_at=?,updated_at=? WHERE id=?",
        [
          JSON.stringify({ simulated: false, error: (error as Error).message }),
          attempts,
          retryAt(attempts),
          nowIso(),
          event.id,
        ],
      );
    }
  }
  return delivered;
}
