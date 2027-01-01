import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { convertGlobalRules } from "./migrate-global-rules.ts";
import { reindexAll } from "./search.ts";

export type DB = Database;

/**
 * Numbered migrations run at boot, tracked in `schema_version` (design section 13). SQLite's
 * ALTER TABLE is limited, so every change is a new numbered step rather than an edit.
 *
 * `foreignKeysOff` marks a migration that rebuilds a table. It is not cosmetic: `openDb` sets
 * `PRAGMA foreign_keys = ON`, SQLite *silently ignores* that pragma inside a transaction, and
 * with foreign keys on `DROP TABLE resource` deletes its rows first — cascading through every
 * revision, policy, route, binding and release row in the database. The pragma
 * therefore has to be toggled outside the transaction, by the runner, and `foreign_key_check`
 * has to be read rather than merely executed (review V1-02, V2-04).
 */
interface Migration {
  version: number;
  name: string;
  file: string;
  foreignKeysOff?: boolean;
}

export const MIGRATIONS: Migration[] = [
  { version: 1, name: "initial", file: "schema.sql" },
  { version: 2, name: "v2", file: "schema-002.sql", foreignKeysOff: true },
  { version: 3, name: "v3", file: "schema-003.sql" },
  { version: 4, name: "v4", file: "schema-004.sql" },
  { version: 5, name: "v5", file: "schema-005.sql" },
  { version: 6, name: "application ownership and workflows", file: "schema-006.sql", foreignKeysOff: true },
  {
    version: 7,
    name: "dev application ids, domains, gateway hostnames",
    file: "schema-007.sql",
    // It rewrites primary keys and every column that references them, so the constraint is off
    // while it runs and `foreign_key_check` decides afterwards whether it succeeded.
    foreignKeysOff: true,
  },
  {
    version: 8,
    name: "an environment has gateways, plural",
    file: "schema-008.sql",
    // Rebuilds `target`, which `gateway_instance` references.
    foreignKeysOff: true,
  },
  { version: 9, name: "a subscription's two keys have two ages", file: "schema-009.sql" },
  { version: 10, name: "an hour of bodies, asked for and dated", file: "schema-010.sql" },
  { version: 11, name: "a gateway's settings belong to the fleet", file: "schema-011.sql" },
  { version: 12, name: "a gateway has no kind", file: "schema-012.sql" },
  { version: 13, name: "egress is denied by rule, not allowed by list", file: "schema-013.sql" },
  { version: 14, name: "the gateway's own latency, below a millisecond", file: "schema-014.sql" },
  { version: 15, name: "an application keeps its own credentials", file: "schema-015.sql" },
  { version: 16, name: "a Kafka topic is produced to through a generated API", file: "schema-016.sql" },
  { version: 17, name: "a Kafka topic is sized and described, and access is granted to a principal", file: "schema-017.sql" },
  { version: 18, name: "a stage's own policy is the policy written there", file: "schema-018.sql" },
  { version: 19, name: "what nothing reads is not kept", file: "schema-019.sql" },
  { version: 20, name: "track changes to gateway configuration", file: "schema-020.sql" },
  { version: 21, name: "an MCP server is generated from a REST API", file: "schema-021.sql" },
  { version: 22, name: "which part of a gateway document a change touched", file: "schema-022.sql" },
  { version: 23, name: "what no gateway reads is not kept", file: "schema-023.sql" },
  // Read state moves from each browser to the control plane, per reader (notifications-and-mail).
  // The file name is distinctive so a parallel branch's step 24 cannot collide with it on disk.
  { version: 24, name: "mail read state, kept per reader", file: "schema-024-mail-read-state.sql" },
  // The shared Kafka proxy's writers come from the grants (kafka-rest-proxy), so a grant marks it.
  { version: 25, name: "a grant marks the shared Kafka proxy", file: "schema-025-kafka-writers.sql" },
  // A topic's size cap, written to the broker with half of it as its segment (kafka-workspace).
  { version: 26, name: "a topic's size cap", file: "schema-026-kafka-retention-bytes.sql" },
  // The last time an OIDC session's claims were confirmed, not merely refreshed (review 2026-12-11 §O4).
  { version: 27, name: "when OIDC claims were verified", file: "schema-027-claims-verified.sql" },
  // Whether the broker's topic is this portal's to delete, and whether a grant came with its parent
  // (kafka-workspace; review 2026-12-11 §K1, §K2).
  { version: 28, name: "a broker topic's claim, and a grant's companions", file: "schema-028-kafka-claims.sql" },
  // The KEK's verifier: a boot that cannot open this database's encrypted contents refuses to start
  // (review 2026-12-11 §R1).
  { version: 29, name: "the key-encryption key's verifier", file: "schema-029-kek-verifier.sql" },
  { version: 30, name: "integration quality and migrations", file: "schema-030-integration.sql" },
  { version: 31, name: "saved playground checks", file: "schema-031-checks.sql" },
  { version: 32, name: "promotion calendar", file: "schema-032-schedule.sql" },
  { version: 33, name: "diagnostics rollout", file: "schema-033-rollout.sql" },
  { version: 34, name: "simulated Kafka offsets", file: "schema-034-kafka-offsets.sql" },
  { version: 35, name: "gateway scale and quota receipts", file: "schema-035-scale.sql" },
  { version: 36, name: "storage integrity and catalog paths", file: "schema-036-integrity.sql", foreignKeysOff: true },
  { version: 37, name: "catalog projection keys and smaller indexes", file: "schema-037-catalog.sql" },
  { version: 38, name: "compact search and subscription paging", file: "schema-038-projection.sql" },
  { version: 39, name: "retained request totals", file: "schema-039-popularity.sql" },
  { version: 40, name: "usage and reversible suspension", file: "schema-040-inactivity.sql" },
  { version: 41, name: "verified inactivity intervals", file: "schema-041-coverage.sql" },
  { version: 42, name: "dedicated gateway usage", file: "schema-042-usage.sql" },
  { version: 43, name: "sessions keyed by a digest", file: "schema-043-session-digest.sql" },
  { version: 44, name: "cut playground bodies", file: "schema-044-playground-body.sql" },
  { version: 45, name: "global rules and exceptions", file: "schema-045-global-rules.sql" },
  { version: 46, name: "when a due promotion is tried again", file: "schema-046-schedule-retry.sql" },
];

