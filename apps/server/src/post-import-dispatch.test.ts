import { randomUUID } from "node:crypto";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { JobEngine, type JobContext } from "@mediarr/jobs";
import { dispatchPostImport, recoveredPostImportPaths } from "./services/postImportDispatch.js";
import { recordGrabImportCompletion } from "../../../packages/acquisition/src/import-completion.js";
import { createRuntime } from "./services/runtime.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function fixture() {
  const database = await createSqliteTestDb();
  cleanup.push(database.cleanup);
  const db = database.handle.db, engine = new JobEngine(db), grabId = randomUUID(), planId = randomUUID();
  const at = nowIso(), target = path.resolve("synthetic-post-import", `${grabId}.mkv`);
  await db.insertInto("import_plans").values({ id: planId, status: "completed",
    plan: JSON.stringify({ id: planId, files: [{ role: "media", targetPath: target }] }),
    correlation_id: grabId, created_at: at, updated_at: at, completed_at: at, error: null, op_count: 1 }).execute();
  await db.insertInto("grabs").values({ id: grabId, actor_user_id: null, release_title: "Synthetic",
    resource_ref: `movie:${randomUUID()}`, indexer_id: null, download_client_id: null,
    external_client_job_id: null, status: "imported", grabbed_at: at, completed_at: at,
    import_plan_id: planId, correlation_id: grabId, stall_strikes: null, last_progress: 1,
    last_progress_at: at, failure_reason: null, output_path: null, representation_slot: null,
    representation_slot_id: null, representation_slot_key: null, idempotency_key: null }).execute();
  await db.insertInto("file_operations").values({ id: randomUUID(), plan_id: planId, step_index: 0,
    kind: "place", source_path: null, target_path: target, expected: "{}", state: "done", attempt: 1,
    started_at: at, finished_at: at, error: null }).execute();
  await db.insertInto("file_assets").values({ id: randomUUID(), path: target, size_bytes: 100,
    mtime: null, media_info: null, discovered_at: at, verified_at: at, missing_since: null,
    created_at: at, updated_at: at, device_id: null, inode: null, link_count: null, quick_hash: null,
    import_quality: null, import_revision: null, post_processing_until: null }).execute();
  const parent = await engine.enqueue("import.grab", { grabId });
  const ctx = { jobId: parent, correlationId: grabId,
    withActiveTransaction: <T>(work: (trx: Db) => Promise<T>) => db.transaction().execute(work),
  } as JobContext;
  const plan = { steps: [
    { kind: "job" as const, type: "media.analyze", payload: { paths: [target] }, processor: "media-truth" },
    { kind: "outbox" as const, topic: "mediaserver.refresh", payload: { paths: [target] }, processor: "media-server" },
  ], failed: [] };
  return { db, engine, grabId, planId, target, ctx, plan };
}

