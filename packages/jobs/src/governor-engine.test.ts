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

// Keep the slot occupied until the queue state is observed, independent of host load.
function holdSlot() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { held, release };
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
    const { held, release } = holdSlot();
    engine.registerHandler("creator.acquire", async () => {
      await held;
      return { ok: true };
    });
    for (let i = 0; i < 3; i++) await engine.enqueue("creator.acquire", { i });
    try {
      await engine.start();
      expect(await poll(async () => {
        const rows = await ctx.handle.db.selectFrom("jobs").select(["status", "waiting_reason"]).execute();
        return rows.filter(r => r.status === "running").length === 1 &&
          rows.filter(r => r.status === "queued" && /archival limited to 1/.test(r.waiting_reason ?? "")).length === 2;
      })).toBe(true);
      release();
      expect(await poll(async () => {
        const c = await ctx.handle.db.selectFrom("jobs").select((e) => e.fn.countAll<number>().as("n")).where("status", "=", "succeeded").executeTakeFirstOrThrow();
        return Number(c.n) === 3;
      }, 8000)).toBe(true);
    } finally {
      release();
      await engine.stop();
    }
    // every resource lease was released — no leak
    expect((await governor.liveLeaseRows()).length).toBe(0);
  });

  it("cancelling a waiting job releases nothing leaked and marks it cancelled", async () => {
    const governor = new ResourceGovernor(ctx.handle.db, { workloads: { ...new ResourceGovernor(ctx.handle.db).policy().workloads, archival: { priority: 30, concurrency: 1 } } }, 10_000);
    const engine = new JobEngine(ctx.handle.db, { pollMs: 20, maxConcurrent: 5, governor });
    const { held, release } = holdSlot();
    let starts = 0;
    engine.registerHandler("creator.acquire", async () => {
      starts++;
      await held;
    });
    const running = await engine.enqueue("creator.acquire", { a: 1 });
    const waiting = await engine.enqueue("creator.acquire", { a: 2 });
    // Explicit FIFO evidence; same-millisecond timestamps use the stable ID tie-breaker.
    await ctx.handle.db.updateTable("jobs").set({ queued_at: new Date(Date.now() - 1000).toISOString() }).where("id", "=", running).execute();
    try {
      await engine.start();
      expect(await poll(async () => starts === 1 && !!(await engine.get(waiting))?.waiting_reason)).toBe(true);
      expect((await engine.get(running))?.status).toBe("running");
      expect((await engine.get(waiting))?.status).toBe("queued");
      await engine.requestCancel(waiting);
      expect(await engine.get(waiting)).toMatchObject({
        status: "cancelled", cancel_requested: 1, waiting_reason: null, attempt: 0,
      });
      release();
      expect(await poll(async () => (await engine.get(running))?.status === "succeeded")).toBe(true);
    } finally {
      release();
      await engine.stop();
    }
    expect(starts).toBe(1);
    expect(await governor.liveLeaseRows()).toHaveLength(0);
  });
});
