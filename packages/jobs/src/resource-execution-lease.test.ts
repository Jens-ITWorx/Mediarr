import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { JobEngine } from "./engine.js";
import { ResourceGovernor } from "./governor.js";

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Expected execution boundary was not reached");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

for (const dialect of await testDialects()) {
  describe(`resource execution lease [${dialect.name}]`, () => {
    let db: TestDbContext;
    beforeEach(async () => {
      db = await dialect.create();
    });
    afterEach(async () => {
      await db.cleanup();
    });

    it("retains capacity for a live execution when its resource heartbeat expires", async () => {
      const policy = {
        global: { maxConcurrent: 2, reservedInteractive: 0 },
        keyLimits: { "workload:archival": 1 },
      };
      const governor = () => new ResourceGovernor(db.handle.db, policy, 10_000, dialect.name);
      const aGovernor = governor();
      const bGovernor = governor();
      const a = new JobEngine(db.handle.db, { governor: aGovernor, maxConcurrent: 1, pollMs: 10 });
      const b = new JobEngine(db.handle.db, { governor: bGovernor, maxConcurrent: 1, pollMs: 10 });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let firstStarted = false;
      let secondStarted = false;
      a.registerHandler("creator.acquire", async () => {
        firstStarted = true;
        await held;
      });
      b.registerHandler("creator.acquire", async () => {
        secondStarted = true;
      });
      const first = await a.enqueue("creator.acquire", { first: true }, { maxAttempts: 1 });
      try {
        await a.start();
        await until(async () => firstStarted);
        const lease = await db.handle.db
          .selectFrom("resource_leases")
          .selectAll()
          .where("job_id", "=", first)
          .executeTakeFirstOrThrow();
        // A missed resource heartbeat must not erase the still-live execution's capacity.
        await db.handle.db
          .updateTable("resource_leases")
          .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
          .where("id", "=", lease.id)
          .execute();
        expect.soft(await bGovernor.recoverStale()).toBe(0);
        expect.soft(await aGovernor.heartbeat(lease.id)).toBe(false); // never revive a lapsed resource lease
        const second = await b.enqueue("creator.acquire", { second: true });
        await b.start();
        await until(async () => secondStarted || (await b.get(second))?.waiting_reason != null);
        expect(secondStarted).toBe(false);
        expect((await b.get(second))?.status).toBe("queued");
        release();
        await until(async () => (await a.get(first))?.status === "failed");
        await until(async () => (await b.get(second))?.status === "succeeded");
      } finally {
        release();
        await Promise.all([a.stop(), b.stop()]);
      }
      expect(
        await db.handle.db
          .selectFrom("resource_leases")
          .selectAll()
          .where("released_at", "is", null)
          .execute()
      ).toHaveLength(0);
    });

    it("reclaims an expired generation without freeing the newer execution or guessing legacy ownership", async () => {
      const governor = new ResourceGovernor(
        db.handle.db,
        { global: { maxConcurrent: 1, reservedInteractive: 0 } },
        10_000,
        dialect.name
      );
      const engine = new JobEngine(db.handle.db);
      const id = await engine.enqueue("creator.acquire", {});
      await db.handle.db
        .updateTable("jobs")
        .set({
          status: "running",
          execution_generation: 2,
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        })
        .where("id", "=", id)
        .execute();
      const job = (await engine.get(id))!;
      const old = await governor.acquireLease(id, governor.profileFor(job), undefined, 1);
      const current = await governor.acquireLease(id, governor.profileFor(job), undefined, 2);
      const legacy = await governor.acquireLease(id, governor.profileFor(job));
      const expired = new Date(Date.now() - 1000).toISOString();
      await db.handle.db.updateTable("resource_leases").set({ expires_at: expired }).execute();
      expect(await governor.recoverStale()).toBe(1);
      expect((await governor.liveLeaseRows()).map((lease) => lease.id).sort()).toEqual(
        [current, legacy].sort()
      );
      expect((await governor.admit(job)).admit).toBe(false);
      expect(await governor.heartbeat(old)).toBe(false);
      expect(await governor.heartbeat(current)).toBe(false);
      await db.handle.db
        .updateTable("jobs")
        .set({ lease_expires_at: expired })
        .where("id", "=", id)
        .execute();
      expect(await governor.recoverStale()).toBe(2);
      expect((await governor.admit(job)).admit).toBe(true);
    });

    it("starts resource-aware renewal before a delayed initial notification", async () => {
      const governor = new ResourceGovernor(db.handle.db, undefined, 3000, dialect.name);
      const heartbeat = vi.spyOn(governor, "heartbeat");
      const engine = new JobEngine(db.handle.db, {
        governor,
        leaseMs: 60_000,
        maxConcurrent: 1,
        pollMs: 10,
      });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let notificationEntered = false;
      let handlerStarted = false;
      engine.registerHandler("creator.acquire", async () => {
        handlerStarted = true;
      });
      const id = await engine.enqueue("creator.acquire", {});
      const get = engine.get.bind(engine);
      vi.spyOn(engine, "get").mockImplementationOnce(async (jobId) => {
        notificationEntered = true;
        await held;
        return get(jobId);
      });
      try {
        await engine.start();
        await until(async () => notificationEntered && heartbeat.mock.calls.length >= 2);
        expect(handlerStarted).toBe(false);
        expect(governor.heartbeatIntervalMs()).toBe(1000);
        const lease = await db.handle.db
          .selectFrom("resource_leases")
          .selectAll()
          .where("job_id", "=", id)
          .executeTakeFirstOrThrow();
        expect(lease.execution_generation).toBe(1);
        expect(lease.heartbeat_at > lease.acquired_at).toBe(true);
        release();
        await until(async () => (await get(id))?.status === "succeeded");
      } finally {
        release();
        await engine.stop();
      }
    });

    it("rolls back the job heartbeat and fences effects when resource renewal is refused", async () => {
      const governor = new ResourceGovernor(db.handle.db, undefined, 3000, dialect.name);
      const engine = new JobEngine(db.handle.db, {
        governor,
        leaseMs: 60_000,
        maxConcurrent: 1,
        pollMs: 10,
      });
      let entered = false;
      let release!: () => void;
      let signal!: AbortSignal;
      let assertActive!: () => Promise<void>;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      engine.registerHandler("creator.acquire", async (context) => {
        signal = context.signal;
        assertActive = context.assertActive!;
        entered = true;
        await held;
      });
      const id = await engine.enqueue("creator.acquire", {}, { maxAttempts: 1 });
      try {
        await engine.start();
        await until(async () => entered);
        const before = (await engine.get(id))!;
        const resource = await db.handle.db
          .selectFrom("resource_leases")
          .selectAll()
          .where("job_id", "=", id)
          .executeTakeFirstOrThrow();
        await db.handle.db
          .updateTable("resource_leases")
          .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
          .where("id", "=", resource.id)
          .execute();
        await until(async () => signal.aborted);
        const after = (await engine.get(id))!;
        expect(after.heartbeat_at).toBe(before.heartbeat_at);
        expect(after.lease_expires_at).toBe(before.lease_expires_at);
        await expect(assertActive()).rejects.toThrow(/resource lease/);
        expect(await governor.recoverStale()).toBe(0); // handler remains physically active
        release();
        await until(async () => (await engine.get(id))?.status === "failed");
      } finally {
        release();
        await engine.stop();
      }
    });

    it("never revives an expired job lease when its resource lease is still current", async () => {
      const governor = new ResourceGovernor(db.handle.db, undefined, 30_000, dialect.name);
      const engine = new JobEngine(db.handle.db, { governor, leaseMs: 3000, pollMs: 60_000 });
      let entered = false;
      let signal!: AbortSignal;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      engine.registerHandler("creator.acquire", async (context) => {
        signal = context.signal;
        entered = true;
        await held;
      });
      const id = await engine.enqueue("creator.acquire", {}, { maxAttempts: 1 });
      try {
        await engine.start();
        await until(async () => entered);
        const lease = await db.handle.db
          .selectFrom("resource_leases")
          .selectAll()
          .where("job_id", "=", id)
          .executeTakeFirstOrThrow();
        const expired = new Date(Date.now() - 1000).toISOString();
        await db.handle.db
          .updateTable("jobs")
          .set({ lease_expires_at: expired })
          .where("id", "=", id)
          .execute();
        await until(async () => signal.aborted);
        expect((await engine.get(id))?.lease_expires_at).toBe(expired);
        const resource = await db.handle.db
          .selectFrom("resource_leases")
          .selectAll()
          .where("id", "=", lease.id)
          .executeTakeFirstOrThrow();
        expect(resource.heartbeat_at).toBe(lease.heartbeat_at);
        release();
        await until(async () => (await engine.get(id))?.status === "failed");
      } finally {
        release();
        await engine.stop();
      }
    });

    it("refuses success when ownership expires after the handler's final read", async () => {
      const governor = new ResourceGovernor(db.handle.db, undefined, 60_000, dialect.name);
      const engine = new JobEngine(db.handle.db, { governor, pollMs: 60_000 });
      let entered = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      engine.registerHandler("creator.acquire", async () => {
        entered = true;
        await held;
        return "must not succeed";
      });
      const id = await engine.enqueue("creator.acquire", {}, { maxAttempts: 1 });
      try {
        await engine.start();
        await until(async () => entered);
        // A10: completion bounds its lock wait without the admission lock; that is the first
        // statement of the terminal writer transaction.
        const lock = governor.boundLockWait.bind(governor);
        vi.spyOn(governor, "boundLockWait").mockImplementationOnce(async (exec) => {
          await lock(exec);
          // The final read already passed; inject expiry at the terminal writer boundary.
          await exec
            .updateTable("jobs")
            .set({ lease_expires_at: new Date(Date.now() - 1000).toISOString() })
            .where("id", "=", id)
            .execute();
        });
        release();
        await until(async () => (await engine.get(id))?.status === "failed");
        expect(JSON.parse((await engine.get(id))?.error ?? "{}").message).toMatch(
          /lost before completion/
        );
        expect((await engine.get(id))?.result).toBeNull();
      } finally {
        release();
        await engine.stop();
      }
    });
  });
}
