import { describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import { JobEngine } from "./engine.js";
import { ResourceGovernor } from "./governor.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

for (const dialect of await testDialects())
  describe(`engine shutdown [${dialect.name}]`, () => {
    it("refunds a cooperative shutdown interruption even when maxAttempts is one", async () => {
      const ctx = await dialect.create();
      const entered = gate();
      const engine = new JobEngine(ctx.handle.db, { pollMs: 60000 });
      let next: JobEngine | undefined;
      try {
        engine.registerHandler("shutdown.cooperative", async ({ signal }) => {
          entered.resolve();
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          throw new Error("cooperative handler aborted");
        });
        const id = await engine.enqueue("shutdown.cooperative", {}, { maxAttempts: 1 });
        await engine.start();
        await entered.promise;
        await engine.stop();
        expect(await engine.get(id)).toMatchObject({ status: "queued", attempt: 0, worker_id: null, lease_expires_at: null });
        next = new JobEngine(ctx.handle.db, { pollMs: 60000 });
        const finished = gate();
        next.registerHandler("shutdown.cooperative", async () => { finished.resolve(); return "resumed"; });
        await next.start();
        await finished.promise;
        await next.stop();
        expect(await next.get(id)).toMatchObject({ status: "succeeded", attempt: 1 });
      } finally {
        await engine.stop();
        await next?.stop();
        await ctx.cleanup();
      }
    });

    it("settles a cancellation requested after claim before shutdown returns the unstarted job", async () => {
      const ctx = await dialect.create();
      const held = gate();
      const release = gate();
      let paused = false;
      const plugin: Parameters<Db["withPlugin"]>[0] = {
        transformQuery: (args) => args.node,
        async transformResult(args) {
          const row = args.result.rows[0] as { status?: string } | undefined;
          if (!paused && row?.status === "running") {
            paused = true;
            held.resolve();
            await release.promise;
          }
          return args.result;
        },
      };
      const engine = new JobEngine(ctx.handle.db.withPlugin(plugin), {
        pollMs: 60000,
        maxConcurrent: 1,
      });
      let ran = 0;
      engine.registerHandler("cancel.shutdown", async () => {
        ran++;
      });
      try {
        const id = await engine.enqueue("cancel.shutdown", {});
        const starting = engine.start();
        await held.promise;
        await engine.requestCancel(id);
        const stopping = engine.stop();
        release.resolve();
        await Promise.all([starting, stopping]);
        expect(ran).toBe(0);
        const job = await engine.get(id);
        expect(job).toMatchObject({
          status: "cancelled",
          cancel_requested: 1,
          attempt: 0,
          execution_generation: 1,
          worker_id: null,
          lease_expires_at: null,
        });
        expect(job?.finished_at).not.toBeNull();
        await engine.start();
        await engine.stop();
        expect(ran).toBe(0);
      } finally {
        release.resolve();
        await engine.stop();
        await ctx.cleanup();
      }
    });

    it("does not start a handler if stop arrives during its initial running notification", async () => {
      const ctx = await dialect.create();
      const engine = new JobEngine(ctx.handle.db, { pollMs: 60000 });
      let stopping: Promise<void> | undefined;
      let ran = 0;
      engine.registerHandler("notification.fixture", async () => {
        ran++;
      });
      engine.changes.on("change", (change) => {
        if (change.status === "running" && !stopping) stopping = engine.stop();
      });
      try {
        const id = await engine.enqueue("notification.fixture", {}, { maxAttempts: 1 });
        await engine.start();
        await stopping;
        expect(ran).toBe(0);
        expect(await engine.get(id)).toMatchObject({
          status: "queued",
          attempt: 0,
          execution_generation: 1,
        });
      } finally {
        await engine.stop();
        await ctx.cleanup();
      }
    });

    it("never rewinds superseding ownership or releases the newer generation's lease", async () => {
      const ctx = await dialect.create();
      const governor = new ResourceGovernor(ctx.handle.db, undefined, 60000, dialect.name);
      const acquired = gate();
      const release = gate();
      const original = governor.acquireLease.bind(governor);
      let oldLease: string | undefined;
      let newLease: string | undefined;
      vi.spyOn(governor, "acquireLease").mockImplementationOnce(async (jobId, profile, exec) => {
        oldLease = await original(jobId, profile, exec);
        // Inject superseding durable ownership before the old claim result is delivered.
        // This isolates the shutdown CAS contract without relying on a wall-clock lease expiry.
        await exec!
          .updateTable("jobs")
          .set({ execution_generation: 2, worker_id: "newer-worker", attempt: 2 })
          .where("id", "=", jobId)
          .execute();
        newLease = await original(jobId, profile, exec);
        acquired.resolve();
        await release.promise;
        return oldLease;
      });
      const engine = new JobEngine(ctx.handle.db, { governor, pollMs: 60000 });
      let ran = 0;
      engine.registerHandler("fence.fixture", async () => {
        ran++;
      });
      try {
        const id = await engine.enqueue("fence.fixture", {});
        const starting = engine.start();
        await acquired.promise;
        const stopping = engine.stop();
        release.resolve();
        await Promise.all([starting, stopping]);
        expect(ran).toBe(0);
        expect(await engine.get(id)).toMatchObject({
          status: "running",
          worker_id: "newer-worker",
          execution_generation: 2,
          attempt: 2,
        });
        const leases = await ctx.handle.db
          .selectFrom("resource_leases")
          .selectAll()
          .where("job_id", "=", id)
          .execute();
        expect(leases.find((lease) => lease.id === oldLease)?.released_at).not.toBeNull();
        expect(leases.find((lease) => lease.id === newLease)?.released_at).toBeNull();
      } finally {
        release.resolve();
        await engine.stop();
        await ctx.cleanup();
      }
    });

    it("does not start a handler when a paused claim completes after stop, and a new worker recovers it", async () => {
      const ctx = await dialect.create();
      const governor = new ResourceGovernor(ctx.handle.db, undefined, 60000, dialect.name);
      const acquired = gate();
      const release = gate();
      const original = governor.acquireLease.bind(governor);
      vi.spyOn(governor, "acquireLease").mockImplementationOnce(async (...args) => {
        const lease = await original(...args);
        acquired.resolve();
        await release.promise;
        return lease;
      });
      const engine = new JobEngine(ctx.handle.db, { governor, pollMs: 60000 });
      let ran = 0;
      engine.registerHandler("shutdown.fixture", async () => {
        ran++;
      });
      let next: JobEngine | undefined;
      try {
        const id = await engine.enqueue("shutdown.fixture", {}, { maxAttempts: 1 });
        const starting = engine.start();
        await acquired.promise;
        const stopping = engine.stop();
        release.resolve();
        await Promise.all([starting, stopping]);
        expect(ran).toBe(0);
        expect(await engine.get(id)).toMatchObject({
          status: "queued",
          attempt: 0,
          execution_generation: 1,
          worker_id: null,
          lease_expires_at: null,
        });
        const leases = await ctx.handle.db
          .selectFrom("resource_leases")
          .selectAll()
          .where("job_id", "=", id)
          .execute();
        expect(leases).toHaveLength(1);
        expect(leases[0]?.released_at).not.toBeNull();
        next = new JobEngine(ctx.handle.db, { governor, pollMs: 60000 });
        const done = gate();
        next.registerHandler("shutdown.fixture", async () => {
          ran++;
          done.resolve();
        });
        await next.start();
        await done.promise;
        await next.stop();
        expect(ran).toBe(1);
        expect(await next.get(id)).toMatchObject({
          status: "succeeded",
          attempt: 1,
          execution_generation: 2,
        });
      } finally {
        release.resolve();
        await engine.stop();
        await next?.stop();
        await ctx.cleanup();
      }
    });
  });
