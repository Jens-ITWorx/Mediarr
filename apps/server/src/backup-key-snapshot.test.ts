import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { SecretBox } from "@mediarr/config";
import { createSqliteDb, migrateToLatest, nowIso, sql, type Db } from "@mediarr/database";
import { ProviderCredentialStore } from "@mediarr/metadata";
import { createBackup, verifyBackup } from "./services/backup.js";
import { SecretsKeyService } from "./services/secretsKey.js";

const KEY_A = "synthetic-backup-key-A-at-least-32-chars";
const KEY_B = "synthetic-backup-key-B-at-least-32-chars";

it("refuses a non-text archived migration name before emitting manifest metadata", async () => {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(path.join(parent, "mediarr-backup-key-snapshot-"));
  const sqlitePath = path.join(dir, "source.db");
  const source = createSqliteDb(sqlitePath);
  try {
    await migrateToLatest(source.db);
    await sql`insert into kysely_migration (name, timestamp) values (${Buffer.from("synthetic-blob-migration")}, ${nowIso()})`.execute(
      source.db
    );
    await expect(
      createBackup(source.db, { dataDir: dir, database: { driver: "sqlite", sqlitePath } })
    ).rejects.toThrow(/migration ledger/i);
  } finally {
    await source.destroy();
    if (
      path.dirname(realpathSync(dir)) !== parent ||
      !path.basename(dir).startsWith("mediarr-backup-key-snapshot-")
    )
      throw new Error("Unsafe fixture cleanup");
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it.each([
  "",
  "invalid\0fingerprint",
  "x".repeat(257),
  Buffer.from("synthetic-nontext-fingerprint"),
])(
  "refuses an ambiguous archived key fingerprint %#",
  async (value) => {
    const parent = realpathSync(tmpdir());
    const dir = mkdtempSync(path.join(parent, "mediarr-backup-key-snapshot-"));
    const sqlitePath = path.join(dir, "source.db");
    const source = createSqliteDb(sqlitePath);
    try {
      await migrateToLatest(source.db);
      await sql`insert into app_settings (key, value, updated_at) values ('secrets.keyFingerprint', ${value}, ${nowIso()})`.execute(
        source.db
      );
      await expect(
        createBackup(source.db, { dataDir: dir, database: { driver: "sqlite", sqlitePath } })
      ).rejects.toThrow(/fingerprint/i);
    } finally {
      await source.destroy();
      if (
        path.dirname(realpathSync(dir)) !== parent ||
        !path.basename(dir).startsWith("mediarr-backup-key-snapshot-")
      )
        throw new Error("Unsafe fixture cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000
);

it.each(["rotate", "first-key"] as const)(
  "binds a SQLite snapshot to its own key settings during %s",
  async (change) => {
    const parent = realpathSync(tmpdir());
    const dir = mkdtempSync(path.join(parent, "mediarr-backup-key-snapshot-"));
    const sqlitePath = path.join(dir, "source.db");
    const source = createSqliteDb(sqlitePath);
    let writer: ReturnType<typeof createSqliteDb> | undefined;
    let restored: ReturnType<typeof createSqliteDb> | undefined;
    try {
      await migrateToLatest(source.db);
      const store = (db: Db, key: string) =>
        new ProviderCredentialStore(db, () => undefined, new SecretBox(key));
      if (change === "rotate") {
        await store(source.db, KEY_A).set("tmdb", { TMDB_API_KEY: "synthetic-backup-secret" });
        expect(
          (await new SecretsKeyService(source.db, new SecretBox(KEY_A)).validate()).state
        ).toBe("ok");
      }
      writer = createSqliteDb(sqlitePath);
      let interleaved = false;
      // The live key changes on another connection right after the snapshot is written and before
      // its metadata is read: the manifest must describe the snapshot, not the live database.
      const backup = await createBackup(
        source.db,
        { dataDir: dir, database: { driver: "sqlite", sqlitePath } },
        {
          afterSnapshot: async () => {
            interleaved = true;
            if (change === "rotate")
              await new SecretsKeyService(writer!.db, new SecretBox(KEY_B, [KEY_A])).rotate();
            else {
              await store(writer!.db, KEY_B).set("tmdb", { TMDB_API_KEY: "new-live-secret-only" });
              await new SecretsKeyService(writer!.db, new SecretBox(KEY_B)).validate();
            }
          },
        }
      );
      expect(interleaved).toBe(true);
      expect(
        (
          await source.db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "secrets.keyFingerprint")
            .executeTakeFirstOrThrow()
        ).value
      ).toBe(SecretBox.fingerprintOf(KEY_B));
      expect(backup.keyFingerprint).toBe(
        change === "rotate" ? SecretBox.fingerprintOf(KEY_A) : null
      );
      expect(await verifyBackup({ dataDir: dir }, backup.name)).toMatchObject({ ok: true });
      if (change === "rotate") {
        const restorePath = path.join(dir, "restored.db");
        copyFileSync(path.join(dir, "backups", backup.dbFile), restorePath);
        restored = createSqliteDb(restorePath);
        expect(await store(restored.db, KEY_A).resolve("tmdb", "TMDB_API_KEY")).toBe(
          "synthetic-backup-secret"
        );
        await expect(store(restored.db, KEY_B).resolve("tmdb", "TMDB_API_KEY")).rejects.toThrow();
      }
      const manifestPath = path.join(dir, "backups", `${backup.name}.manifest.json`);
      const original = JSON.parse(readFileSync(manifestPath, "utf8"));
      expect(original.keyFingerprintSource).toBe("sqlite-snapshot-settings");
      for (const corruption of [
        { keyFingerprint: SecretBox.fingerprintOf(KEY_B) },
        { keyFingerprintSource: "unknown" },
      ]) {
        writeFileSync(manifestPath, JSON.stringify({ ...original, ...corruption }));
        expect(await verifyBackup({ dataDir: dir }, backup.name)).toMatchObject({ ok: false });
      }
      const { keyFingerprintSource: _source, ...legacy } = original;
      writeFileSync(
        manifestPath,
        JSON.stringify({ ...legacy, keyFingerprint: SecretBox.fingerprintOf(KEY_B) })
      );
      expect(await verifyBackup({ dataDir: dir }, backup.name)).toMatchObject({ ok: true });
    } finally {
      await restored?.destroy();
      await writer?.destroy();
      await source.destroy();
      if (
        path.dirname(realpathSync(dir)) !== parent ||
        !path.basename(dir).startsWith("mediarr-backup-key-snapshot-")
      )
        throw new Error("Unsafe fixture cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000
);
