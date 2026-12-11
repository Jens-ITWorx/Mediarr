import { appendFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteDb, migrations, Migrator, sql, type DbHandle } from "@mediarr/database";
import { backupsDir, createBackup } from "./backup.js";
import { prepareDatabase } from "./upgrade.js";
import { readRollbackPoint, restoreRollbackPointIfNeeded, ROLLBACK_POINT_MAX_AGE_MS, writeRollbackPoint } from "./rollbackPoint.js";

/** A rolled-back image must come back up on the snapshot taken before the failed build migrated. */

let tmp: string;
let dbPath: string;
let handle: DbHandle | undefined;
const FUTURE = ["9998_future_one", "9999_future_two"];

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-rollback-"));
  dbPath = path.join(tmp, "mediarr.db");
});
afterEach(async () => {
  await handle?.destroy().catch(() => undefined);
  handle = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

const config = () => ({ dataDir: tmp, database: { driver: "sqlite" as const, sqlitePath: dbPath } });
const setting = async (db: DbHandle["db"], value: string) =>
  sql`insert into app_settings (key, value, updated_at) values ('rollback.test', ${value}, ${new Date().toISOString()})
      on conflict (key) do update set value = excluded.value`.execute(db);
const readSetting = async (db: DbHandle["db"]) =>
  (await sql<{ value: string }>`select value from app_settings where key = 'rollback.test'`.execute(db)).rows[0]?.value;

/** What a newer build does on start: snapshot, record the point, migrate, then write new data. */
async function newerBuildMigrates(extraUnknown: string[] = []): Promise<string> {
  handle = createSqliteDb(dbPath);
  await prepareDatabase(handle, config());
  await setting(handle.db, "before the failed deploy");
  const backup = await createBackup(handle.db, config());
  writeRollbackPoint(config(), { backupName: backup.name, appliedBefore: Object.keys(migrations), pending: FUTURE, recordedBy: "newer" });
  for (const name of [...FUTURE, ...extraUnknown])
    await sql`insert into kysely_migration (name, timestamp) values (${name}, ${new Date().toISOString()})`.execute(handle.db);
  await setting(handle.db, "written by the failed build");
  await handle.destroy();
  handle = undefined;
  return backup.name;
}

describe("rollback point", () => {
  it("restores the pre-migration snapshot, keeps the newer database aside and starts again", async () => {
    const backupName = await newerBuildMigrates();

    const outcome = await restoreRollbackPointIfNeeded(config(), { enabled: true });
    expect(outcome).toMatchObject({ restored: true, backupName, unknown: FUTURE });
    if (!outcome.restored) throw new Error("unreachable");
    expect(existsSync(outcome.setAside)).toBe(true);
    // The point is used up and kept as a record: a second start restores nothing.
    expect(readRollbackPoint(config())).toBeNull();
    expect(readdirSync(tmp).some((name) => name.startsWith("rollback-point.restored-"))).toBe(true);

    handle = createSqliteDb(dbPath);
    const report = await prepareDatabase(handle, config());
    expect(report.pending).toEqual([]);
    expect(await readSetting(handle.db)).toBe("before the failed deploy");
    await handle.destroy();
    handle = undefined;
    expect(await restoreRollbackPointIfNeeded(config(), { enabled: true })).toMatchObject({ restored: false });

    // Nothing was deleted: the newer database still holds what the failed build wrote.
    const aside = createSqliteDb(outcome.setAside);
    expect(await readSetting(aside.db)).toBe("written by the failed build");
    await aside.destroy();
  });

  it("does nothing while the schema is known, and refuses as before when switched off", async () => {
    handle = createSqliteDb(dbPath);
    await prepareDatabase(handle, config());
    await handle.destroy();
    handle = undefined;
    expect(await restoreRollbackPointIfNeeded(config(), { enabled: true })).toMatchObject({ restored: false });

    await newerBuildMigrates();
    expect(await restoreRollbackPointIfNeeded(config(), { enabled: false })).toMatchObject({
      restored: false,
      reason: "automatic rollback restore is switched off",
    });
    handle = createSqliteDb(dbPath);
    await expect(prepareDatabase(handle, config())).rejects.toThrow(/NEWER/);
  });

  it("never restores from an old point, a changed database or a damaged snapshot", async () => {
    const backupName = await newerBuildMigrates();
    const later = Date.now() + ROLLBACK_POINT_MAX_AGE_MS + 60_000;
    expect(await restoreRollbackPointIfNeeded(config(), { enabled: true, now: () => later })).toMatchObject({
      restored: false,
      reason: "the rollback point is too old",
    });

    // A third build migrated again after the point: the snapshot is no longer the way back.
    handle = createSqliteDb(dbPath);
    await sql`insert into kysely_migration (name, timestamp) values ('9997_other_build', ${new Date().toISOString()})`.execute(handle.db);
    await handle.destroy();
    handle = undefined;
    expect(await restoreRollbackPointIfNeeded(config(), { enabled: true })).toMatchObject({
      restored: false,
      reason: "the database changed again after the rollback point",
    });
    handle = createSqliteDb(dbPath);
    await sql`delete from kysely_migration where name = '9997_other_build'`.execute(handle.db);
    await handle.destroy();
    handle = undefined;

    appendFileSync(path.join(backupsDir(config()), `${backupName}.db`), "damaged");
    expect(await restoreRollbackPointIfNeeded(config(), { enabled: true })).toMatchObject({
      restored: false,
      reason: "the pre-migration snapshot did not pass verification",
    });
    // The live database was not touched by any refusal.
    handle = createSqliteDb(dbPath);
    expect(await readSetting(handle.db)).toBe("written by the failed build");
  });

  it("a build that migrates records its own way back", async () => {
    const names = Object.keys(migrations).sort();
    const bootstrap = createSqliteDb(dbPath);
    const { error } = await new Migrator({
      db: bootstrap.db,
      provider: { getMigrations: async () => Object.fromEntries(Object.entries(migrations).filter(([name]) => name !== names.at(-1))) },
    }).migrateToLatest();
    if (error) throw error;
    await bootstrap.destroy();

    handle = createSqliteDb(dbPath);
    const report = await prepareDatabase(handle, config(), { revision: "abc123" });
    expect(report.pending).toEqual([names.at(-1)]);
    expect(readRollbackPoint(config())).toMatchObject({
      backupName: report.backupName,
      appliedBefore: names.slice(0, -1),
      pending: [names.at(-1)],
      recordedBy: "abc123",
    });
  });
});