/**
 * The migrations live in `control-plane/migrations/`, beside the code that runs them but not
 * *among* it: they are data this module reads at boot, not modules anything imports, and mixing
 * them into `src/` made the one directory somebody greps for a function also the directory that
 * answers for the schema's history.
 */
function sqlFor(file: string): string {
  return readFileSync(fileURLToPath(new URL(`../migrations/${file}`, import.meta.url)), "utf8");
}

export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  try {
    migrate(db);
    db.exec("PRAGMA optimize=0x10002");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * A consistent copy of a live database at `destination` (review 2026-12-11 §R1). `VACUUM INTO` reads
 * through the write-ahead log, so the copy is one point in time and is a single self-contained file.
 * A file copy of `apim.sqlite` taken while the portal runs can miss pages that are still in
 * `apim.sqlite-wal`, and restores to a database that is quietly older than its key or newer than it.
 * SQLite refuses a destination that already exists, which is what a backup should do.
 */
export function backupDatabase(db: DB, destination: string): void {
  mkdirSync(dirname(destination), { recursive: true });
  db.run("VACUUM INTO ?", [destination]);
}

// Abort before any table copy. Report counts and table names without logging credentials.
function preflight36(db: DB): void {
  const checks: [string, string][] = [
    ["subscription", "state NOT IN ('pending','activating','active','revoking','revoked','cancelled','rejected')"],
    ["product_member", "(SELECT application_id FROM product WHERE id=product_id) IS NOT (SELECT application_id FROM resource WHERE id=resource_id)"],
    ["usage_counter", "scope_kind NOT IN ('route','operation','product') OR typeof(period_sec)<>'integer' OR period_sec NOT BETWEEN 60 AND 31622400 OR typeof(count)<>'integer' OR count<0"],
    ["gateway_setting", "(scope='fleet' AND scope_id<>'') OR NOT json_valid(value_json)"],
    ["policy_entry", "NOT json_valid(value_json)"],
    ["global_policy_entry", "NOT json_valid(value_json)"],
    ...["release", "release_plan"].map((t): [string,string] =>
      [t, `NOT EXISTS(SELECT 1 FROM revision v WHERE v.id=${t}.revision_id AND v.resource_id=${t}.resource_id)`]),
    ...["route_gateway", "gateway_retirement"].map((t): [string,string] =>
      [t, `NOT EXISTS(SELECT 1 FROM target g WHERE g.id=${t}.target_id AND g.environment=${t}.environment)`]),
  ];
  for (const {tbl, col} of db.query<{tbl:string; col:string}, []>(
    `SELECT t.name AS tbl, c.name AS col FROM pragma_table_list t JOIN pragma_table_info(t.name) c
     WHERE t.schema='main' AND t.type='table' AND t.name NOT LIKE 'sqlite_%'
       AND c.pk>0 AND c.type='TEXT' AND c."notnull"=0`,
  ).all()) {
    if (!/^[a-z_]+$/.test(tbl) || !/^[a-z_]+$/.test(col)) throw new Error("Unexpected legacy identity");
    checks.push([tbl, `${col} IS NULL`]);
  }
  for (const [table, predicate] of checks) {
    const n = db.query<{n:number}, []>(`SELECT count(*) n FROM ${table} WHERE ${predicate}`).get()!.n;
    if (n) throw new Error(`Migration 36 refused ${n} invalid row(s) in ${table} (${predicate})`);
  }
}

export function migrate(db: DB): void {
  const hasVersions = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'")
    .get();
  const current = hasVersions
    ? (db.query<{ v: number | null }, []>("SELECT MAX(version) AS v FROM schema_version").get()?.v ?? 0)
    : 0;

  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;

    const apply = db.transaction(() => {
      if (migration.version === 36) preflight36(db);
      db.exec(sqlFor(migration.file));
      if (migration.version === 45) convertGlobalRules(db);
      if (migration.foreignKeysOff) {
        // `query` rather than `prepare`: a prepared statement that is never finalized keeps the
        // database file open, which on Windows makes the file undeletable afterwards.
        const violations = db.query("PRAGMA foreign_key_check").all() as Array<{
          table: string;
          rowid: number;
          parent: string;
        }>;
        if (violations.length > 0) {
          const first = violations[0]!;
          throw new Error(
            `migration ${migration.version} (${migration.name}) left ${violations.length} ` +
              `foreign key violation(s), first in ${first.table} rowid ${first.rowid} ` +
              `referencing ${first.parent}; rolling back`,
          );
        }
      }
      db.run("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)", [
        migration.version,
        new Date().toISOString(),
      ]);
    });

    if (!migration.foreignKeysOff) {
      apply();
      continue;
    }
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      apply();
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }

  // The catalog's index is a projection over data the migrations only moved, and SQL cannot build
  // it: what it indexes includes operation ids inside `revision.model` as JSON `[R2-10]`. So it is
  // built here, after the schema is current, and an upgraded database arrives searchable rather
  // than empty until somebody happens to edit every resource.
  if (current < 3) reindexAll(db);
}

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * When a durable row that just failed its `attempts`-th try is due again: doubling from a second,
 * capped at five minutes. One schedule for the three queues that retry — jobs, operations and the
 * integration outbox — which each used to spell it out, and could drift apart one edit at a time.
 * Here rather than in `jobs.ts` because the runner imports the other two queues.
 */
export function retryAt(attempts: number): string {
  return new Date(Date.now() + Math.min(300_000, 1000 * 2 ** Math.min(attempts, 8))).toISOString();
}

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** `res_k3f9…` — readable in logs, no collision handling needed at this scale. */
export function newId(prefix: string): string {
  const bytes = randomBytes(10);
  let out = "";
  for (const byte of bytes) out += ID_ALPHABET[byte % ID_ALPHABET.length];
  return `${prefix}_${out}`;
}
