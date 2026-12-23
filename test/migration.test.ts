import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, openDb } from "../control-plane/src/db.ts";
import { CONFIG_VERSION } from "../shared/config-doc.ts";
import { makeCp, poll } from "./helpers.ts";
import { writeFixture } from "./fixtures.ts";

/**
 * Migration 2 rebuilds `resource`, which is the one migration that can destroy the database:
 * `openDb` sets `PRAGMA foreign_keys = ON`, SQLite ignores that pragma inside a transaction, and
 * with foreign keys on `DROP TABLE resource` deletes its rows first — cascading through every
 * revision, policy, route, binding and release row (review V1-02).
 *
 * The fixture is a real v1 database captured from a running system, not a synthetic one. Its
 * `applied` rows are not counted: schema-019 drops that table on purpose.
 */
const FIXTURE = "test/fixtures/v1-seeded.sqlite";
const CHILD_TABLES = [
  "revision",
  "policy_entry",
  "route",
  "binding",
  "release",
  "product_member",
  "subscription",
  "audit",
];

function counts(db: Database): Record<string, number> {
  const out: Record<string, number> = {};
  for (const table of ["resource", ...CHILD_TABLES]) {
    out[table] = (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }
  return out;
}

/** The captured v1 database as it stood after `version`, by running each step up to it. */
function upgradedTo(path: string, version: number): Database {
  copyFileSync(FIXTURE, path);
  const db = new Database(path);
  for (const step of MIGRATIONS.slice(1, version)) {
    db.exec(`PRAGMA foreign_keys = ${step.foreignKeysOff ? "OFF" : "ON"}`);
    db.transaction(() => {
      db.exec(readFileSync(join("control-plane/migrations", step.file), "utf8"));
      db.run("INSERT INTO schema_version VALUES (?, ?)", [step.version, new Date().toISOString()]);
    })();
  }
  return db;
}

describe("migrations", () => {
  test("upgrades a seeded v1 database with every child row intact", () => {
    expect(existsSync(FIXTURE)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "apim-migrate-"));
    const path = join(dir, "v1.sqlite");
    copyFileSync(FIXTURE, path);

    const before = new Database(path);
    const beforeCounts = counts(before);
    expect(beforeCounts.resource).toBeGreaterThan(0);
    expect(beforeCounts.revision).toBeGreaterThan(0);
    before.close();

    const db = openDb(path);
    try {
      // All but one policy row: its copy of the key is the environment's rule now (schema-045).
      expect(counts(db)).toEqual({ ...beforeCounts, policy_entry: beforeCounts.policy_entry! - 1 });
      expect(db.query("SELECT 1 FROM policy_entry WHERE unit_key = 'auth.subscriptionKey'").all()).toEqual([]);

      const versions = db
        .query("SELECT version FROM schema_version ORDER BY version")
        .all() as Array<{ version: number }>;
      // Every declared migration ran and was recorded, in order — read from the declaration rather
      // than written out, so adding one does not require editing an assertion that is not about it.
      expect(versions.map((v) => v.version)).toEqual(MIGRATIONS.map((m) => m.version));

      // schema-007 gives the catalogue its taxonomy and the gateway its published hostname.
      const upgradedColumns = (db.query("PRAGMA table_info(resource)").all() as Array<{ name: string }>)
        .map((c) => c.name);
      expect(upgradedColumns).toContain("domain");
      expect(upgradedColumns).toContain("subdomain");
      const targetColumns = (db.query("PRAGMA table_info(target)").all() as Array<{ name: string }>)
        .map((c) => c.name);
      expect(targetColumns).toContain("public_url");

      // schema-008 rebuilds `target` so an environment can hold several gateways, and gives every
      // one of them a name. A v1 database has none, so the backfill has nothing to name — what
      // matters is that the rebuild kept the table and its new shape.
      expect(targetColumns).toContain("intranet_url");
      const rebuilt = (db.query("PRAGMA table_info(target)").all() as Array<{ name: string }>)
        .map((c) => c.name);
      expect(rebuilt).toContain("name");
      // schema-012 dropped it again: it named `managed | samb | other` and nothing read it.
      expect(rebuilt).not.toContain("category");
      expect(
        (db.query("SELECT sql FROM sqlite_master WHERE name = 'target'").get() as { sql: string })
          .sql,
      ).toContain("UNIQUE (environment, name)");
      expect(
        db.query("SELECT name FROM sqlite_master WHERE name = 'route_gateway'").get(),
      ).toEqual({ name: "route_gateway" });
      // And it remaps the well-known development application ids, which schema-006 renamed the
      // table around but left spelled `team_…` — the collision that made an upgraded database
      // refuse to boot.
      expect(db.query("SELECT id FROM application WHERE id LIKE 'team_%'").all()).toEqual([]);

      // v3 adds tables and columns but rebuilds nothing, so every v2 row is still where it was.
      for (const table of ["artifact", "certificate", "tls_exception", "usage_counter"]) {
        expect(db.query(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
      }
      const resourceColumns = (db.query("PRAGMA table_info(resource)").all() as Array<{ name: string }>)
        .map((c) => c.name);
      for (const column of ["summary", "tags_json", "visibility", "discovery_url"]) {
        expect(resourceColumns).toContain(column);
      }
      expect(
        db.query("SELECT name FROM sqlite_master WHERE name = 'resource_fts'").get(),
      ).toEqual({ name: "resource_fts" });

      const sql = (db.query("SELECT sql FROM sqlite_master WHERE name = 'resource'").get() as { sql: string })
        .sql;
      expect(sql).toContain("UNIQUE (application_id, name, api_version)");

      // schema-019: what nothing read is gone, and the UNIQUE above is the family's only index.
      const names = (db.query("SELECT name FROM sqlite_master").all() as Array<{ name: string }>).map(
        (r) => r.name,
      );
      expect(names).not.toContain("applied");
      expect(names).not.toContain("resource_family");
      for (const index of ["operation_by_key", "integration_event_pending", "kafka_message_by_partition"]) {
        expect(names).toContain(index);
      }
      const sessionColumns = (db.query("PRAGMA table_info(session)").all() as Array<{ name: string }>)
        .map((c) => c.name);
      expect(sessionColumns).not.toContain("roles_json");
      expect(resourceColumns).not.toContain("derived_from");

      // The rebuild must not have taken the audit triggers with it.
      const triggers = db
        .query("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
        .all() as Array<{ name: string }>;
      expect(triggers.map((t) => t.name)).toContain("audit_no_update");
      expect(triggers.map((t) => t.name)).toContain("release_state_history");

      expect(db.query("PRAGMA foreign_key_check").all()).toHaveLength(0);
      // Foreign keys are back on after a migration that turned them off.
      expect((db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * schema-023 retires `validateQueueDepth`, `artifactCacheMaxBytes` and three `validate` keys that
   * no gateway read. Run it over rows that carry them, and over rows that must not change: a stored
   * policy whose other keys survive is the difference between a retirement and a silent rewrite.
   */
  test("schema-023 drops the retired settings and validate keys, and nothing else", () => {
    const dir = mkdtempSync(join(tmpdir(), "apim-migrate-"));
    const path = join(dir, "v1.sqlite");
    const db = upgradedTo(path, 22);
    try {
      const resourceId = (db.query("SELECT id FROM resource LIMIT 1").get() as { id: string }).id;
      const at = "2026-12-09T00:00:00.000Z";
      db.run(
        "INSERT INTO gateway_setting (scope, scope_id, key, value_json, set_at, set_by) VALUES ('fleet', '', 'validateQueueDepth', '4', ?, 'seed'), ('fleet', '', 'artifactCacheMaxBytes', '1048576', ?, 'seed'), ('fleet', '', 'validatePoolSize', '2', ?, 'seed')",
        [at, at, at],
      );
      db.run(
        "INSERT INTO policy_entry (resource_id, environment, unit_key, value_json, updated_by, updated_at) VALUES (?, 'migration', 'validate', ?, 'seed', ?), (?, 'migration', 'operations[\"read\"].validate', ?, 'seed', ?), (?, 'migration', 'rateLimit', ?, 'seed', ?)",
        [
          resourceId, JSON.stringify({ request: "blocking", maxConcurrent: 4, logEvents: { includeBodyExcerptBytes: 0 } }), at,
          resourceId, JSON.stringify({ onSaturated: "skip", sample: { rate: 0.5 } }), at,
          resourceId, JSON.stringify({ calls: 10, periodSec: 60, per: "subscription" }), at,
        ],
      );
      db.run(
        "INSERT INTO global_policy_entry (environment, unit_key, value_json, updated_by, updated_at) VALUES ('migration', 'validate', ?, 'seed', ?)",
        [JSON.stringify({ request: "blocking", onSaturated: "skip" }), at],
      );

      db.exec(readFileSync(new URL("../control-plane/migrations/schema-023.sql", import.meta.url), "utf8"));

      expect(
        db.query("SELECT key FROM gateway_setting ORDER BY key").all() as Array<{ key: string }>,
      ).toEqual([{ key: "validatePoolSize" }]);

      const policy = db
        .query("SELECT unit_key, value_json FROM policy_entry WHERE resource_id = ? ORDER BY unit_key")
        .all(resourceId) as Array<{ unit_key: string; value_json: string }>;
      const byKey = Object.fromEntries(policy.map((row) => [row.unit_key, JSON.parse(row.value_json)]));
      expect(byKey.validate).toEqual({ request: "blocking" });
      expect(byKey['operations["read"].validate']).toEqual({ sample: { rate: 0.5 } });
      expect(byKey.rateLimit).toEqual({ calls: 10, periodSec: 60, per: "subscription" });

      const global = db
        .query("SELECT value_json FROM global_policy_entry WHERE environment = 'migration' AND unit_key = 'validate'")
        .get() as { value_json: string };
      expect(JSON.parse(global.value_json)).toEqual({ request: "blocking" });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * The v3 migration ends by rebuilding the whole search index, and that call is the difference
   * between an upgraded installation whose Catalog works and one whose Catalog is empty until
   * somebody happens to edit every API. Nothing else would notice: the tables exist, the API
   * answers, and the answer is `[]`.
   */
  test("upgrading backfills the catalog index for APIs that already existed", () => {
    const dir = mkdtempSync(join(tmpdir(), "apim-migrate-"));
    const path = join(dir, "v1.sqlite");
    copyFileSync(FIXTURE, path);
    const db = openDb(path);
    try {
      const resources = (db.query("SELECT COUNT(*) AS n FROM resource").get() as { n: number }).n;
      const indexed = (db.query("SELECT COUNT(*) AS n FROM resource_fts").get() as { n: number }).n;
      expect(indexed).toBe(resources);

      // And it is a real index, not a row of empty columns: the fixture's petstore is findable by
      // an operation id that only exists inside `revision.model`.
      const hit = db
        .query<{ resource_id: string }, [string]>(
          "SELECT resource_id FROM resource_fts WHERE resource_fts MATCH ? LIMIT 1",
        )
        .get('"petstore"');
      expect(hit).not.toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * The new columns have to arrive with values, not nulls. `visibility` is the one that matters:
   * it is not presentation — it decides whether an A2A card is served publicly — so a NULL there
   * would be a resource that is neither listed nor unlisted.
   */
  test("the new resource columns get defaults rather than nulls", () => {
    const dir = mkdtempSync(join(tmpdir(), "apim-migrate-"));
    const path = join(dir, "v1.sqlite");
    copyFileSync(FIXTURE, path);
    const db = openDb(path);
    try {
      const rows = db
        .query<{ visibility: string; tags_json: string; summary: string | null }, []>(
          "SELECT visibility, tags_json, summary FROM resource",
        )
        .all();
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.visibility).toBe("listed");
        expect(JSON.parse(row.tags_json)).toEqual([]);
        // Marketing metadata nobody has written yet is null, which the UI renders as "no summary".
        expect(row.summary).toBeNull();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * v4 adds two tables and three columns and rebuilds nothing. The columns are the ones worth
   * asserting: `pruned_at` NULL is what says "this revision still has its content", and `source`
   * has to arrive with a value rather than a null, because the revision list reads it for every
   * row and "unknown provenance" is not one of the answers it can render.
   */
  test("upgrading to v4 adds the trust store, playground history and revision provenance", () => {
    const dir = mkdtempSync(join(tmpdir(), "apim-migrate-"));
    const path = join(dir, "v1.sqlite");
    copyFileSync(FIXTURE, path);
    const db = openDb(path);
    try {
      for (const table of ["trust_anchor", "playground_call"]) {
        expect(db.query(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
      }
      const revisionColumns = (db.query("PRAGMA table_info(revision)").all() as Array<{ name: string }>)
        .map((c) => c.name);
      for (const column of ["pruned_at", "source", "source_detail"]) {
        expect(revisionColumns).toContain(column);
      }

      const rows = db
        .query<{ pruned_at: string | null; source: string; source_detail: string | null }, []>(
          "SELECT pruned_at, source, source_detail FROM revision",
        )
        .all();
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.pruned_at).toBeNull();
        expect(row.source).toBe("upload");
        expect(row.source_detail).toBeNull();
      }

      // The live-anchor index is partial, so registering a CA again after removing it is allowed
      // while a live duplicate is not (review [P1-06]). That is a property of the index, so it is
      // asserted against the index rather than against the endpoint that relies on it.
      const indexSql = (
        db
          .query("SELECT sql FROM sqlite_master WHERE name = 'trust_anchor_live_unique'")
          .get() as { sql: string }
      ).sql;
      expect(indexSql).toContain("WHERE removed_at IS NULL");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * v5 introduces the directory, and the only part of it that can go wrong quietly is the
   * backfill. Every `membership.user_id`, `revision.created_by` and `release.released_by` in a v4
   * database is a bare id that nothing described; if migration 5 does not turn each of them into a
   * principal, the upgraded portal comes up with memberships pointing at people who do not exist —
   * and the first symptom is an owner's API becoming unreachable to them, not an error.
   */
  test("upgrading to v5 backfills a principal for everybody the database already knew", () => {
    const dir = mkdtempSync(join(tmpdir(), "apim-migrate-"));
    const path = join(dir, "v1.sqlite");
    copyFileSync(FIXTURE, path);
    const db = openDb(path);
    try {
      const members = db
        .query<{ user_id: string }, []>("SELECT DISTINCT user_id FROM membership")
        .all()
        .map((row) => row.user_id);
      expect(members.length).toBeGreaterThan(0);

      // Not "some principals exist" — every id the fixture used, with its own id preserved, because
      // that id is also what `revision.created_by` says.
      for (const id of members) {
        const row = db
          .query<{ provider: string; role: string; created_by: string }, [string]>(
            "SELECT provider, role, created_by FROM principal WHERE id = ?",
          )
          .get(id);
        expect(row).not.toBeNull();
        expect(row!.provider).toBe("dev");
        // The migration does not guess at authority. Whoever was an admin becomes one again through
        // the dev directory's own upsert at boot, not through a migration inventing a role.
        expect(row!.role).toBe("member");
        expect(row!.created_by).toBe("migration-005");
      }

      // The provenance columns arrive with values. A NULL `source` would be a membership the claim
      // sync could not decide whether to delete.
      const sources = db
        .query<{ source: string | null }, []>("SELECT source FROM membership")
        .all();
      expect(sources.length).toBeGreaterThan(0);
      for (const row of sources) expect(row.source).toBe("local");

      // Local usernames are unique; OIDC ones are the identity provider's business (`[P1-12]`).
      const indexSql = (
        db
          .query("SELECT sql FROM sqlite_master WHERE name = 'principal_local_username'")
          .get() as { sql: string }
      ).sql;
      expect(indexSql).toContain("WHERE provider = 'local'");

      expect(db.query("SELECT COUNT(*) AS n FROM auth_flow").get()).toEqual({ n: 0 });

      const sessionColumns = (db.query("PRAGMA table_info(session)").all() as Array<{ name: string }>)
        .map((c) => c.name);
      for (const column of ["provider", "refresh_token_enc", "claims_refreshed_at", "last_seen_at"]) {
        expect(sessionColumns).toContain(column);
      }

      // Additive, so the v1 hazard cannot have recurred: every row still points at something.
      expect(db.query("PRAGMA foreign_key_check").all()).toHaveLength(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Recreate each historical boundary from the seeded v1 fixture, including its child rows.
  // Resume with the production upgrader so a skipped or misnumbered step cannot pass unnoticed.
  for (const boundary of MIGRATIONS.slice(1)) {
    test(`reopens a seeded v${boundary.version} database`, () => {
      const dir = mkdtempSync(join(tmpdir(), "apim-boundary-"));
      const path = join(dir, "snapshot.sqlite");
      try {
        const snapshot = upgradedTo(path, boundary.version);
        try {
          if (boundary.version === 33) {
            snapshot.exec(`
              INSERT INTO kafka_topic(id,application_id,environment,name,created_at)
                SELECT 'legacy',id,'test','old.v1','2026-01-01' FROM application LIMIT 1;
              INSERT INTO kafka_message(topic_id,application_id,value,created_at,partition_no,msg_offset)
                SELECT id,application_id,'x',created_at,0,23 FROM kafka_topic WHERE id='legacy';
              INSERT INTO kafka_message(topic_id,application_id,value,created_at,partition_no,msg_offset)
                SELECT id,application_id,'y',created_at,1,7 FROM kafka_topic WHERE id='legacy';
            `);
          }
        } finally { snapshot.close(); }
        const upgraded = openDb(path);
        try {
          if (boundary.version === 33) {
            expect(upgraded.query("SELECT next_offset,automatic_writes FROM kafka_partition_offset WHERE topic_id='legacy' ORDER BY partition_no").all())
              .toEqual([{ next_offset: 24, automatic_writes: 0 }, { next_offset: 8, automatic_writes: 0 }]);
          }
          expect(upgraded.query("PRAGMA foreign_key_check").all()).toEqual([]);
          expect(upgraded.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
          expect(upgraded.query("SELECT COUNT(*) AS n FROM schema_version").get()).toEqual({ n: MIGRATIONS.length });
        } finally { upgraded.close(); }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  test("running twice is a no-op", () => {
    const dir = mkdtempSync(join(tmpdir(), "apim-migrate-"));
    const path = join(dir, "v1.sqlite");
    copyFileSync(FIXTURE, path);
    const first = openDb(path);
    const after = counts(first);
    first.close();

    const second = openDb(path);
    try {
      expect(counts(second)).toEqual(after);
      expect(
        (second.query("SELECT COUNT(*) AS n FROM schema_version").get() as { n: number }).n,
      ).toBe(MIGRATIONS.length);
    } finally {
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a release cannot reach superseded or withdrawn except from converged", () => {
    const dir = mkdtempSync(join(tmpdir(), "apim-migrate-"));
    const path = join(dir, "fresh.sqlite");
    const db = openDb(path);
    try {
      db.run("INSERT INTO application (id, name) VALUES ('t', 'T')");
      db.run(
        "INSERT INTO resource (id, kind, name, application_id, created_at, updated_at) VALUES ('r','rest','n','t','x','x')",
      );
      db.run(
        `INSERT INTO revision (id, resource_id, rev, model, original, original_format, version_digest,
                               created_by, created_at)
         VALUES ('rv','r',1,'{}','{}','openapi-3.1','d','me','x')`,
      );
      db.run(
        `INSERT INTO release (id, resource_id, revision_id, environment, state, version_digest,
                              released_by, released_at)
         VALUES ('rel','r','rv','dev','pending','d','me','x')`,
      );

      // The promotion gate reads history, so history has to survive (review V2-02).
      expect(() =>
        db.run("UPDATE release SET state = 'withdrawn' WHERE id = 'rel'"),
      ).toThrow(/only from converged/);

      db.run("UPDATE release SET state = 'converged' WHERE id = 'rel'");
      db.run("UPDATE release SET state = 'superseded' WHERE id = 'rel'");
      expect(
        (db.query("SELECT state FROM release WHERE id = 'rel'").get() as { state: string }).state,
      ).toBe("superseded");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * The wire contract's version skew (plan §10). Both halves are asserted, because each is useless
 * alone: a control plane that refuses an old instance without recording why leaves a gateway that
 * running an incompatible build looking merely slow. A current build must stop admission
 * until the control plane confirms a compatible snapshot.
 */
describe("configuration and poll versions", () => {
  test("the config document carries an empty trust store until an anchor is registered", async () => {
    const cp = makeCp();
    try {
      const { config } = await poll(cp);
      expect(config?.configVersion).toBe(CONFIG_VERSION);
      expect(config?.trustAnchors).toEqual([]);
    } finally {
      cp.close();
    }
  });

  test("an older instance is refused with both versions named, and the refusal is recorded", async () => {
    const cp = makeCp();
    try {
      const { response } = await poll(cp, { wireVersion: CONFIG_VERSION - 1 });
      expect(response.status).toBe(400);
      const problem = (await response.json()) as {
        detail: string;
        expected: number;
        received: number;
      };
      // Both numbers, as machine-readable members rather than only inside the prose: the instance
      // reads them to tell a version skew from any other 400.
      expect(problem.expected).toBe(CONFIG_VERSION);
      expect(problem.received).toBe(CONFIG_VERSION - 1);
      expect(problem.detail).toContain(String(CONFIG_VERSION));

      // The instance cannot report its own block — every poll it makes is refused — so the
      // control plane wrote it down when it saw one.
      const row = cp.app.db
        .query<{ process_json: string | null }, []>("SELECT process_json FROM gateway_instance")
        .get();
      const process = JSON.parse(row?.process_json ?? "{}") as { activationBlocked?: string };
      expect(process.activationBlocked).toContain("wire version");
      expect(process.activationBlocked).toContain(String(CONFIG_VERSION));
    } finally {
      cp.close();
    }
  });

  test("the refusal the Rust gateway is shown is the one this control plane answers", async () => {
    const cp = makeCp();
    try {
      // The gateway reads the status, the content type and the two numbers; nothing else matters.
      const { response } = await poll(cp, { wireVersion: CONFIG_VERSION - 1 });
      // `requestId` is minted per request and is the one member that changes run to run.
      const { requestId: _requestId, ...body } = (await response.json()) as Record<string, unknown>;
      await writeFixture(
        "migration_refusal",
        { status: response.status, contentType: response.headers.get("content-type"), body },
        "test/migration.test.ts",
      );
    } finally {
      cp.close();
    }
  });

  // A gateway speaking the previous version suspends admission: the gateway's half is
  // data-plane-rust/src/tests/migration.rs (a_gateway_speaking_another_wire_version_blocks_new_requests_until_confirmed).
});
