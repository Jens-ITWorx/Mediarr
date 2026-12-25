import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  SOURCE_SYNC_BACKUPS_KEPT,
  cleanupRestoreDrillScratch,
  createBackup,
  ensureBackupSpace,
  listBackups,
  pruneBackups,
  pruneSourceSyncBackups,
} from "./services/backup.js";

/**
 * Backup hygiene (audit 2026-12-24): sync snapshots keep to themselves, the rollback point's
 * snapshot survives retention, a failed snapshot leaves nothing behind, a full volume is pruned by
 * policy before the daily backup, and restore-drill copies of an interrupted drill are removed.
 */
let dataDir: string;
let dir: string;
beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mediarr-backup-hygiene-"));
  dir = path.join(dataDir, "backups");
  mkdirSync(dir, { recursive: true });
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

const write = (name: string, createdAt: string, extra: Record<string, unknown> = {}) => {
  writeFileSync(path.join(dir, `${name}.db`), "x".repeat(10));
  writeFileSync(
    path.join(dir, `${name}.manifest.json`),
    JSON.stringify({ createdAt, dbFile: `${name}.db`, sizeBytes: 10, ...extra })
  );
};
const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 3, minute)).toISOString();
const names = () => listBackups({ dataDir }).map((backup) => backup.name);

describe("backup retention", () => {
  it("keeps the rollback point's snapshot even when it falls outside the policy", () => {
    write("backup-rollback", at(0));
    writeFileSync(
      path.join(dataDir, "rollback-point.json"),
      JSON.stringify({ schema: "mediarr.rollback-point.v1", backupName: "backup-rollback", appliedBefore: [], pending: [], createdAt: at(0) })
    );
    for (let i = 1; i <= 15; i++) write(`backup-later-${String(i).padStart(2, "0")}`, at(i));
    pruneBackups({ dataDir }, null);
    expect(names()).toContain("backup-rollback");
    expect(names()).not.toContain("backup-later-01");
    expect(names()).toHaveLength(15);
  });

  it("never lets kept-source sync snapshots evict the scheduled backups, and keeps only a few of them", () => {
    for (let i = 0; i < 14; i++) write(`backup-daily-${String(i).padStart(2, "0")}`, at(i));
    // Three syncs a run, newer than every daily backup.
    for (let i = 0; i < 6; i++) write(`backup-sync-${i}`, at(30 + i), { purpose: "source-sync" });
    expect(pruneBackups({ dataDir }, null)).toBe(6 - SOURCE_SYNC_BACKUPS_KEPT);
    const kept = names();
    for (let i = 0; i < 14; i++) expect(kept).toContain(`backup-daily-${String(i).padStart(2, "0")}`);
    expect(kept.filter((name) => name.startsWith("backup-sync-"))).toEqual(["backup-sync-5", "backup-sync-4", "backup-sync-3"]);

    write("backup-sync-6", at(40), { purpose: "source-sync" });
    expect(pruneSourceSyncBackups({ dataDir })).toBe(1);
    expect(names().filter((name) => name.startsWith("backup-daily-"))).toHaveLength(14);
    expect(names()).not.toContain("backup-sync-3");
  });
});

describe("a failed snapshot", () => {
  it("removes the partial copy at once instead of leaving it for a day", async () => {
    const ctx = await createSqliteTestDb();
    try {
      await expect(
        createBackup(ctx.handle.db, { dataDir, database: { driver: "sqlite", sqlitePath: ":memory:" } } as never, {
          snapshot: async (_db, target) => {
            writeFileSync(target, "partial");
            throw new Error("SQLITE_FULL: database or disk is full");
          },
        })
      ).rejects.toThrow(/disk is full/);
      expect(readdirSync(dir).filter((entry) => entry.startsWith("backup-"))).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("marks a sync snapshot in its manifest", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const backup = await createBackup(
        ctx.handle.db,
        { dataDir, database: { driver: "sqlite", sqlitePath: ":memory:" } } as never,
        { purpose: "source-sync" }
      );
      expect(listBackups({ dataDir }).find((item) => item.name === backup.name)?.purpose).toBe("source-sync");
    } finally {
      await ctx.cleanup();
    }
  });
});

describe("room for the daily backup", () => {
  const config = () => ({ dataDir, database: { driver: "sqlite", sqlitePath: path.join(dataDir, "none.db") } }) as never;

  it("does nothing while the volume has room", async () => {
    for (let i = 0; i < 14; i++) write(`backup-d-${String(i).padStart(2, "0")}`, at(i));
    const report = await ensureBackupSpace(config(), null, { freeBytes: async () => 1_000, expectedBytes: 100 });
    expect(report).toMatchObject({ removed: 0, insufficient: false });
    expect(names()).toHaveLength(14);
  });

  it("prunes by policy first, counting the coming backup, and never removes the newest one", async () => {
    for (let i = 0; i < 14; i++) write(`backup-d-${String(i).padStart(2, "0")}`, at(i));
    writeFileSync(path.join(dir, "backup-interrupted.db"), "partial");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(path.join(dir, "backup-interrupted.db"), old, old);
    let free = 5;
    const report = await ensureBackupSpace(config(), null, {
      freeBytes: async () => free++,
      expectedBytes: 100,
    });
    // newest 14 including the coming one: the oldest existing backup goes, and the interrupted copy
    expect(report.removed).toBe(2);
    expect(report.insufficient).toBe(true);
    expect(names()).toHaveLength(13);
    expect(names()[0]).toBe("backup-d-13");
    expect(names()).not.toContain("backup-d-00");
    expect(existsSync(path.join(dir, "backup-interrupted.db"))).toBe(false);

    // A policy that would keep nothing old still keeps the newest complete backup.
    const tight = await ensureBackupSpace(config(), { time: null, keepDaily: 1, keepWeekly: 0 }, {
      freeBytes: async () => 0,
      expectedBytes: 100,
    });
    expect(tight.removed).toBe(12);
    expect(names()).toEqual(["backup-d-13"]);
  });
});

describe("restore-drill scratch", () => {
  it("removes copies an interrupted drill left behind and keeps a running one", async () => {
    const root = path.join(dataDir, ".restore-drills");
    mkdirSync(path.join(root, "restore-stale1"), { recursive: true });
    writeFileSync(path.join(root, "restore-stale1", "restore.db"), "copy");
    mkdirSync(path.join(root, "restore-fresh1"), { recursive: true });
    mkdirSync(path.join(root, "unrelated"), { recursive: true });
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
    utimesSync(path.join(root, "restore-stale1"), old, old);
    utimesSync(path.join(root, "unrelated"), old, old);

    expect(await cleanupRestoreDrillScratch({ dataDir })).toBe(1);
    expect(readdirSync(root).sort()).toEqual(["restore-fresh1", "unrelated"]);
    // At startup nothing drills yet, so every drill copy is stale.
    expect(await cleanupRestoreDrillScratch({ dataDir }, 0)).toBe(1);
    expect(readdirSync(root)).toEqual(["unrelated"]);
  });

  it("is a no-op without a scratch directory", async () => {
    expect(await cleanupRestoreDrillScratch({ dataDir }, 0)).toBe(0);
  });
});
