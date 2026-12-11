import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { JobEngine } from "./engine.js";
import { ResourceGovernor } from "./governor.js";

/**
 * R1 acceptance under REAL DB concurrency: two workers sharing one database. On PostgreSQL these run
 * with genuine parallelism (advisory-locked admission); on SQLite the single-writer serializes them —
 * both must uphold the invariants.
 */
async function poll(fn: () => Promise<boolean>, ms = 6000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

for (const dialect of await testDialects()) {
  describe(`job linearizability [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    const gov = () => new ResourceGovernor(ctx.handle.db, undefined, 10_000, dialect.name === "postgres" ? "postgres" : "sqlite");
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("evaluates bound workload priorities as numbers in the database", async () => {
      const governor = gov();
      governor.setPolicy({ workloads: { ...governor.policy().workloads, archival: { priority: -25 } } });
      const engine = new JobEngine(ctx.handle.db);
      await engine.enqueue("creator.acquire", {}, { priority: 7 });
      const row = await ctx.handle.db.selectFrom("jobs")
        .select(governor.schedulingPriority().as("effective_priority")).executeTakeFirstOrThrow();
      expect(Number(row.effective_priority)).toBe(-18);
    });

    it("concurrent identical enqueue → exactly ONE active job (DB-enforced idempotency)", async () => {
      const engine = new JobEngine(ctx.handle.db, { governor: gov() });
      engine.registerHandler("x", async () => ({ ok: true }));
      const registrations = await Promise.all(Array.from({ length: 8 }, () => engine.enqueueWithOutcome("x", { a: 1 }, { idempotencyKey: "same" })));
      expect(new Set(registrations.map((registration) => registration.id)).size).toBe(1); // all callers got the same job id
      expect(registrations.filter((registration) => registration.disposition === "queued")).toHaveLength(1);
      expect(registrations.filter((registration) => registration.disposition === "reused")).toHaveLength(7);
      const active = await ctx.handle.db.selectFrom("jobs").select((e) => e.fn.countAll<number>().as("n")).where("idempotency_key", "=", "same").where("status", "in", ["queued", "running"]).executeTakeFirstOrThrow();
      expect(Number(active.n)).toBe(1);
    });

    it("two workers claim one job → the handler runs EXACTLY once", async () => {
      let runs = 0;
      const mk = () => {
        const e = new JobEngine(ctx.handle.db, { pollMs: 15, governor: gov() });
        e.registerHandler("once", async () => {
          runs += 1;
          await new Promise((r) => setTimeout(r, 60));
        });
        return e;
      };
      const a = mk();
      const b = mk();
      await a.enqueue("once", {});
      await a.start();
      await b.start();
      await poll(async () => (await ctx.handle.db.selectFrom("jobs").select(["status"]).executeTakeFirst())?.status === "succeeded");
      await Promise.all([a.stop(), b.stop()]); // drain both in parallel (bounded stop time under load)
      expect(runs).toBe(1); // never double-run
    });

    it("stale worker CANNOT checkpoint or finalize a job whose generation advanced (fencing)", async () => {
      let gate: (() => void) | null = null;
      const held = new Promise<void>((r) => (gate = r));
      let started = false;
      let staleCheckpointAttempted = false;
      const engine = new JobEngine(ctx.handle.db, { pollMs: 15, leaseMs: 60_000, governor: gov() });
      engine.registerHandler("job", async (jobContext) => {
        expect(jobContext.checkpointResult).toBeTypeOf("function");
        await jobContext.checkpointResult!({ by: "current-worker", partial: true });
        started = true;
        await held; // the (soon-to-be-stale) worker is mid-execution
        await jobContext.checkpointResult!({ by: "stale-checkpoint", partial: true });
        staleCheckpointAttempted = true;
        return { by: "stale" };
      });
      const jobId = await engine.enqueue("job", {});
      await engine.start();
      expect(await poll(async () => started)).toBe(true); // claimed at generation 1, handler running
      const checkpoint = await ctx.handle.db.selectFrom("jobs").select(["status", "result"]).where("id", "=", jobId).executeTakeFirstOrThrow();
      expect(checkpoint.status).toBe("running");
      expect(JSON.parse(checkpoint.result ?? "{}")).toEqual({ by: "current-worker", partial: true });

      // simulate ANOTHER worker reclaiming + completing a NEW execution: generation advances, result set
      await ctx.handle.db.updateTable("jobs").set({ status: "succeeded", result: JSON.stringify({ by: "other-worker" }), execution_generation: 2, lease_expires_at: null, finished_at: nowIso() }).where("id", "=", jobId).execute();

      // release the stale worker; checkpoint and success-finalize are fenced to generation 1 → 0 rows
      gate!();
      expect(await poll(async () => staleCheckpointAttempted)).toBe(true);
      await new Promise((r) => setTimeout(r, 150));
      await engine.stop();
      const final = await ctx.handle.db.selectFrom("jobs").selectAll().where("id", "=", jobId).executeTakeFirstOrThrow();
      expect(final.status).toBe("succeeded");
      expect(JSON.parse(final.result ?? "{}").by).toBe("other-worker"); // neither stale write overwrote it
      expect(final.execution_generation).toBe(2);
    });

    it("resource pool is NEVER oversubscribed under concurrent workers", async () => {
      const policy = { global: { maxConcurrent: 10, reservedInteractive: 0 }, keyLimits: { "workload:archival": 2 } };
      let live = 0;
      let peak = 0;
      const mk = () => {
        const e = new JobEngine(ctx.handle.db, { pollMs: 10, maxConcurrent: 10, governor: new ResourceGovernor(ctx.handle.db, policy, 10_000, dialect.name === "postgres" ? "postgres" : "sqlite") });
        e.registerHandler("creator.acquire", async () => {
          live += 1;
          peak = Math.max(peak, live);
          await new Promise((r) => setTimeout(r, 80));
          live -= 1;
        });
        return e;
      };
      const a = mk();
      const b = mk();
      for (let i = 0; i < 6; i++) await a.enqueue("creator.acquire", { i });
      await a.start();
      await b.start();
      await poll(async () => Number((await ctx.handle.db.selectFrom("jobs").select((e) => e.fn.countAll<number>().as("n")).where("status", "=", "succeeded").executeTakeFirstOrThrow()).n) === 6, 10000);
      await Promise.all([a.stop(), b.stop()]); // drain both in parallel (bounded stop time under load)
      expect(peak).toBeLessThanOrEqual(2); // the archival key limit held under concurrency
      const leaked = await ctx.handle.db.selectFrom("resource_leases").select((e) => e.fn.countAll<number>().as("n")).where("released_at", "is", null).where("expires_at", ">", nowIso()).executeTakeFirstOrThrow();
      expect(Number(leaked.n)).toBe(0); // no leaked leases (stop() drains lease releases before returning)
    });

    // V3-C7 stress acceptance (Section 7.1): many admit/release cycles across TWO concurrent worker
    // contexts. Peak concurrency must never exceed the key limit, and after a graceful stop there must
    // be ZERO active leases (no leak, no stale-worker current-lease held). This is the regression guard
    // for the CI run-4058 failure (a succeeded job whose lease release lagged its #running removal).
    it("STRESS: 40 jobs / 2 workers / keyLimit=2 — peak never exceeds the limit and no lease leaks", async () => {
      const policy = { global: { maxConcurrent: 10, reservedInteractive: 0 }, keyLimits: { "workload:archival": 2 } };
      let live = 0;
      let peak = 0;
      const mk = () => {
        const e = new JobEngine(ctx.handle.db, { pollMs: 5, maxConcurrent: 10, governor: new ResourceGovernor(ctx.handle.db, policy, 10_000, dialect.name === "postgres" ? "postgres" : "sqlite") });
        e.registerHandler("creator.acquire", async () => {
          live += 1;
          peak = Math.max(peak, live);
          await new Promise((r) => setTimeout(r, 15));
          live -= 1;
        });
        return e;
      };
      const a = mk();
      const b = mk();
      const N = 40;
      for (let i = 0; i < N; i++) await a.enqueue("creator.acquire", { i });
      await a.start();
      await b.start();
      const done = await poll(async () => Number((await ctx.handle.db.selectFrom("jobs").select((e) => e.fn.countAll<number>().as("n")).where("status", "=", "succeeded").executeTakeFirstOrThrow()).n) === N, 20000);
      // Preserve the original drain budget, but distinguish queued admission holds, running
      // work and terminal failures if a loaded qualification run reaches that deadline.
      const stalled = done ? null : {
        jobs: await ctx.handle.db.selectFrom("jobs").select(["id", "status", "attempt", "run_at", "waiting_reason", "error"]).orderBy("id").limit(N).execute(),
        leases: await ctx.handle.db.selectFrom("resource_leases").select(["job_id", "keys", "expires_at", "released_at"]).where("released_at", "is", null).limit(N).execute(),
        live,
        peak,
      };
      await Promise.all([a.stop(), b.stop()]); // drain both in parallel (bounded stop time under load)
      expect(done, JSON.stringify(stalled)).toBe(true); // all jobs completed
      expect(peak).toBeLessThanOrEqual(2); // never oversubscribed across hundreds of admit decisions
      // after a graceful stop, EVERY lease is released — 0 active, 0 stale-worker held
      const active = await ctx.handle.db.selectFrom("resource_leases").select((e) => e.fn.countAll<number>().as("n")).where("released_at", "is", null).executeTakeFirstOrThrow();
      expect(Number(active.n)).toBe(0);
    }, 30000);
  });
}
