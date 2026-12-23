import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DB } from "./db.ts";

/**
 * Subscription keys and (later) certificate private keys are encrypted at rest with a KEK
 * (design section 4). In production the KEK is a Key Vault reference; the MVP keeps it in a file
 * and says so loudly on first creation.
 */

/**
 * The columns whose values a wrong KEK fails to open. A database with any of them populated is an
 * installation with encrypted contents, and a KEK that cannot open one is not its key.
 */
const ENCRYPTED_COLUMNS: ReadonlyArray<readonly [table: string, column: string]> = [
  ["certificate", "key_enc"],
  ["session", "refresh_token_enc"],
  ["subscription", "primary_key_enc"],
  ["subscription", "secondary_key_enc"],
  ["app_credential", "secret_enc"],
  ["saved_check", "expected_enc"],
  ["promotion_schedule", "command_enc"],
];

/** What the verifier row encrypts. Fixed, and not secret: its only job is to fail under another key. */
const VERIFIER_PLAINTEXT = "apim key-encryption key verifier v1";

/**
 * Loads the KEK for `db` from `path`, and refuses to start when the key does not belong to the
 * database (review 2026-12-11 §R1).
 *
 * The previous behaviour generated a new key whenever the file was missing, and answered `/readyz`
 * with 200 while every gateway poll failed on a subscription key it could not decrypt. Now:
 *
 *  - an **empty** installation (no verifier, no encrypted row) gets a generated key, and the verifier
 *    is written under it;
 *  - a missing key file on an installation that has either refuses to start, naming the file;
 *  - a key file that does not open the verifier refuses to start;
 *  - an installation that predates the verifier (migration 29) gets one on the first boot — but only
 *    if the key opens an encrypted value that is already there. A key that opens nothing is refused,
 *    because writing a verifier under it would bless the wrong key.
 */
export function loadKek(db: DB, path: string): Buffer {
  const verifier = db
    .query<{ check_enc: string }, []>("SELECT check_enc FROM kek_verifier WHERE id = 1")
    .get();
  const sample = firstEncryptedValue(db);

  if (!existsSync(path)) {
    if (verifier || sample !== null) {
      throw new Error(
        `KEK file ${path} is missing, but this database holds encrypted contents` +
          (verifier ? " (its verifier is written)" : "") +
          ". Refusing to start: a new key cannot open them, and the portal would answer its health " +
          "check while every gateway poll failed. Restore the key that was used with this database " +
          "(README.md, Backup and restore).",
      );
    }
    const kek = generateKek(path);
    writeVerifier(db, kek);
    return kek;
  }

  const kek = readKek(path);
  if (verifier) {
    if (decryptOrNull(verifier.check_enc, kek) !== VERIFIER_PLAINTEXT) {
      throw new Error(
        `KEK file ${path} does not open this database: its verifier does not decrypt under it. ` +
          "Refusing to start. Point KEK_PATH at the key this database was written with.",
      );
    }
    return kek;
  }
  if (sample !== null && decryptOrNull(sample, kek) === null) {
    throw new Error(
      `KEK file ${path} does not open this database's encrypted contents. Refusing to start. ` +
        "Point KEK_PATH at the key this database was written with.",
    );
  }
  writeVerifier(db, kek);
  return kek;
}

function readKek(path: string): Buffer {
  const kek = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
  if (kek.length !== 32) throw new Error(`KEK at ${path} is not 32 bytes`);
  return kek;
}

function generateKek(path: string): Buffer {
  mkdirSync(dirname(path), { recursive: true });
  const kek = randomBytes(32);
  writeFileSync(path, kek.toString("base64"), { mode: 0o600 });
  if (process.env.NODE_ENV !== "test") {
    console.warn(
      `[crypto] generated a development KEK at ${path}. Anything encrypted with it is lost if the file is.`,
    );
  }
  return kek;
}

function writeVerifier(db: DB, kek: Buffer): void {
  db.run("INSERT OR REPLACE INTO kek_verifier (id, check_enc, created_at) VALUES (1, ?, ?)", [
    encrypt(VERIFIER_PLAINTEXT, kek),
    new Date().toISOString(),
  ]);
}

/** Read-only check on the exact file before any rehearsal migrations. */
export function verifyBackupKey(db: DB, kekPath: string): Buffer {
  const verifier = db.query<{ check_enc: string }, []>("SELECT check_enc FROM kek_verifier WHERE id=1").get();
  const key = readKek(kekPath);
  if (!verifier || decryptOrNull(verifier.check_enc, key) !== VERIFIER_PLAINTEXT) {
    throw new Error("Missing verifier or incorrect backup key");
  }
  return key;
}

/** Recovery verifies every ciphertext, including those a normal startup never needs to open. */
export function verifyContents(db: DB, kekPath: string): number {
  const key = verifyBackupKey(db, kekPath);
  let checked = 0;
  for (const [table, column] of ENCRYPTED_COLUMNS) {
    // A snapshot taken before schema 31 has no checks until the drill migrates its copy.
    if (table === "promotion_schedule" && !db.query("SELECT 1 FROM schema_version WHERE version=32").get()) continue;
    if (table === "saved_check" && !db.query("SELECT 1 FROM schema_version WHERE version=31").get()) continue;
    const rows = db.query<{ v: string }, []>(`SELECT ${column} AS v FROM ${table} WHERE ${column} IS NOT NULL`);
    for (const row of rows.iterate()) {
      if (decryptOrNull(row.v, key) === null) throw new Error(`Invalid encrypted value in ${table}.${column}`);
      checked++;
    }
  }
  return checked;
}

/** One stored encrypted value, if the installation has any. */
function firstEncryptedValue(db: DB): string | null {
  for (const [table, column] of ENCRYPTED_COLUMNS) {
    const row = db
      .query<{ v: string }, []>(`SELECT ${column} AS v FROM ${table} WHERE ${column} IS NOT NULL LIMIT 1`)
      .get();
    if (row) return row.v;
  }
  return null;
}

function decryptOrNull(stored: string, kek: Buffer): string | null {
  try {
    return decrypt(stored, kek);
  } catch {
    // GCM authentication fails under any key but the one that encrypted the value.
    return null;
  }
}

/** AES-256-GCM; the stored form is base64(iv | tag | ciphertext). */
export function encrypt(plaintext: string, kek: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", kek, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

export function decrypt(stored: string, kek: Buffer): string {
  const raw = Buffer.from(stored, "base64");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const decipher = createDecipheriv("aes-256-gcm", kek, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

/** `sk_dev_<32 url-safe chars>` — the value a consumer puts in X-Api-Key. */
export function mintSubscriptionKey(environment: string): string {
  return `sk_${environment}_${randomBytes(24).toString("base64url")}`;
}

/** The config document carries hashes, never keys (design section 8.5 needs only the mapping). */
export { hashSubscriptionKey as hashKey } from "../../shared/keys.ts";

/** Per-instance bearer token for the config poll, hashed at rest. */
/** What the session cookie carries. Only its digest is stored (`auth.ts`, `sessionIdFor`). */
export function mintSessionToken(): string {
  return `ses_${randomBytes(32).toString("base64url")}`;
}

export function mintInstanceToken(): string {
  return `gwt_${randomBytes(32).toString("base64url")}`;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
