import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSqliteDb,
  migrations,
  Migrator,
  sql,
  type DbHandle,
  type Migration,
  type MigrationProvider,
} from "@mediarr/database";
import { MovieRepository } from "@mediarr/domain";
import { restoreDrill, verifyBackup } from "./services/backup.js";
import { prepareDatabase } from "./services/upgrade.js";
import * as backupService from "./services/backup.js";
import {
  readRollbackPoint,
  ROLLBACK_POINT_FILE,
  ROLLBACK_POINT_MAX_AGE_MS,
  writeRollbackPoint,
} from "./services/rollbackPoint.js";

/** Migration-safe upgrade path (M16): pre-backup, downgrade refusal, migration lock. */

let tmp: string;
let dbPath: string;
let handle: DbHandle;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-upgrade-"));
  dbPath = path.join(tmp, "mediarr.db");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await handle?.destroy().catch(() => undefined);
  rmSync(tmp, { recursive: true, force: true });
});

const config = () => ({
  dataDir: tmp,
  database: { driver: "sqlite" as const, sqlitePath: dbPath },
});

async function applyFirst(count: number): Promise<void> {
  const subset = Object.fromEntries(Object.entries(migrations).slice(0, count));
  const provider: MigrationProvider = {
    async getMigrations(): Promise<Record<string, Migration>> {
      return subset;
    },
  };
  const bootstrap = createSqliteDb(dbPath);
  const migrator = new Migrator({ db: bootstrap.db, provider });
  const { error } = await migrator.migrateToLatest();
  if (error) throw error;
  await bootstrap.destroy();
}

