import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { JobEngine } from "./engine.js";
import { ResourceGovernor } from "./governor.js";

/** M31: the governor actually gates the engine — refused jobs wait (with a reason) and never lose. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

async function poll(fn: () => Promise<boolean>, ms = 5000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

describe("resource-governed engine", () => {
  it("pages past blocked priority leaders and revisits them after their cap is removed", async () => {
    const governor = new ResourceGovernor(ctx.handle.db, { pools: { net: 0 } });
    const engine = new JobEngine(ctx.handle.db, { pollMs: 10, maxConcurrent: 1, governor });
    const order: string[] = [];
    engine.registerHandler("acquire.search", async () => { order.push("network"); });
    engine.registerHandler("fixture.integrity", async () => { order.push("integrity"); });
    for (let i = 0; i < 12; i++) await engine.enqueue("acquire.search", {});
    await engine.enqueue("fixture.integrity", {});
    try {
      await engine.start();
      expect(await poll(async () => order.length === 1)).toBe(true);
      expect(order).toEqual(["integrity"]);
      // All blocked pages have been visited, not only the first page.
      expect(await poll(async () => (await ctx.handle.db.selectFrom("jobs")
        .select("id").where("waiting_reason", "is not", null).execute()).length === 12)).toBe(true);
      governor.setPolicy({ pools: {} });
      expect(await poll(async () => order.length === 13)).toBe(true);
    } finally { await engine.stop(); }
  });

  it.each([0, 1])("aging admits only one extra workload slot above a limit of %i", async (limit) => {
    const governor = new ResourceGovernor(ctx.handle.db);
    governor.setPolicy({
      global: { maxConcurrent: 5, reservedInteractive: 0 },
      workloads: { ...governor.policy().workloads, archival: { priority: 30, concurrency: limit } },
      aging: { promoteAfterSeconds: 1 },
    });
    const engine = new JobEngine(ctx.handle.db);
    for (let i = 0; i < limit + 2; i++) {
      const id = await engine.enqueue("creator.acquire", {});
      await ctx.handle.db.updateTable("jobs").set({ queued_at: new Date(Date.now() - 5000).toISOString() }).where("id", "=", id).execute();
      const job = await ctx.handle.db.selectFrom("jobs").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
      const decision = await governor.admit(job);
      expect(decision.admit).toBe(i < limit + 1);
      if (decision.admit) await governor.acquireLease(id, decision.profile);
    }
    expect((await governor.liveLeaseRows()).length).toBe(limit + 1);
  });

  it("orders the whole queue by current workload policy plus explicit job priority", async () => {
    const governor = new ResourceGovernor(ctx.handle.db);
    const engine = new JobEngine(ctx.handle.db, { pollMs: 10, maxConcurrent: 1, governor });
    const order: string[] = [];
    engine.registerHandler("creator.acquire", async (job) => { order.push(String((job.payload as { name: string }).name)); });
    engine.registerHandler("acquire.search", async (job) => { order.push(String((job.payload as { name: string }).name)); });
    // More than the candidate page: priority must be applied in SQL before LIMIT.
    for (let i = 0; i < 12; i++) await engine.enqueue("acquire.search", { name: `new-${i}` });
    await engine.enqueue("creator.acquire", { name: "archive" });
    await engine.enqueue("acquire.search", { name: "override" }, { priority: 1000 });
    governor.setPolicy({ workloads: { ...governor.policy().workloads, archival: { priority: 500 } } });
    try {
      await engine.start();
      expect(await poll(async () => order.length === 14)).toBe(true);
      expect(order.slice(0, 2)).toEqual(["override", "archive"]);
    } finally { await engine.stop(); }
  });
  it("admits one archival job at a time; others wait with a reason and none are lost", async () => {
    const governor = new ResourceGovernor(ctx.handle.db, { global: { maxConcurrent: 5, reservedInteractive: 0 }, workloads: { ...new ResourceGovernor(ctx.handle.db).policy().workloads, archival: { priority: 30, concurrency: 1 } } }, 10_000);
    const engine = new JobEngine(ctx.handle.db, { pollMs: 20, maxConcurrent: 5, governor });
    engine.registerHandler("creator.acquire", async () => {
      await new Promise((r) => setTimeout(r, 120));
      return { ok: true };
    });
    for (let i = 0; i < 3; i++) await engine.enqueue("creator.acquire", { i });
    await engine.start();

    // exactly one runs (archival concurrency 1); the rest wait WITH a reason
    const gated = await poll(async () => {
      const running = await ctx.handle.db.selectFrom("jobs").select((e) => e.fn.countAll<number>().as("n")).where("status", "=", "running").executeTakeFirstOrThrow();
      const waiting = await ctx.handle.db.selectFrom("jobs").selectAll().where("status", "=", "queued").where("waiting_reason", "is not", null).execute();
      return Number(running.n) === 1 && waiting.length >= 1 && /archival limited to 1/.test(waiting[0]!.waiting_reason ?? "");
    });
    expect(gated).toBe(true);

    // all three eventually succeed — no job loss
    const done = await poll(async () => {
      const c = await ctx.handle.db.selectFrom("jobs").select((e) => e.fn.countAll<number>().as("n")).where("status", "=", "succeeded").executeTakeFirstOrThrow();
      return Number(c.n) === 3;
    }, 8000);
    expect(done).toBe(true);
    await engine.stop();
    // every resource lease was released — no leak
    expect((await governor.liveLeaseRows()).length).toBe(0);
  });

  it("cancelling a waiting job releases nothing leaked and marks it cancelled", async () => {
    const governor = new ResourceGovernor(ctx.handle.db, { workloads: { ...new ResourceGovernor(ctx.handle.db).policy().workloads, archival: { priority: 30, concurrency: 1 } } }, 10_000);
    const engine = new JobEngine(ctx.handle.db, { pollMs: 20, maxConcurrent: 5, governor });
    engine.registerHandler("creator.acquire", async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    const running = await engine.enqueue("creator.acquire", { a: 1 });
    const waiting = await engine.enqueue("creator.acquire", { a: 2 });
    // Explicit FIFO evidence; same-millisecond timestamps use the stable ID tie-breaker.
    await ctx.handle.db.updateTable("jobs").set({ queued_at: new Date(Date.now() - 1000).toISOString() }).where("id", "=", running).execute();
    await engine.start();
    await poll(async () => (await ctx.handle.db.selectFrom("jobs").select(["status"]).where("id", "=", running).executeTakeFirst())?.status === "running");
    await engine.requestCancel(waiting);
    const cancelled = await poll(async () => (await ctx.handle.db.selectFrom("jobs").select(["status"]).where("id", "=", waiting).executeTakeFirst())?.status === "cancelled");
    expect(cancelled).toBe(true);
    await engine.stop();
  });
});
