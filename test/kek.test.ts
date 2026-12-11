import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encrypt, decrypt, loadKek } from "../control-plane/src/crypto.ts";
import { backupDatabase, openDb, type DB } from "../control-plane/src/db.ts";

/**
 * The key-encryption key belongs to one database (review 2026-12-11 §R1). These tests pin the boot
 * decisions: a key is generated only for an empty installation, a key that does not open the
 * database refuses to start, and a backup taken while the portal is running restores with its key.
 */

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "apim-kek-"));
}

/** An encrypted app credential, put in the way the portal writes one. Foreign keys are off for the
 * insert only, because this test is about the key and not the application that owns the row. */
function storeSecret(db: DB, kek: Buffer): void {
  db.exec("PRAGMA foreign_keys = OFF");
  db.run(
    `INSERT INTO app_credential (id, application_id, environment, name, kind, secret_enc, created_by, created_at)
     VALUES ('cred_1', 'application_none', 'dev', 'backend', 'secret', ?, 'test', '2026-12-11T00:00:00Z')`,
    [encrypt("s3cret-value", kek)],
  );
  db.exec("PRAGMA foreign_keys = ON");
}

function boot(dir: string) {
  const db = openDb(join(dir, "db.sqlite"));
  return { db, kekPath: join(dir, "kek.key") };
}

describe("loadKek", () => {
  test("an empty installation generates a key and writes its verifier", () => {
    const dir = scratch();
    try {
      const { db, kekPath } = boot(dir);
      const kek = loadKek(db, kekPath);
      expect(kek.length).toBe(32);
      expect(existsSync(kekPath)).toBe(true);
      const verifier = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM kek_verifier").get();
      expect(verifier?.n).toBe(1);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a restart with the same database and key loads the same key", () => {
    const dir = scratch();
    try {
      const first = boot(dir);
      const kek = loadKek(first.db, first.kekPath);
      storeSecret(first.db, kek);
      first.db.close();

      const second = boot(dir);
      const again = loadKek(second.db, second.kekPath);
      expect(again.equals(kek)).toBe(true);
      second.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing key file on an installation with a verifier refuses to start, and generates nothing", () => {
    const dir = scratch();
    try {
      const first = boot(dir);
      loadKek(first.db, first.kekPath);
      first.db.close();
      rmSync(join(dir, "kek.key"));

      const second = boot(dir);
      expect(() => loadKek(second.db, second.kekPath)).toThrow("is missing");
      expect(existsSync(second.kekPath)).toBe(false);
      second.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a replaced key file refuses to start, because its verifier does not decrypt", () => {
    const dir = scratch();
    try {
      const first = boot(dir);
      loadKek(first.db, first.kekPath);
      first.db.close();
      writeFileSync(join(dir, "kek.key"), Buffer.alloc(32, 7).toString("base64"));

      const second = boot(dir);
      expect(() => loadKek(second.db, second.kekPath)).toThrow("does not open this database");
      second.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing key file with encrypted contents but no verifier still refuses to start", () => {
    // An installation from before migration 31: the rows are there and nothing says which key wrote them.
    const dir = scratch();
    try {
      const first = boot(dir);
      const kek = loadKek(first.db, first.kekPath);
      storeSecret(first.db, kek);
      first.db.run("DELETE FROM kek_verifier");
      first.db.close();
      rmSync(join(dir, "kek.key"));

      const second = boot(dir);
      expect(() => loadKek(second.db, second.kekPath)).toThrow("is missing");
      second.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an installation without a verifier gets one under the key that opens its contents", () => {
    const dir = scratch();
    try {
      const first = boot(dir);
      const kek = loadKek(first.db, first.kekPath);
      storeSecret(first.db, kek);
      first.db.run("DELETE FROM kek_verifier");
      first.db.close();

      const second = boot(dir);
      expect(loadKek(second.db, second.kekPath).equals(kek)).toBe(true);
      const verifier = second.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM kek_verifier").get();
      expect(verifier?.n).toBe(1);
      second.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an installation without a verifier and a key that opens nothing is refused, not blessed", () => {
    const dir = scratch();
    try {
      const first = boot(dir);
      const kek = loadKek(first.db, first.kekPath);
      storeSecret(first.db, kek);
      first.db.run("DELETE FROM kek_verifier");
      first.db.close();
      writeFileSync(join(dir, "kek.key"), Buffer.alloc(32, 9).toString("base64"));

      const second = boot(dir);
      expect(() => loadKek(second.db, second.kekPath)).toThrow("does not open this database's encrypted contents");
      const verifier = second.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM kek_verifier").get();
      expect(verifier?.n).toBe(0);
      second.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a backup taken while the database is open restores with its key", () => {
    const dir = scratch();
    try {
      const live = boot(dir);
      const kek = loadKek(live.db, live.kekPath);
      storeSecret(live.db, kek);
      const copy = join(dir, "backup", "apim-backup.sqlite");
      backupDatabase(live.db, copy);
      live.db.close();
      expect(existsSync(copy)).toBe(true);

      // The restore: the copy is opened as the database, with the key from the same backup set.
      const restoredDb = openDb(copy);
      const restoredKek = loadKek(restoredDb, live.kekPath);
      const row = restoredDb
        .query<{ secret_enc: string }, []>("SELECT secret_enc FROM app_credential WHERE id = 'cred_1'")
        .get();
      expect(decrypt(row!.secret_enc, restoredKek)).toBe("s3cret-value");
      restoredDb.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a backup refuses a destination that already exists", () => {
    const dir = scratch();
    try {
      const live = boot(dir);
      loadKek(live.db, live.kekPath);
      const copy = join(dir, "apim-backup.sqlite");
      backupDatabase(live.db, copy);
      expect(() => backupDatabase(live.db, copy)).toThrow();
      live.db.close();
      expect(readFileSync(copy).length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