describe("prepareDatabase", () => {
  it("fresh install: migrates fully, no pre-backup needed", async () => {
    handle = createSqliteDb(dbPath);
    const report = await prepareDatabase(handle, config());
    expect(report.appliedBefore).toBe(0);
    expect(report.pending.length).toBe(Object.keys(migrations).length);
    expect(report.backupName).toBeNull();
  });

  it("EXISTING install with pending migrations gets an automatic pre-migration backup", async () => {
    await applyFirst(Object.keys(migrations).length - 1); // an older release's schema
    handle = createSqliteDb(dbPath);
    const report = await prepareDatabase(handle, config());
    expect(report.pending).toEqual([Object.keys(migrations).sort().at(-1)]);
    expect(report.backupName).toMatch(/^backup-/);
    expect(existsSync(path.join(tmp, "backups", `${report.backupName}.db`))).toBe(true);
    const manifest = JSON.parse(
      readFileSync(path.join(tmp, "backups", `${report.backupName}.manifest.json`), "utf8")
    );
    expect(manifest.schemaVersion).toBe(Object.keys(migrations).sort().at(-2));
    expect(manifest.schemaVersionSource).toBe("sqlite-snapshot-ledger");
    // and the schema is now current
    const applied = await sql<{ n: number }>`select count(*) as n from kysely_migration`.execute(
      handle.db
    );
    expect(Number(applied.rows[0]!.n)).toBe(Object.keys(migrations).length);
  });

  /** A start whose migration failed left this snapshot and point behind (the schema rolled back). */
  async function failedAttemptLeftBehind(createdAt?: string): Promise<string> {
    const names = Object.keys(migrations).sort();
    await applyFirst(names.length - 1);
    const previous = createSqliteDb(dbPath);
    const backup = await backupService.createBackup(previous.db, config());
    await previous.destroy();
    writeRollbackPoint(config(), {
      backupName: backup.name,
      appliedBefore: names.slice(0, -1),
      pending: names.slice(-1),
    });
    if (createdAt) {
      const file = path.join(tmp, ROLLBACK_POINT_FILE);
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), createdAt }));
    }
    return backup.name;
  }

  const snapshots = () =>
    readdirSync(path.join(tmp, "backups")).filter((name) => name.endsWith(".db"));

  it("a restart after a failed migration reuses its snapshot instead of adding another backup", async () => {
    const previous = await failedAttemptLeftBehind();
    const before = snapshots();
    handle = createSqliteDb(dbPath);
    const report = await prepareDatabase(handle, config());
    expect(report.backupName).toBe(previous);
    expect(snapshots()).toEqual(before);
    expect(readRollbackPoint(config())?.backupName).toBe(previous);
  });

  it("an old snapshot for the same pending set is not reused", async () => {
    const previous = await failedAttemptLeftBehind(
      new Date(Date.now() - ROLLBACK_POINT_MAX_AGE_MS - 60_000).toISOString()
    );
    handle = createSqliteDb(dbPath);
    const report = await prepareDatabase(handle, config());
    expect(report.backupName).toMatch(/^backup-/);
    expect(report.backupName).not.toBe(previous);
    expect(readRollbackPoint(config())?.backupName).toBe(report.backupName);
  });

  it("REFUSES to start against a newer schema (downgrade guard)", async () => {
    await applyFirst(Object.keys(migrations).length);
    handle = createSqliteDb(dbPath);
    await sql`insert into kysely_migration (name, timestamp) values ('9999_from_the_future', ${new Date().toISOString()})`.execute(
      handle.db
    );
    await expect(prepareDatabase(handle, config())).rejects.toThrow(/NEWER|newer/);
  });

  it("refuses a concurrent migration (fresh lock) but clears a stale one", async () => {
    await applyFirst(Object.keys(migrations).length - 1);
    handle = createSqliteDb(dbPath);
    const lockPath = path.join(tmp, "migration.lock");

    writeFileSync(lockPath, `12345 ${Date.now()}`); // fresh lock: someone is migrating
    await expect(prepareDatabase(handle, config())).rejects.toThrow(/another Mediarr process/);

    writeFileSync(lockPath, `12345 ${Date.now() - 11 * 60 * 1000}`); // stale: migrator died
    const report = await prepareDatabase(handle, config());
    expect(report.backupName).toMatch(/^backup-/);
    expect(existsSync(lockPath)).toBe(false); // lock released after success
  });

  it("an already-current schema ignores crashed or malformed migration locks", async () => {
    await applyFirst(Object.keys(migrations).length);
    handle = createSqliteDb(dbPath);
    const lockPath = path.join(tmp, "migration.lock");
    for (const lock of [`12345 ${Date.now()}`, "interrupted lock write"]) {
      writeFileSync(lockPath, lock);
      const report = await prepareDatabase(handle, config());
      expect(report.pending).toEqual([]);
      expect(report.backupName).toBeNull();
      expect(readFileSync(lockPath, "utf8")).toBe(lock);
    }
  });

  it("a fresh install does not inspect a leftover migration lock", async () => {
    handle = createSqliteDb(dbPath);
    const lockPath = path.join(tmp, "migration.lock");
    writeFileSync(lockPath, "interrupted lock write");
    const report = await prepareDatabase(handle, config());
    expect(report.appliedBefore).toBe(0);
    expect(report.backupName).toBeNull();
    expect(readFileSync(lockPath, "utf8")).toBe("interrupted lock write");
  });

  it("only one starter reclaims a stale migration lock", async () => {
    await applyFirst(Object.keys(migrations).length - 1);
    handle = createSqliteDb(dbPath);
    const lockPath = path.join(tmp, "migration.lock");
    writeFileSync(lockPath, `12345 ${Date.now() - 11 * 60 * 1000}`);
    const results = await Promise.allSettled([
      prepareDatabase(handle, config()),
      prepareDatabase(handle, config()),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((result) => result.status === "rejected");
    expect(failed?.status === "rejected" && String(failed.reason)).toMatch(
      /another Mediarr process/
    );
    expect(existsSync(lockPath)).toBe(false);
    const applied = await sql<{ n: number }>`select count(*) as n from kysely_migration`.execute(
      handle.db
    );
    expect(Number(applied.rows[0]!.n)).toBe(Object.keys(migrations).length);
  });

  it("refuses lost lock ownership and preserves the successor's claim", async () => {
    await applyFirst(Object.keys(migrations).length - 1);
    handle = createSqliteDb(dbPath);
    const lockPath = path.join(tmp, "migration.lock");
    const successor = `54321 ${Date.now()} successor`;
    const originalBackup = backupService.createBackup;
    vi.spyOn(backupService, "createBackup").mockImplementationOnce(async (...args) => {
      const result = await originalBackup(...args);
      writeFileSync(lockPath, successor);
      return result;
    });
    await expect(prepareDatabase(handle, config())).rejects.toThrow(/ownership changed/);
    expect(readFileSync(lockPath, "utf8")).toBe(successor);
    const applied = await sql<{ n: number }>`select count(*) as n from kysely_migration`.execute(
      handle.db
    );
    expect(Number(applied.rows[0]!.n)).toBe(Object.keys(migrations).length - 1);
  });

  it("rehearses upgrade, rollback to the previous schema, and re-upgrade", async () => {
    const previousCount = Object.keys(migrations).length - 1;
    await applyFirst(previousCount);
    handle = createSqliteDb(dbPath);
    const movieId = await new MovieRepository(handle.db).create({
      title: "Rehearsal fixture",
      year: 2026,
    });
    await handle.db
      .insertInto("app_settings")
      .values({ key: "provider.fixture", value: "sanitized", updated_at: new Date().toISOString() })
      .execute();

    const upgraded = await prepareDatabase(handle, config());
    expect(upgraded.backupName).toMatch(/^backup-/);
    const backupName = upgraded.backupName!;
    expect((await verifyBackup(config(), backupName)).ok).toBe(true);
    const manifestPath = path.join(tmp, "backups", `${backupName}.manifest.json`);
    const originalManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...originalManifest, schemaVersion: "9999_wrong_label" })
    );
    const mislabeled = await verifyBackup(config(), backupName);
    expect(mislabeled.ok).toBe(false);
    expect(mislabeled.checks.find((check) => check.name === "schema-label")?.ok).toBe(false);
    const legacyManifest = { ...originalManifest, schemaVersion: "9999_legacy_code_label" };
    delete legacyManifest.schemaVersionSource;
    writeFileSync(manifestPath, JSON.stringify(legacyManifest));
    const legacy = await verifyBackup(config(), backupName);
    expect(legacy.ok).toBe(true);
    expect(legacy.checks.some((check) => check.name === "schema-label")).toBe(false);
    writeFileSync(manifestPath, JSON.stringify(originalManifest));
    expect((await restoreDrill(config(), backupName)).ok).toBe(true);
    expect(
      await handle.db
        .selectFrom("movies")
        .select("identity_id")
        .where("identity_id", "=", movieId)
        .executeTakeFirst()
    ).toEqual({ identity_id: movieId });

    // Simulate the operator restoring the automatic pre-migration backup before starting the older
    // image. The old migration set can open it and still see the representative library row.
    await handle.destroy();
    copyFileSync(path.join(tmp, "backups", `${backupName}.db`), dbPath);
    handle = createSqliteDb(dbPath);
    const previousProvider: MigrationProvider = {
      async getMigrations(): Promise<Record<string, Migration>> {
        return Object.fromEntries(Object.entries(migrations).slice(0, previousCount));
      },
    };
    const previousMigrator = new Migrator({ db: handle.db, provider: previousProvider });
    const previous = await previousMigrator.migrateToLatest();
    if (previous.error) throw previous.error;
    expect(
      await handle.db
        .selectFrom("movies")
        .select("identity_id")
        .where("identity_id", "=", movieId)
        .executeTakeFirst()
    ).toEqual({ identity_id: movieId });

    // Start the current image again against the rolled-back database: pending migrations are applied
    // once more and the fixture remains intact.
    await handle.destroy();
    handle = createSqliteDb(dbPath);
    const reupgraded = await prepareDatabase(handle, config());
    expect(reupgraded.pending).toHaveLength(1);
    const applied = await sql<{ n: number }>`select count(*) as n from kysely_migration`.execute(
      handle.db
    );
    expect(Number(applied.rows[0]!.n)).toBe(Object.keys(migrations).length);
    expect(
      await handle.db
        .selectFrom("movies")
        .select("identity_id")
        .where("identity_id", "=", movieId)
        .executeTakeFirst()
    ).toEqual({ identity_id: movieId });
  });
});
