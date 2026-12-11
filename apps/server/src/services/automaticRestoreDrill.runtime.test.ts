import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteDb, migrateToLatest } from "@mediarr/database";
import { DEFAULT_POLICY } from "@mediarr/jobs";
import { AcquisitionOrchestrator } from "@mediarr/acquisition";
import * as backups from "./backup.js";
import * as offsite from "./offsiteBackup.js";
import { createRuntime } from "./runtime.js";
import { ensureDefaultPolicies } from "./policy.js";

describe("durable runtime backup and budget receipts", () => {
  let directory: string, source: ReturnType<typeof createSqliteDb>;
  let runtimes: ReturnType<typeof createRuntime>[];
  let gates: (() => void)[];
  beforeEach(async () => {
    directory = mkdtempSync(path.join(realpathSync(tmpdir()), "mediarr-auto-drill-runtime-"));
    source = createSqliteDb(path.join(directory, "source.db"));
    await migrateToLatest(source.db);
    runtimes = []; gates = [];
    // Only the offsite adapter is synthetic. Local snapshots, restore, job claims and proofs are real fixtures.
    vi.spyOn(offsite, "uploadAfterBackup").mockResolvedValue(null);
  });
  afterEach(async () => {
    for (const release of gates) release();
    await Promise.all(runtimes.map(runtime => runtime.stop()));
    vi.restoreAllMocks();
    await source.destroy();
    if (path.dirname(realpathSync(directory)) !== realpathSync(tmpdir()) || !path.basename(directory).startsWith("mediarr-auto-drill-runtime-")) throw new Error("Unsafe fixture cleanup");
    rmSync(directory, { recursive: true, force: true });
  });
  const makeRuntime = async () => {
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_DB_SQLITE_PATH: path.join(directory, "source.db"), MEDIARR_LOG_LEVEL: "error" });
    const runtime = createRuntime(source.db, { dataDir: directory, appConfig: config, pollMs: 10 });
    // Remove unrelated host pressure and permit several integrity jobs: handler concurrency must do the serialization.
    runtime.governor.setExternalPressure(null);
    runtime.governor.setPolicy({ workloads: { ...DEFAULT_POLICY.workloads, integrity: { priority: 10, concurrency: 4 } } });
    await runtime.mode.setObserve(false);
    runtimes.push(runtime);
    return runtime;
  };
  const wait = async (predicate: () => Promise<boolean>, description: string) => {
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out: ${description}`);
  };
  const terminal = async (runtime: ReturnType<typeof createRuntime>, id: string) => {
    await wait(async () => ["succeeded", "failed", "cancelled"].includes((await runtime.engine.get(id))?.status ?? ""), "durable backup terminal status");
    return (await runtime.engine.get(id))!;
  };
  const incident = () => source.db.selectFrom("attention_incidents").selectAll().where("fingerprint", "=", "backup-automatic-restore-drill").orderBy("last_seen_at", "desc").executeTakeFirst();
  function holdRestore() {
    const real = backups.restoreDrill;
    let entered = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }); gates.push(release);
    const spy = vi.spyOn(backups, "restoreDrill").mockImplementationOnce(async (...args) => {
      entered = true; await gate; return real(...args);
    });
    return { spy, release, entered: () => entered };
  }

  it("serializes two workers in the DB and retains the completed restore proof after worker replacement", async () => {
    const first = await makeRuntime(), second = await makeRuntime(), held = holdRestore();
    const one = await first.engine.enqueue("backup.create", null), two = await second.engine.enqueue("backup.create", null);
    await Promise.all([first.engine.start(), second.engine.start()]);
    await wait(async () => held.entered(), "first restore starts");
    // Wait for the other worker to attempt claims while the first job remains in its long restore.
    await new Promise(resolve => setTimeout(resolve, 150));
    const jobs = await source.db.selectFrom("jobs").select(["id", "status"]).where("id", "in", [one, two]).execute();
    expect(jobs.map(job => job.status).sort()).toEqual(["queued", "running"]);
    expect(backups.listBackups({ dataDir: directory })).toHaveLength(1);
    expect(held.spy).toHaveBeenCalledTimes(1);
    held.release();
    const outcomes = await Promise.all([terminal(first, one), terminal(second, two)]);
    expect(outcomes.map(row => row.status)).toEqual(["succeeded", "succeeded"]);
    expect(held.spy).toHaveBeenCalledTimes(1);
    expect(outcomes.map(row => JSON.parse(row.result!)).filter(result => result.restoreDrill?.ok === true)).toHaveLength(1);
    expect(offsite.uploadAfterBackup).toHaveBeenCalledTimes(2);
    await Promise.all([first.engine.stop(), second.engine.stop()]);
    expect(backups.readRestorability({ dataDir: directory }).lastAttempt).toMatchObject({ ok: true, counts: { users: 0, movies: 0, series: 0, file_assets: 0 } });
    const replacement = await makeRuntime(), third = await replacement.engine.enqueue("backup.create", null);
    await replacement.engine.start();
    expect((await terminal(replacement, third)).status).toBe("succeeded");
    expect(held.spy).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("continues offsite after proof-write failure, raises generic attention, then recovers after a restarted worker proves a later backup", async () => {
    const runtime = await makeRuntime();
    const record = vi.spyOn(backups, "recordRestoreDrill").mockImplementationOnce(() => { throw new Error("synthetic /private/backup-path failure"); });
    const id = await runtime.engine.enqueue("backup.create", null);
    await runtime.engine.start();
    const failedProof = await terminal(runtime, id);
    expect(failedProof.status).toBe("succeeded");
    expect(JSON.parse(failedProof.result!)).not.toHaveProperty("restoreDrill");
    expect(backups.listBackups({ dataDir: directory })).toHaveLength(1);
    expect(offsite.uploadAfterBackup).toHaveBeenCalledTimes(1);
    expect(await incident()).toMatchObject({ state: "open" });
    const explanation = JSON.parse((await incident())!.explanation!);
    expect(Object.keys(explanation).sort()).toEqual(["attempted", "dataSafety", "impact", "recommended", "what", "why"].sort());
    expect(explanation.recommended).toContain("Administrator:");
    expect(explanation.why).toContain("backup storage");
    expect(JSON.stringify(await incident())).not.toContain("/private/");
    expect(backups.readRestorability({ dataDir: directory }).lastAttempt).toBeNull();
    await runtime.engine.stop(); record.mockRestore();
    const replacement = await makeRuntime(), next = await replacement.engine.enqueue("backup.create", null);
    await replacement.engine.start();
    expect((await terminal(replacement, next)).status).toBe("succeeded");
    expect(backups.readRestorability({ dataDir: directory }).lastAttempt?.ok).toBe(true);
    expect(await incident()).toMatchObject({ state: "resolved" });
    expect(offsite.uploadAfterBackup).toHaveBeenCalledTimes(2);
  }, 60_000);

  it("cancels a held restore job without persisting a late proof or continuing offsite", async () => {
    const runtime = await makeRuntime(), held = holdRestore();
    const id = await runtime.engine.enqueue("backup.create", null);
    await runtime.engine.start(); await wait(async () => held.entered(), "restore held before cancellation");
    await runtime.engine.requestCancel(id); held.release();
    expect((await terminal(runtime, id)).status).toBe("cancelled");
    expect(backups.readRestorability({ dataDir: directory }).lastAttempt).toBeNull();
    expect(offsite.uploadAfterBackup).not.toHaveBeenCalled();
  }, 60_000);

  it.each(["books.acquire", "acquire.search"])("retains proactive budget deferral metadata in the %s durable handler result", async type => {
    await ensureDefaultPolicies(source.db);
    const deferred = { attemptId: "fixture-attempt", snapshotId: "fixture-snapshot", grabbed: false, grabId: null,
      winnerTitle: null, reason: "no acceptable candidate", pendingUntil: "2026-11-08T12:00:00Z", deferredBy: "indexer_budget" as const, searchComplete: false };
    vi.spyOn(AcquisitionOrchestrator.prototype, "acquireBook").mockResolvedValue(deferred);
    vi.spyOn(AcquisitionOrchestrator.prototype, "acquireItem").mockResolvedValue({ perSlot: [{ slot: "default", result: deferred }] });
    const runtime = await makeRuntime();
    const resourceRef = type === "books.acquire" ? "book-work:11111111-1111-4111-8111-111111111111" : "movie:11111111-1111-4111-8111-111111111111";
    const id = await runtime.engine.enqueue(type, { resourceRef, format: "epub" }, { resourceRef });
    await runtime.engine.start();
    const job = await terminal(runtime, id);
    expect(job.status, job.error ?? "durable handler status").toBe("succeeded");
    const result = JSON.parse(job.result!);
    const receipt = type === "books.acquire" ? result : result.perSlot[0];
    expect(receipt).toMatchObject({ grabbed: false, reason: "no acceptable candidate", pendingUntil: deferred.pendingUntil, deferredBy: "indexer_budget" });
    expect(receipt.searchComplete).toBe(false);
    expect(await source.db.selectFrom("grabs").selectAll().execute()).toEqual([]);
    expect(offsite.uploadAfterBackup).not.toHaveBeenCalled();
  }, 30_000);
});
