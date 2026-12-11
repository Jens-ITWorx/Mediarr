import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSqliteDb, migrateToLatest } from "@mediarr/database";
import type { JobContext } from "@mediarr/jobs";
import { createBackup, readRestorability, type RestoreDrillRecord } from "./backup.js";
import { automaticRestoreDrill, automaticRestoreDrillDue } from "./automaticRestoreDrill.js";

const at = new Date("2026-11-07T12:00:00Z"), day = 86_400_000;
const counts = { users: 1, movies: 2, series: 0, file_assets: 3, jobs: 1 };
const config = { dataDir: "/unused-synthetic-fixture", database: { driver: "sqlite" as const, sqlitePath: "/unused-synthetic-fixture/source.db" } };
function fixture() {
  let last: RestoreDrillRecord | null = null;
  const controller = new AbortController(), assertActive = vi.fn(async () => {});
  const ctx: Pick<JobContext, "signal" | "assertActive" | "withActiveTransaction"> = {
    signal: controller.signal, assertActive,
    withActiveTransaction: async work => { await assertActive(); const result = await work({} as never); await assertActive(); return result; },
  };
  const record = vi.fn((result: { ok: boolean; counts: Record<string, number> }, now: Date) => {
    last = { backupName: "fixture", ok: result.ok, counts: result.counts, at: now.toISOString() }; return last;
  });
  const deps = { lastAttempt: () => last, proven: () => last?.ok === true, present: () => true, now: () => at,
    drill: vi.fn(async () => ({ ok: true, detail: "Synthetic disposable restore", counts })), record };
  return { controller, ctx, deps, assertActive, record };
}

