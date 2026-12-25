import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteDb, sql, migrateToLatest, type Db, type DbHandle } from "@mediarr/database";
import type * as DatabaseModule from "@mediarr/database";
import { MovieRepository } from "@mediarr/domain";
import { createBackup, restoreDrill } from "./services/backup.js";

const controls = vi.hoisted(() => ({
  active: false,
  migrate: undefined as undefined | ((db: Db) => Promise<void>),
  scratch: [] as { path: string; handle: DbHandle; destroyed: boolean }[],
}));
vi.mock("@mediarr/database", async (original) => {
  const actual = await original<typeof DatabaseModule>();
  return {
    ...actual,
    createSqliteDb: (file: string) => {
      const handle = actual.createSqliteDb(file);
      if (controls.active) {
        const entry = { path: file, handle, destroyed: false };
        const destroy = handle.destroy;
        handle.destroy = async () => {
          await destroy();
          entry.destroyed = true;
        };
        controls.scratch.push(entry);
      }
      return handle;
    },
    migrateToLatest: async (...args: Parameters<typeof actual.migrateToLatest>) => {
      if (controls.active) await controls.migrate?.(args[0]);
      return actual.migrateToLatest(...args);
    },
  };
});

let directory: string | undefined;
let live: DbHandle | undefined;
afterEach(async () => {
  controls.active = false;
  controls.migrate = undefined;
  vi.restoreAllMocks();
  await live?.destroy();
  live = undefined;
  const observed = controls.scratch.splice(0);
  await Promise.all(observed.map((entry) => entry.handle.destroy()));
  for (const scratch of new Set(observed.map((entry) => path.dirname(entry.path)))) {
    if (
      !directory ||
      path.dirname(scratch) !== path.join(path.resolve(directory), ".restore-drills") ||
      !path.basename(scratch).startsWith("restore-")
    )
      throw new Error("Refuse cleanup outside observed owned restore scratch");
    rmSync(scratch, { recursive: true, force: true });
  }
  if (directory) {
    if (
      path.dirname(directory) !== path.resolve(tmpdir()) ||
      !path.basename(directory).startsWith("mediarr-backup-restore-test-")
    )
      throw new Error("Refuse cleanup outside owned backup fixture");
    rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  }
});

it("isolates simultaneous real SQLite restores even when Date.now is identical", async () => {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-backup-restore-test-"));
  const config = {
    dataDir: directory,
    database: { driver: "sqlite" as const, sqlitePath: path.join(directory, "live.db") },
  };
  live = createSqliteDb(config.database.sqlitePath);
  await migrateToLatest(live.db);
  const movies = new MovieRepository(live.db);
  await movies.create({ title: "First backup witness" });
  const firstBackup = await createBackup(live.db, config);
  await movies.create({ title: "Second backup witness" });
  const secondBackup = await createBackup(live.db, config);
  // Only scheduling is controlled: native SQLite connections, copies and migrations remain real.
  let secondSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    secondSettled = resolve;
  });
  // Whichever restore reaches its migration first is held until the other one has finished; the
  // backup is hashed as a stream, so which of the two arrives first is not fixed.
  let held: Db | undefined;
  controls.migrate = async (db) => {
    if (held) return;
    held = db;
    await settled;
  };
  // A realistic clock: with a far-future one each drill sees the other's copy as stale and removes it.
  const now = Date.now();
  expect(existsSync(path.join(tmpdir(), `mediarr-restore-${now}`))).toBe(false);
  vi.spyOn(Date, "now").mockReturnValue(now);
  controls.active = true;
  const first = restoreDrill(config, firstBackup.name);
  const second = restoreDrill(config, secondBackup.name);
  void Promise.race([first, second]).then(secondSettled, secondSettled);
  const results = await Promise.allSettled([first, second]);
  expect(results, JSON.stringify(results)).toEqual([
    {
      status: "fulfilled",
      value: expect.objectContaining({ ok: true, counts: expect.objectContaining({ movies: 1 }) }),
    },
    {
      status: "fulfilled",
      value: expect.objectContaining({ ok: true, counts: expect.objectContaining({ movies: 2 }) }),
    },
  ]);
  expect(new Set(controls.scratch.map((entry) => entry.path)).size).toBe(2);
  expect(
    controls.scratch.every(
      (entry) =>
        path.dirname(path.dirname(entry.path)) ===
        path.join(path.resolve(directory!), ".restore-drills")
    )
  ).toBe(true);
  expect(controls.scratch.every((entry) => entry.destroyed)).toBe(true);
  expect(controls.scratch.every((entry) => !existsSync(path.dirname(entry.path)))).toBe(true);
  expect(
    await live.db
      .selectFrom("movies")
      .select(({ fn }) => fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow()
  ).toEqual({ n: 2 });
});

