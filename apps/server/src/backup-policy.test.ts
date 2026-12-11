import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  BACKUP_SCHEDULE_NAME,
  backupsToKeep,
  isoWeek,
  nextRunAt,
  readBackupPolicy,
  readBackupSchedule,
  saveBackupPolicy,
} from "./services/backupPolicy.js";

/** Newest first, like listBackups. */
const daily = (count: number, from = new Date(2026, 10, 10, 3, 0)) =>
  Array.from({ length: count }, (_, index) => {
    const at = new Date(from);
    at.setDate(at.getDate() - index);
    return { name: `b${index}`, createdAt: at.toISOString() };
  });

describe("ST104 backup schedule and retention", () => {
  let ctx: TestDbContext;
  afterEach(async () => ctx?.cleanup());

  it("keeps the historic newest-14 rule without a policy", () => {
    expect(backupsToKeep(daily(20), null).size).toBe(14);
    expect(backupsToKeep(daily(20), null).has("b14")).toBe(false);
  });

  it("keeps one backup per day for N days plus one per week for M weeks", () => {
    const backups = daily(60);
    const keep = backupsToKeep(backups, { time: "03:00", keepDaily: 7, keepWeekly: 4 });
    for (let index = 0; index < 7; index++) expect(keep.has(`b${index}`)).toBe(true);
    // four distinct ISO weeks are represented, the oldest of them older than the daily window
    const weeks = new Set([...keep].map((name) => isoWeek(new Date(backups.find((b) => b.name === name)!.createdAt))));
    expect(weeks.size).toBe(4);
    expect(keep.size).toBeLessThan(12);
    expect(keep.has("b59")).toBe(false);
  });

  it("keeps only the newest of several backups on one day", () => {
    const sameDay = [
      { name: "late", createdAt: new Date(2026, 10, 10, 20, 0).toISOString() },
      { name: "early", createdAt: new Date(2026, 10, 10, 3, 0).toISOString() },
    ];
    expect([...backupsToKeep(sameDay, { time: null, keepDaily: 3, keepWeekly: 0 })]).toEqual(["late"]);
  });

  it("names ISO weeks and the next local run", () => {
    expect(isoWeek(new Date(2026, 0, 1))).toBe("2026-W01");
    expect(isoWeek(new Date(2027, 0, 1))).toBe("2026-W53");
    const now = new Date(2026, 10, 10, 4, 0);
    expect(nextRunAt("03:00", now).getTime()).toBe(new Date(2026, 10, 11, 3, 0).getTime());
    expect(nextRunAt("05:30", now).getTime()).toBe(new Date(2026, 10, 10, 5, 30).getTime());
  });

  it("stores the policy and aligns the existing daily backup schedule", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    await db
      .insertInto("job_schedules")
      .values({
        name: BACKUP_SCHEDULE_NAME,
        job_type: "backup.create",
        schedule: JSON.stringify({ kind: "interval", everyMs: 86_400_000 }),
        payload: "null",
        enabled: 1,
        next_run_at: nowIso(),
        last_enqueued_at: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    expect(await readBackupPolicy(db)).toBeNull();
    const now = new Date(2026, 10, 10, 4, 0);
    const saved = await saveBackupPolicy(db, { time: "03:00", keepDaily: 14, keepWeekly: 8 }, now);
    expect(saved.nextRunAt).toBe(new Date(2026, 10, 11, 3, 0).toISOString());
    expect(await readBackupPolicy(db)).toEqual({ time: "03:00", keepDaily: 14, keepWeekly: 8 });
    expect((await readBackupSchedule(db))?.nextRunAt).toBe(saved.nextRunAt);
  });
});

describe("backup retention keeps the restore proof", () => {
  it("never prunes the newest backup a restore drill proved", async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { listBackups, pruneBackups, readRestorability, recordRestoreDrill } = await import("./services/backup.js");
    const dataDir = mkdtempSync(path.join(tmpdir(), "mediarr-retention-"));
    try {
      const dir = path.join(dataDir, "backups");
      mkdirSync(dir, { recursive: true });
      const write = (name: string, createdAt: string) => {
        writeFileSync(path.join(dir, `${name}.db`), "x");
        writeFileSync(path.join(dir, `${name}.manifest.json`), JSON.stringify({ createdAt, dbFile: `${name}.db` }));
      };
      write("backup-proven", "2026-12-06T12:42:27.000Z");
      recordRestoreDrill({ dataDir }, "backup-proven", { ok: true, detail: "fixture", counts: {} });
      // A burst of pre-change backups pushes the proven one past the newest-14 window.
      for (let index = 0; index < 15; index++)
        write(`backup-burst-${String(index).padStart(2, "0")}`, `2026-12-06T16:${String(index).padStart(2, "0")}:00.000Z`);
      pruneBackups({ dataDir }, null);
      const names = listBackups({ dataDir }).map((backup) => backup.name);
      expect(names).toContain("backup-proven");
      expect(names).toHaveLength(15);
      expect(readRestorability({ dataDir }).lastRestorable?.backupName).toBe("backup-proven");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