describe("automatic disposable backup restore drill", () => {
  it("runs weekly after success and retries failed evidence on the next daily backup", () => {
    const last = (age: number, ok = true) => ({ at: new Date(at.getTime() - age).toISOString(), ok });
    expect(automaticRestoreDrillDue(null, +at)).toBe(true);
    expect(automaticRestoreDrillDue(last(7 * day - 1), +at)).toBe(false);
    expect(automaticRestoreDrillDue(last(7 * day), +at)).toBe(true);
    expect(automaticRestoreDrillDue(last(day - 1, false), +at)).toBe(false);
    expect(automaticRestoreDrillDue(last(day, false), +at)).toBe(true);
    expect(automaticRestoreDrillDue(last(-day), +at)).toBe(true);
    expect(automaticRestoreDrillDue({ at: "bad", ok: true }, +at)).toBe(true);
  });
  it("drills the next backup at once when retention removed every proven backup", async () => {
    const recent = { at: new Date(at.getTime() - day).toISOString(), ok: true };
    expect(automaticRestoreDrillDue(recent, +at, true)).toBe(false);
    expect(automaticRestoreDrillDue(recent, +at, false)).toBe(true);
    // A recent failure keeps its own daily retry pace whether or not an older proof survives.
    expect(automaticRestoreDrillDue({ ...recent, ok: false, at: new Date(at.getTime() - 1000).toISOString() }, +at, false)).toBe(false);
    const f = fixture();
    await automaticRestoreDrill(config, "fixture", f.ctx, f.deps);
    f.deps.proven = () => false;
    expect(await automaticRestoreDrill(config, "fixture", f.ctx, f.deps)).toMatchObject({ attempted: true, record: { ok: true } });
    expect(f.deps.drill).toHaveBeenCalledTimes(2);
  });
  it("persists real count evidence under the job fence and makes a restarted duplicate not due", async () => {
    const f = fixture();
    expect(await automaticRestoreDrill(config, "fixture", f.ctx, f.deps)).toMatchObject({ attempted: true, record: { ok: true, counts } });
    expect(f.assertActive).toHaveBeenCalledTimes(4);
    expect(await automaticRestoreDrill(config, "fixture", f.ctx, f.deps)).toMatchObject({ attempted: false, lastAttempt: { ok: true } });
    expect(f.deps.drill).toHaveBeenCalledTimes(1);
    expect(f.record).toHaveBeenCalledTimes(1);
  });
  it.each(["throws", "failed", "missing-counts", "backup-removed"])("records generic failure for %s without publishing raw errors or false proof", async mode => {
    const f = fixture();
    if (mode === "throws") f.deps.drill.mockRejectedValueOnce(new Error("secret host and /private/source.db"));
    if (mode === "failed") f.deps.drill.mockResolvedValueOnce({ ok: false, detail: "secret host", counts });
    if (mode === "missing-counts") f.deps.drill.mockResolvedValueOnce({ ok: true, detail: "not enough evidence", counts: {} as typeof counts });
    if (mode === "backup-removed") f.deps.present = () => false;
    const result = await automaticRestoreDrill(config, "fixture", f.ctx, f.deps);
    expect(result).toMatchObject({ attempted: true, record: { ok: false, counts: {} } });
    expect(JSON.stringify(result)).not.toMatch(/secret|private/);
    expect(await automaticRestoreDrill(config, "fixture", f.ctx, f.deps)).toMatchObject({ attempted: false, lastAttempt: { ok: false } });
    expect(f.deps.drill).toHaveBeenCalledTimes(1);
  });
  it.each(["cancel", "generation"])("never records late proof when %s changes during a restore", async mode => {
    const f = fixture();
    f.deps.drill.mockImplementationOnce(async () => {
      if (mode === "cancel") f.controller.abort(new Error("Cancelled"));
      else f.assertActive.mockRejectedValueOnce(new Error("Superseded execution generation"));
      return { ok: true, detail: "Completed in old worker", counts };
    });
    await expect(automaticRestoreDrill(config, "fixture", f.ctx, f.deps)).rejects.toThrow();
    expect(f.record).not.toHaveBeenCalled();
  });
  it("refuses an unfenced synthetic execution instead of producing a success claim", async () => {
    const f = fixture();
    await expect(automaticRestoreDrill(config, "fixture", { signal: f.controller.signal }, f.deps)).rejects.toThrow(/fence/);
    expect(f.deps.drill).not.toHaveBeenCalled();
  });
  it("restores an actual fixture snapshot, retains counts after reopen, and detects a corrupt later backup", async () => {
    const parent = realpathSync(tmpdir()), dir = mkdtempSync(path.join(parent, "mediarr-auto-drill-"));
    const sqlitePath = path.join(dir, "source.db"), source = createSqliteDb(sqlitePath);
    const cfg = { dataDir: dir, database: { driver: "sqlite" as const, sqlitePath } };
    try {
      await migrateToLatest(source.db);
      const backup = await createBackup(source.db, cfg);
      const f = fixture();
      const ctx = { ...f.ctx, withActiveTransaction: async <T>(work: (db: typeof source.db) => Promise<T>) => source.db.transaction().execute(work) };
      const outcome = await automaticRestoreDrill(cfg, backup.name, ctx, { now: () => at });
      expect(outcome).toMatchObject({ attempted: true, record: { ok: true, counts: { users: 0, movies: 0, series: 0, file_assets: 0, jobs: 0 } } });
      expect(readRestorability(cfg).newestBackupProven).toBe(true);
      expect(await automaticRestoreDrill(cfg, backup.name, ctx, { now: () => new Date(+at + day) })).toMatchObject({ attempted: false });
      const next = await createBackup(source.db, cfg);
      const file = path.join(dir, "backups", `${next.name}.db`);
      writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("corrupt fixture checksum")]));
      expect(await automaticRestoreDrill(cfg, next.name, ctx, { now: () => new Date(+at + 7 * day) })).toMatchObject({ attempted: true, record: { ok: false, counts: {} } });
      expect(readRestorability(cfg).lastAttempt?.ok).toBe(false);
      expect(readRestorability(cfg).lastRestorable?.backupName).toBe(backup.name);
    } finally {
      await source.destroy();
      if (path.dirname(realpathSync(dir)) !== parent || !path.basename(dir).startsWith("mediarr-auto-drill-")) throw new Error("Unsafe fixture cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
