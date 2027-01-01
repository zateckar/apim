/**
 * Carries the consumers' APIM keys over, so that nobody has to change a key on the day of the cutover.
 *
 * The management API mints every key and imports none, which is right for a product and wrong for this
 * one day. So this writes the key columns of subscriptions `apply` already created, directly in the
 * control plane's database, with the control plane STOPPED: it takes the same writer lock the control
 * plane holds, and fails while one is running. It changes key material only, never a subscription's state.
 *
 * The check that matters most: one key hash on two subscriptions makes a gateway refuse the whole
 * configuration document (the gateway's config.rs, "duplicate subscription key hash"), which is every
 * API and not two. So every key in the database is compared before anything is written, and the import is
 * one transaction.
 */
import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { decrypt, encrypt, verifyBackupKey } from "../control-plane/src/crypto.ts";
import { acquireWriter } from "../control-plane/src/writer.ts";
import { hashSubscriptionKey } from "../shared/keys.ts";

export interface KeyImport {
  /** What the source called it, for messages. */
  source: string;
  product: string;
  applicationId: string;
  environment: string;
  primary: string;
  secondary?: string | null;
}

export interface KeyImportResult {
  imported: number;
  unchanged: number;
}

interface Row {
  id: string;
  product: string;
  application_id: string;
  environment: string;
  state: string;
  primary_key_enc: string;
  secondary_key_enc: string | null;
}

export async function importKeys(
  paths: { dbPath: string; kekPath: string },
  keys: readonly KeyImport[],
  options: { dryRun?: boolean } = {},
): Promise<KeyImportResult> {
  if (!existsSync(paths.dbPath)) throw new Error(`no database at ${paths.dbPath}`);
  const lock = await acquireWriter({ ...paths, standby: false });
  const db = new Database(paths.dbPath, { readwrite: true, create: false, strict: true });
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
    const kek = verifyBackupKey(db as never, paths.kekPath);
    const rows = db
      .query<Row, []>(
        `SELECT s.id, p.name AS product, s.application_id, s.environment, s.state, s.primary_key_enc, s.secondary_key_enc
           FROM subscription s JOIN product p ON p.id = s.product_id
          WHERE s.state NOT IN ('revoked','cancelled','rejected')`,
      )
      .all();

    const problems: string[] = [];
    const wanted = new Map<string, KeyImport>();
    for (const key of keys) {
      const found = rows.filter(
        (row) => row.product === key.product && row.application_id === key.applicationId && row.environment === key.environment,
      );
      if (found.length !== 1) problems.push(`${key.source}: no live subscription of ${key.applicationId} to ${key.product} in ${key.environment}. Run apply first`);
      else if (found[0]!.state !== "active") problems.push(`${key.source}: its subscription is ${found[0]!.state}, not active`);
      else if (wanted.has(found[0]!.id)) problems.push(`${key.source}: ${wanted.get(found[0]!.id)!.source} already gives this subscription its keys`);
      else if (!key.primary) problems.push(`${key.source}: has no primary key`);
      else wanted.set(found[0]!.id, key);
    }

    // The database as it would be, compared by the hash a gateway indexes by.
    const holders = new Map<string, string>();
    const changes: Array<{ id: string; primary: string; secondary: string | null }> = [];
    for (const row of rows) {
      const key = wanted.get(row.id);
      const now = {
        primary: decrypt(row.primary_key_enc, kek),
        secondary: row.secondary_key_enc ? decrypt(row.secondary_key_enc, kek) : null,
      };
      // APIM allows both slots to hold one key. A gateway does not, so the second is left empty.
      const next = key
        ? { primary: key.primary, secondary: key.secondary && key.secondary !== key.primary ? key.secondary : null }
        : now;
      if (next.primary !== now.primary || next.secondary !== now.secondary) changes.push({ id: row.id, ...next });
      const name = key?.source ?? `${row.application_id} → ${row.product} (${row.environment})`;
      for (const [slot, value] of [["primary", next.primary], ["secondary", next.secondary]] as const) {
        if (!value) continue;
        // Per environment, because each gateway document holds one environment's keys.
        const hash = `${row.environment}:${hashSubscriptionKey(value)}`;
        const other = holders.get(hash);
        if (other) problems.push(`${name}: its ${slot} key is also held by ${other}`);
        else holders.set(hash, name);
      }
    }
    if (problems.length > 0) throw new Error(`nothing was imported:\n  ${problems.join("\n  ")}`);
    const result = { imported: changes.length, unchanged: wanted.size - changes.length };
    if (options.dryRun) return result;

    // The slot's age starts at the import. With the age APIM recorded, a key older than
    // SUBSCRIPTION_KEY_EXPIRE_DAYS would be refused from the first poll.
    const at = new Date().toISOString();
    const write = db.query(
      `UPDATE subscription SET primary_key_enc = ?, primary_key_at = ?, primary_key_expired_at = NULL,
              secondary_key_enc = ?, secondary_key_at = ?, secondary_key_expired_at = NULL, key_rotated_at = ?
        WHERE id = ? AND state = 'active'`,
    );
    db.transaction(() => {
      for (const change of changes) {
        const done = write.run(
          encrypt(change.primary, kek),
          at,
          change.secondary ? encrypt(change.secondary, kek) : null,
          change.secondary ? at : null,
          at,
          change.id,
        );
        if (done.changes < 1) throw new Error(`subscription ${change.id} changed during the import`);
      }
    }).immediate();
    return result;
  } finally {
    db.close();
    lock.close();
  }
}
