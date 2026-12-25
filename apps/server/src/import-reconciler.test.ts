import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, type Db, type GrabsTable, type JobsTable } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { reconcileCompletedGrabImports } from "./services/importReconciler.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** Audit A2 — completed grabs whose import.grab was lost, suppressed or exhausted are re-imported. */

let ctx: TestDbContext;
let db: Db;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
});
afterEach(async () => {
  await ctx.cleanup();
});

async function grab(over: Partial<GrabsTable> = {}): Promise<string> {
  const id = over.id ?? randomUUID();
  await db
    .insertInto("grabs")
    .values({
      id,
      release_title: over.release_title ?? `Release.${id}`,
      resource_ref: over.resource_ref ?? null,
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: over.status ?? "completed",
      grabbed_at: over.grabbed_at ?? nowIso(),
      completed_at: over.completed_at === undefined ? nowIso() : over.completed_at,
      import_plan_id: null,
      correlation_id: over.correlation_id ?? `corr-${id}`,
      stall_strikes: 0,
      last_progress: 1,
      last_progress_at: nowIso(),
      failure_reason: over.failure_reason ?? null,
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: null,
    })
    .execute();
  return id;
}

async function importJob(
  grabId: string,
  over: Partial<JobsTable> = {},
  key: string | null = `import:${grabId}`
): Promise<void> {
  const now = nowIso();
  await db
    .insertInto("jobs")
    .values({
      id: randomUUID(),
      type: "import.grab",
      status: "succeeded",
      priority: 0,
      resource_ref: null,
      payload: JSON.stringify({ grabId }),
      idempotency_key: key,
      attempt: 1,
      max_attempts: 3,
      backoff_base_ms: 1000,
      run_at: now,
      timeout_ms: null,
      queued_at: now,
      started_at: now,
      finished_at: over.status === "queued" || over.status === "running" ? null : now,
      lease_expires_at: null,
      heartbeat_at: null,
      worker_id: null,
      cancel_requested: 0,
      parent_job_id: null,
      progress_current: null,
      progress_total: null,
      progress_unit: null,
      phase: null,
      result: null,
      error: null,
      correlation_id: randomUUID(),
      workload: null,
      waiting_reason: null,
      execution_generation: 0,
      ...over,
    })
    .execute();
}

describe("reconcileCompletedGrabImports", () => {
  it("re-enqueues a completed grab whose import enqueue was lost (crash after the completed commit)", async () => {
    // the poller committed `completed`, then the process died before engine.enqueue("import.grab")
    const lost = await grab();
    const calls: string[] = [];
    const result = await reconcileCompletedGrabImports(db, async (id) => {
      calls.push(id);
    });
    expect(calls).toEqual([lost]);
    expect(result).toEqual({ enqueued: [lost], failed: [] });
  });

  it("skips grabs that have active or genuinely succeeded imports; retries suppressed ones", async () => {
    const queued = await grab();
    await importJob(queued, { status: "queued", finished_at: null });
    const running = await grab();
    await importJob(running, { status: "running", finished_at: null });
    const imported = await grab();
    await importJob(imported, { result: JSON.stringify({ status: "needs_review" }) });
    const otherKey = await grab();
    await importJob(otherKey, { result: JSON.stringify({ status: "imported" }) }, "operator-retry");
    const suppressed = await grab();
    await importJob(suppressed, {
      result: JSON.stringify({ skipped: "effect FILESYSTEM_WRITE denied", suppressed: true }),
    });
    const legacySkipped = await grab();
    await importJob(legacySkipped, {
      result: JSON.stringify({ skipped: "observe profile — all side effects denied" }),
    });
    const notCompleted = await grab({ status: "downloading", completed_at: null });

    const calls: string[] = [];
    await reconcileCompletedGrabImports(db, async (id) => {
      calls.push(id);
    });
    expect(calls.sort()).toEqual([suppressed, legacySkipped].sort());
    expect(calls).not.toContain(notCompleted);
  });

  it("retries an exhausted import after the cooldown, but at most maxFailedImports times", async () => {
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    const once = await grab();
    await importJob(once, { status: "failed", finished_at: old });
    const recent = await grab();
    await importJob(recent, { status: "failed", finished_at: nowIso() });
    const exhausted = await grab();
    for (let i = 0; i < 3; i++) await importJob(exhausted, { status: "failed", finished_at: old });

    const calls: string[] = [];
    await reconcileCompletedGrabImports(db, async (id) => {
      calls.push(id);
    });
    expect(calls).toEqual([once]);
  });

  it("never re-imports a grab whose import the operator cancelled; other cancels count toward the budget", async () => {
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    // POST /jobs/:id/cancel → requestCancel sets cancel_requested = 1: the "do not import" lever
    const operatorCancelled = await grab();
    await importJob(operatorCancelled, {
      status: "cancelled",
      cancel_requested: 1,
      finished_at: old,
    });
    // a cancel without an operator request is a stop like a failure: retried, but bounded
    const stopped = await grab();
    await importJob(stopped, { status: "cancelled", cancel_requested: 0, finished_at: old });
    const stoppedOften = await grab();
    for (let i = 0; i < 3; i++)
      await importJob(stoppedOften, { status: "cancelled", cancel_requested: 0, finished_at: old });

    for (let run = 0; run < 3; run++) {
      const calls: string[] = [];
      await reconcileCompletedGrabImports(db, async (id) => {
        calls.push(id);
      });
      expect(calls, `run ${run}`).toEqual([stopped]);
    }
  });

  it("is bounded per run, ignores grabs completed outside the window and isolates enqueue failures", async () => {
    const ids = [await grab(), await grab(), await grab()];
    await grab({ completed_at: new Date(Date.now() - 60 * 86_400_000).toISOString() });
    let first = true;
    const result = await reconcileCompletedGrabImports(
      db,
      async () => {
        if (first) {
          first = false;
          throw new Error("synthetic enqueue failure");
        }
      },
      { limit: 2 }
    );
    expect(result.failed).toHaveLength(1);
    expect(result.enqueued).toHaveLength(1);
    expect(ids).toEqual(expect.arrayContaining([...result.enqueued, result.failed[0]!.grabId]));
  });
});