describe("durable post-import dispatch", () => {
  it("keeps an operational import review out of release strikes and automatic re-hunt", async () => {
    const f = await fixture(), dir = await mkdtemp(path.join(tmpdir(), "mediarr-import-review-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const runtime = createRuntime(f.db, { dataDir: dir, pollMs: 10 }); cleanup.push(() => runtime.stop());
    await f.db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    await f.db.updateTable("grabs").set({ status: "completed", failure_reason: "import_path_blocked: mapping" })
      .where("id", "=", f.grabId).execute();
    vi.spyOn(runtime.orchestrator, "importCompleted").mockResolvedValue({ status: "needs_review", planId: null,
      importedFiles: [], replacedFiles: [], reason: "import_path_blocked: mapping" });
    const strike = vi.spyOn(runtime.recovery, "recordFailure"), rehunt = vi.spyOn(runtime.recovery, "scheduleRehunt");
    const id = await runtime.engine.enqueue("import.grab", { grabId: f.grabId }, { maxAttempts: 1 });
    await runtime.engine.start();
    await vi.waitFor(async () => {
      expect((await runtime.engine.get(id))?.status).toBe("succeeded");
    });
    expect(strike).not.toHaveBeenCalled();
    expect(rehunt).not.toHaveBeenCalled();
    expect(await f.db.selectFrom("attention_incidents").select("kind")
      .where("fingerprint", "=", `activity:grab:${f.grabId}:import-needs_review`).executeTakeFirstOrThrow())
      .toEqual({ kind: "import-reconciliation" });
    vi.restoreAllMocks();
  });

  it("keeps exhausted integration delivery visible in Attention without recursively reporting notification failure", async () => {
    const f = await fixture(), dir = await mkdtemp(path.join(tmpdir(), "mediarr-outbox-attention-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const runtime = createRuntime(f.db, { dataDir: dir }); cleanup.push(() => runtime.stop());
    await f.db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    const id = await runtime.outbox.enqueue("synthetic.integration", {}, { maxAttempts: 1 });
    await runtime.outbox.dispatchOnce();
    expect((await runtime.outbox.get(id))!.status).toBe("dead");
    const incident = await f.db.selectFrom("attention_incidents").select(["id", "detail"])
      .where("fingerprint", "=", `outbox:dead:${id}`).executeTakeFirstOrThrow();
    expect(incident.detail).toMatch(/retry.*Activity/);
    await runtime.outbox.dispatchOnce();
    expect(await f.db.selectFrom("attention_incidents").select("id").where("fingerprint", "=", `outbox:dead:${id}`).execute()).toEqual([{ id: incident.id }]);
    const notification = await runtime.outbox.enqueue("notification", {}, { maxAttempts: 1 });
    await f.db.updateTable("outbox").set({ status: "delivering", attempt: 1, claimed_at: null })
      .where("id", "=", notification).execute();
    await runtime.outbox.recoverStalled();
    expect((await runtime.outbox.get(notification))!.status).toBe("dead");
    expect(await f.db.selectFrom("attention_incidents").select("id").where("fingerprint", "=", `outbox:dead:${notification}`).execute()).toEqual([]);
  });

  it("recovers a planless domain from its atomic completion source, and rolls both back on a stale lease", async () => {
    const f = await fixture();
    await f.db.updateTable("grabs").set({ status: "completed", import_plan_id: null }).where("id", "=", f.grabId).execute();
    let checks = 0;
    await expect(recordGrabImportCompletion(f.db, f.grabId, null, [f.target], async () => {
      if (++checks === 2) throw new Error("Synthetic expired lease");
    })).rejects.toThrow("Synthetic expired lease");
    expect((await f.db.selectFrom("grabs").select("status").where("id", "=", f.grabId).executeTakeFirstOrThrow()).status).toBe("completed");
    expect(await f.db.selectFrom("app_settings").select("key").where("key", "=", `post-import.source:${f.grabId}`).executeTakeFirst()).toBeUndefined();
    await recordGrabImportCompletion(f.db, f.grabId, null, [f.target]);
    expect(await recoveredPostImportPaths(f.db, f.grabId, null)).toEqual([f.target]);
    expect(await recoveredPostImportPaths(f.db, f.grabId, f.planId)).toEqual([]);
  });

  it("recovers an already imported grab only from complete placement receipts and present assets", async () => {
    const f = await fixture();
    expect(await recoveredPostImportPaths(f.db, f.grabId, f.planId)).toEqual([f.target]);
    expect(await recoveredPostImportPaths(f.db, randomUUID(), f.planId)).toEqual([]);
    await f.db.updateTable("file_operations").set({ state: "in_progress" }).where("plan_id", "=", f.planId).execute();
    expect(await recoveredPostImportPaths(f.db, f.grabId, f.planId)).toEqual([]);
    await f.db.updateTable("file_operations").set({ state: "done" }).where("plan_id", "=", f.planId).execute();
    await f.db.updateTable("file_assets").set({ missing_since: nowIso() }).where("path", "=", f.target).execute();
    expect(await recoveredPostImportPaths(f.db, f.grabId, f.planId)).toEqual([]);
  });

  it("commits children and receipt together, even after delivered children are pruned", async () => {
    const f = await fixture();
    expect(await dispatchPostImport(f.ctx, f.engine, f.grabId, f.planId, f.plan)).toEqual({ dispatched: true });
    const child = await f.db.selectFrom("jobs").selectAll().where("type", "=", "media.analyze").executeTakeFirstOrThrow();
    expect(child).toMatchObject({ parent_job_id: f.ctx.jobId, correlation_id: f.ctx.correlationId });
    expect(await f.db.selectFrom("outbox").select("id").execute()).toHaveLength(1);
    await f.db.deleteFrom("outbox").execute();
    await f.db.deleteFrom("jobs").where("id", "=", child.id).execute();
    const anotherParent = { ...f.ctx, jobId: await f.engine.enqueue("import.grab", { grabId: f.grabId }) };
    expect(await dispatchPostImport(anotherParent, f.engine, f.grabId, f.planId, f.plan)).toEqual({ dispatched: false });
    expect(await f.db.selectFrom("outbox").select("id").execute()).toEqual([]);
    expect(await f.db.selectFrom("jobs").select("id").where("type", "=", "media.analyze").execute()).toEqual([]);
  });

  it("rolls back partial child registration and safely resumes on retry", async () => {
    const f = await fixture();
    const failure = vi.spyOn(f.engine, "enqueueInTransaction").mockRejectedValueOnce(new Error("Synthetic dispatch failure"));
    await expect(dispatchPostImport(f.ctx, f.engine, f.grabId, f.planId,
      { ...f.plan, steps: [...f.plan.steps].reverse() })).rejects.toThrow("Synthetic dispatch failure");
    expect(await f.db.selectFrom("outbox").select("id").execute()).toEqual([]);
    expect(await f.db.selectFrom("app_settings").select("key").where("key", "like", "post-import.dispatched:%").execute()).toEqual([]);
    failure.mockRestore();
    expect(await dispatchPostImport(f.ctx, f.engine, f.grabId, f.planId, f.plan)).toEqual({ dispatched: true });
  });

  it("refuses stale source bindings without dispatching effects", async () => {
    const f = await fixture();
    await f.db.updateTable("grabs").set({ status: "abandoned" }).where("id", "=", f.grabId).execute();
    await expect(dispatchPostImport(f.ctx, f.engine, f.grabId, f.planId, f.plan)).rejects.toThrow("source changed");
    expect(await f.db.selectFrom("outbox").select("id").execute()).toEqual([]);
  });
});