it("closes the disposable SQLite handle before removing scratch when restored schema counting fails", async () => {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-backup-restore-test-"));
  const config = {
    dataDir: directory,
    database: { driver: "sqlite" as const, sqlitePath: path.join(directory, "live.db") },
  };
  live = createSqliteDb(config.database.sqlitePath);
  await migrateToLatest(live.db);
  // Valid SQLite integrity and migration ledger do not guarantee every expected table exists.
  await live.db.schema.dropTable("jobs").execute();
  const backup = await createBackup(live.db, config);
  controls.active = true;
  expect(await restoreDrill(config, backup.name)).toEqual({
    ok: false,
    detail: expect.stringContaining("no such table: jobs"),
    counts: {},
  });
  expect(controls.scratch).toHaveLength(1);
  expect(controls.scratch[0]!.destroyed).toBe(true);
  expect(existsSync(path.dirname(controls.scratch[0]!.path))).toBe(false);
  expect(existsSync(path.join(directory, "backups", backup.dbFile))).toBe(true);
});

it("cleans failed snapshot publication without offering a partial backup", async () => {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-backup-restore-test-"));
  const config = {
    dataDir: directory,
    database: { driver: "sqlite" as const, sqlitePath: path.join(directory, "live.db") },
  };
  live = createSqliteDb(config.database.sqlitePath);
  await migrateToLatest(live.db);
  await expect(
    createBackup(live.db, config, {
      afterSnapshot: async () => {
        throw new Error("synthetic snapshot metadata failure");
      },
    })
  ).rejects.toThrow("synthetic snapshot metadata failure");
  expect(readdirSync(path.join(directory, "backups"))).toEqual([]);
  expect(
    (await sql<{ name: string }>`select name from kysely_migration limit 1`.execute(live.db)).rows
  ).toHaveLength(1);
});
it("rejects changed copied bytes before opening a drill database and removes only its scratch child", async () => {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-backup-restore-test-"));
  const config = {
    dataDir: directory,
    database: { driver: "sqlite" as const, sqlitePath: path.join(directory, "live.db") },
  };
  live = createSqliteDb(config.database.sqlitePath);
  await migrateToLatest(live.db);
  const backup = await createBackup(live.db, config),
    copy = fsp.copyFile;
  vi.spyOn(fsp, "copyFile").mockImplementationOnce(async (...args) => {
    await copy(...args);
    await fsp.writeFile(args[1], "changed copied bytes");
  });
  controls.active = true;
  expect(await restoreDrill(config, backup.name)).toMatchObject({
    ok: false,
    detail: "Backup changed while preparing the disposable restore",
    counts: {},
  });
  expect(controls.scratch).toHaveLength(0);
  expect(readdirSync(path.join(directory, ".restore-drills"))).toEqual([]);
  expect(existsSync(path.join(directory, "backups", backup.dbFile))).toBe(true);
});
it("refuses a linked restore scratch root and preserves the outside directory", async () => {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-backup-restore-test-"));
  const dataDir = path.join(directory, "data"),
    outside = path.join(directory, "outside");
  mkdirSync(dataDir);
  mkdirSync(outside);
  const config = {
    dataDir,
    database: { driver: "sqlite" as const, sqlitePath: path.join(dataDir, "live.db") },
  };
  live = createSqliteDb(config.database.sqlitePath);
  await migrateToLatest(live.db);
  const backup = await createBackup(live.db, config);
  symlinkSync(
    outside,
    path.join(dataDir, ".restore-drills"),
    process.platform === "win32" ? "junction" : "dir"
  );
  await expect(restoreDrill(config, backup.name)).rejects.toThrow("app-owned data directory");
  expect(existsSync(outside)).toBe(true);
  expect(readdirSync(outside)).toEqual([]);
  expect(existsSync(path.join(dataDir, "backups", backup.dbFile))).toBe(true);
});