describe("runtime: downloads.poll reconciles and suppressed import.grab is deferred", () => {
  let runtime: Runtime;
  let tmp: string;

  beforeEach(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-import-reconcile-"));
    runtime = createRuntime(db, { pollMs: 20, dataDir: tmp });
  });
  afterEach(async () => {
    await runtime.engine.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  const setDenyAll = (on: boolean) =>
    db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: on ? "1" : "0" }))
      .execute();

  const waitUntil = async (check: () => Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("condition not reached");
  };

  it("a downloads.poll run enqueues the lost import.grab under the canonical key", async () => {
    const lost = await grab();
    await runtime.engine.start();
    const pollJob = await runtime.engine.enqueue("downloads.poll", null, {});
    await waitUntil(async () => (await runtime.engine.get(pollJob))?.status === "succeeded");
    const imports = await db
      .selectFrom("jobs")
      .select(["idempotency_key", "payload"])
      .where("type", "=", "import.grab")
      .execute();
    expect(imports).toEqual([
      { idempotency_key: `import:${lost}`, payload: JSON.stringify({ grabId: lost }) },
    ]);
    expect(JSON.parse((await runtime.engine.get(pollJob))!.result!)).toMatchObject({
      importsReconciled: 1,
    });
  });

  it("retries an import whose journal failed, then fails the grab and says what happened", async () => {
    const id = await grab({ release_title: "Some.Movie.2020.1080p.WEB-DL.x264-GRP" });
    let calls = 0;
    runtime.orchestrator.importCompleted = async () => {
      calls++;
      return {
        status: "failed",
        planId: null,
        importedFiles: [],
        replacedFiles: [],
        reason: "copy verification failed",
        retryable: true,
      };
    };
    await runtime.engine.start();
    const jobId = await runtime.engine.enqueue(
      "import.grab",
      { grabId: id },
      { idempotencyKey: `import:${id}`, maxAttempts: 2, backoffBaseMs: 10 }
    );
    await waitUntil(async () => (await runtime.engine.get(jobId))?.status === "succeeded");
    expect(calls).toBe(2);
    expect(
      await db.selectFrom("grabs").select(["status", "failure_reason"]).where("id", "=", id).executeTakeFirstOrThrow()
    ).toEqual({ status: "failed", failure_reason: "import_failure: copy verification failed (after 2 attempts)" });
    const incidents = await db
      .selectFrom("attention_incidents")
      .select(["fingerprint", "state", "detail"])
      .where("fingerprint", "like", `activity:grab:${id}:%`)
      .execute();
    expect(incidents.find((incident) => incident.fingerprint.endsWith(":import-retrying"))?.state).toBe("resolved");
    const failed = incidents.find((incident) => incident.fingerprint.endsWith(":import-failed"));
    expect(failed?.state).toBe("open");
    expect(failed?.detail).toContain("Mediarr tried this import 2 times and stopped");
    expect(failed?.detail).not.toMatch(/retrying the same release/i);
  });

  it("keeps the download and waits when the storage refuses the import", async () => {
    const id = await grab({ release_title: "Third.Movie.2022.1080p.WEB-DL.x264-GRP" });
    runtime.orchestrator.importCompleted = async () => ({
      status: "failed", planId: null, importedFiles: [], replacedFiles: [],
      reason: "EROFS: read-only file system, link '/downloads/a.mkv' -> '/Films/a.mkv'", retryable: true,
    });
    await runtime.engine.start();
    const jobId = await runtime.engine.enqueue(
      "import.grab",
      { grabId: id },
      { idempotencyKey: `import:${id}`, maxAttempts: 2, backoffBaseMs: 10 }
    );
    await waitUntil(async () => (await runtime.engine.get(jobId))?.error?.includes("waits for storage") === true);
    const job = await runtime.engine.get(jobId);
    expect(job).toMatchObject({ status: "queued", attempt: 1 });
    expect(Date.parse(job!.run_at)).toBeGreaterThan(Date.now() + 25 * 60_000);
    expect((await db.selectFrom("grabs").select("status").where("id", "=", id).executeTakeFirstOrThrow()).status).toBe("completed");
    const incidents = await db.selectFrom("attention_incidents").select(["fingerprint", "state", "detail"])
      .where("fingerprint", "like", `activity:grab:${id}:%`).execute();
    expect(incidents).toEqual([expect.objectContaining({ fingerprint: `activity:grab:${id}:import-retrying`, state: "open" })]);
    expect(incidents[0]!.detail).toContain("nothing is blocklisted");
  });

  it("never announces a retry for an import that nothing retries", async () => {
    const id = await grab({ release_title: "Other.Movie.2021.1080p.WEB-DL.x264-GRP" });
    runtime.orchestrator.importCompleted = async () => {
      // the orchestrator ended this grab itself (as for a payload without media files)
      await db.updateTable("grabs").set({ status: "failed", failure_reason: "import_failure: no media" }).where("id", "=", id).execute();
      return { status: "failed", planId: null, importedFiles: [], replacedFiles: [], reason: "no media files found" };
    };
    await runtime.engine.start();
    const jobId = await runtime.engine.enqueue("import.grab", { grabId: id }, { idempotencyKey: `import:${id}` });
    await waitUntil(async () => (await runtime.engine.get(jobId))?.status === "succeeded");
    const failed = await db
      .selectFrom("attention_incidents")
      .select("detail")
      .where("fingerprint", "=", `activity:grab:${id}:import-failed`)
      .executeTakeFirstOrThrow();
    expect(failed.detail).not.toMatch(/retrying the same release/i);
    expect(failed.detail).toContain("Nothing retries this release: the grab is marked failed");
  });

  it("under Observe a queued import.grab is DEFERRED (re-queued, attempt not consumed), never succeeded", async () => {
    const id = await grab();
    await setDenyAll(true);
    const jobId = randomUUID();
    await importJob(id, {
      id: jobId,
      status: "queued",
      finished_at: null,
      attempt: 0,
      started_at: null,
    });
    await runtime.engine.start();
    await waitUntil(async () => {
      const job = await runtime.engine.get(jobId);
      return job?.status === "queued" && (job.error ?? "").includes("DEFERRED");
    });
    const job = (await runtime.engine.get(jobId))!;
    expect(job.status).toBe("queued");
    expect(job.attempt).toBe(0);
    expect(new Date(job.run_at).getTime()).toBeGreaterThan(Date.now() + 5 * 60_000);
    // the reconciler treats the deferred (queued) job as active — no duplicate import
    const calls: string[] = [];
    await reconcileCompletedGrabImports(db, async (grabId) => {
      calls.push(grabId);
    });
    expect(calls).toEqual([]);
  });
});
