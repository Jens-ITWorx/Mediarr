import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { JobEngine } from "./engine.js";
import { Scheduler } from "./scheduler.js";
import { EventLog } from "./events.js";
import { Outbox } from "./outbox.js";

const dialects = await testDialects();

// Poll quickly, but keep the production lease. A stalled worker can lose a 400 ms
// lease during claim notification, before the handler or timeout watcher runs.
const FAST = { pollMs: 25 };

async function waitFor(cond: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await sleep(20);
  }
  throw new Error("condition not met in time");
}

describe.each(dialects)("job engine [$name]", ({ create }) => {
  it("runs a job to success with progress and result", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST);
    try {
      engine.registerHandler("greet", async (ctx) => {
        await ctx.setProgress(1, 2, "steps", "greeting");
        await ctx.setProgress(2, 2, "steps", "done");
        return { greeting: `hello ${(ctx.payload as { name: string }).name}` };
      });
      await engine.start();
      const id = await engine.enqueue("greet", { name: "world" });
      await waitFor(async () => (await engine.get(id))?.status === "succeeded");
      const job = (await engine.get(id))!;
      expect(JSON.parse(job.result!)).toEqual({ greeting: "hello world" });
      expect(job.progress_current).toBe(2);
      expect(job.phase).toBe("done");
      expect(job.attempt).toBe(1);
    } finally {
      await engine.stop();
      await cleanup();
    }
  });

  it("retries with backoff then fails permanently at max attempts", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST);
    try {
      let calls = 0;
      engine.registerHandler("always-fails", async () => {
        calls++;
        throw new Error(`boom ${calls}`);
      });
      await engine.start();
      const id = await engine.enqueue("always-fails", null, {
        maxAttempts: 3,
        backoffBaseMs: 10,
      });
      await waitFor(async () => (await engine.get(id))?.status === "failed");
      const job = (await engine.get(id))!;
      expect(calls).toBe(3);
      expect(job.attempt).toBe(3);
      expect(JSON.parse(job.error!).message).toBe("boom 3");
    } finally {
      await engine.stop();
      await cleanup();
    }
  });

  it("recovers after transient failure", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST);
    try {
      let calls = 0;
      engine.registerHandler("flaky", async () => {
        calls++;
        if (calls < 2) throw new Error("transient");
        return "ok";
      });
      await engine.start();
      const id = await engine.enqueue("flaky", null, { maxAttempts: 5, backoffBaseMs: 10 });
      await waitFor(async () => (await engine.get(id))?.status === "succeeded");
      expect(calls).toBe(2);
    } finally {
      await engine.stop();
      await cleanup();
    }
  });

  it("deduplicates by idempotency key while active", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST);
    try {
      const a = await engine.enqueue("idem", null, { idempotencyKey: "k1" });
      const b = await engine.enqueue("idem", null, { idempotencyKey: "k1" });
      expect(b).toBe(a);
      const c = await engine.enqueue("idem", null, { idempotencyKey: "other" });
      expect(c).not.toBe(a);
    } finally {
      await engine.stop();
      await cleanup();
    }
  });

  it("reports whether an idempotent enqueue durably created or reused a job", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST);
    try {
      const created = await engine.enqueueWithOutcome("metadata", { item: 1 }, { idempotencyKey: "same-item" });
      const reused = await engine.enqueueWithOutcome("metadata", { item: 1 }, { idempotencyKey: "same-item" });
      expect(created).toMatchObject({ disposition: "queued" });
      expect(reused).toEqual({ id: created.id, disposition: "reused" });
      expect((await handle.db.selectFrom("jobs").select("id").where("idempotency_key", "=", "same-item").execute()).map((row) => row.id)).toEqual([created.id]);
    } finally {
      await engine.stop();
      await cleanup();
    }
  });

  it("cancels a running job through its abort signal", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST);
    try {
      engine.registerHandler("long", async (ctx) => {
        for (let i = 0; i < 200; i++) {
          if (ctx.signal.aborted) throw ctx.signal.reason;
          await sleep(20);
        }
        return "should not finish";
      });
      await engine.start();
      const id = await engine.enqueue("long", null);
      await waitFor(async () => (await engine.get(id))?.status === "running");
      await engine.requestCancel(id);
      await waitFor(async () => (await engine.get(id))?.status === "cancelled");
      expect(JSON.parse((await engine.get(id))!.error!).code).toBe("CANCELLED");
    } finally {
      await engine.stop();
      await cleanup();
    }
  });

  it("cancels a queued job immediately", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST); // not started — job stays queued
    try {
      const id = await engine.enqueue("never-runs", null);
      await engine.requestCancel(id);
      expect((await engine.get(id))!.status).toBe("cancelled");
    } finally {
      await cleanup();
    }
  });

  it("records timeout authority when a cooperative handler throws its own abort error", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST);
    let observedAbort: unknown;
    try {
      engine.registerHandler("cooperative-timeout", async (ctx) => {
        while (!ctx.signal.aborted) await sleep(10);
        observedAbort = ctx.signal.reason;
        throw new Error("handler stopped after abort");
      });
      await engine.start();
      const id = await engine.enqueue("cooperative-timeout", null, { timeoutMs: 150, maxAttempts: 1 });
      await waitFor(async () => (await engine.get(id))?.status === "failed");
      const failed = (await engine.get(id))!;
      expect(failed.attempt).toBe(1);
      const error = JSON.parse(failed.error!);
      expect(observedAbort).toBeInstanceOf(Error);
      expect(observedAbort).toMatchObject({ message: "Job exceeded timeout of 150ms" });
      expect(error.message).toBe((observedAbort as Error).message);
      expect(error.code).toBe("TIMEOUT");
      expect(error.message).not.toBe("handler stopped after abort");
    } finally {
      await engine.stop();
      await cleanup();
    }
  });

  it("times out a stuck job and retries it", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST);
    try {
      let calls = 0;
      engine.registerHandler("stuck-once", async (ctx) => {
        calls++;
        if (calls === 1) {
          // ignore cooperative cancellation only long enough to trip the timeout
          while (!ctx.signal.aborted) await sleep(10);
          throw ctx.signal.reason;
        }
        return "recovered";
      });
      await engine.start();
      const id = await engine.enqueue("stuck-once", null, {
        timeoutMs: 150,
        maxAttempts: 3,
        backoffBaseMs: 10,
      });
      await waitFor(async () => (await engine.get(id))?.status === "succeeded");
      expect(calls).toBe(2);
    } finally {
      await engine.stop();
      await cleanup();
    }
  });

  it("recovers an abandoned lease after a worker dies (restart recovery)", async () => {
    const { handle, cleanup } = await create();
    // Keep the normal lease until the first worker has actually stopped. A short
    // timer can expire during a busy poll and cause a second claim by A itself.
    const workerA = new JobEngine(handle.db, { pollMs: 25, workerId: "worker-a" });
    const workerB = new JobEngine(handle.db, { pollMs: 25, workerId: "worker-b" });
    const stalled = Promise.withResolvers<void>();
    try {
      let aStarted = false;
      workerA.registerHandler("work", async () => {
        aStarted = true;
        await stalled.promise;
        return null;
      });
      await workerA.start();
      const id = await workerA.enqueue("work", null, { maxAttempts: 3 });
      await waitFor(async () => aStarted);
      await workerA.stop();
      expect(await workerA.get(id)).toMatchObject({ status: "running", worker_id: "worker-a", attempt: 1 });
      expect(await workerB.recoverAbandoned()).toBe(0);

      // Simulate expiry of just A's claim, then exercise real start-up recovery.
      const expired = await handle.db.updateTable("jobs")
        .set({ lease_expires_at: "2000-01-01T00:00:00.000Z" })
        .where("id", "=", id).where("worker_id", "=", "worker-a")
        .where("status", "=", "running").where("attempt", "=", 1)
        .executeTakeFirst();
      expect(Number(expired.numUpdatedRows)).toBe(1);
      let recoveredRuns = 0;
      workerB.registerHandler("work", async () => {
        recoveredRuns++;
        return "done by B";
      });
      await workerB.start();
      await waitFor(async () => (await workerB.get(id))?.status === "succeeded");
      const job = (await workerB.get(id))!;
      expect(JSON.parse(job.result!)).toBe("done by B");
      // the abandoned claim is not a handler failure, so B runs the same attempt again
      expect(job.attempt).toBe(1);
      expect(recoveredRuns).toBe(1);
    } finally {
      stalled.resolve();
      await workerB.stop();
      await workerA.stop();
      await cleanup();
    }
  });

  it("tracks parent/child jobs under one correlation id", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST);
    try {
      engine.registerHandler("child", async () => "child-done");
      engine.registerHandler("parent", async (ctx) => {
        const childId = await ctx.enqueueChild("child", null);
        return { childId };
      });
      await engine.start();
      const id = await engine.enqueue("parent", null);
      await waitFor(async () => (await engine.get(id))?.status === "succeeded");
      const parent = (await engine.get(id))!;
      const childId = (JSON.parse(parent.result!) as { childId: string }).childId;
      await waitFor(async () => (await engine.get(childId))?.status === "succeeded");
      const child = (await engine.get(childId))!;
      expect(child.parent_job_id).toBe(id);
      expect(child.correlation_id).toBe(parent.correlation_id);
    } finally {
      await engine.stop();
      await cleanup();
    }
  });
});

describe.each(dialects)("scheduler [$name]", ({ create }) => {
  it("enqueues due schedules without duplicating active runs", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST); // NOT started — jobs stay queued
    const scheduler = new Scheduler(handle.db, engine, 25);
    try {
      await scheduler.define("tick", "tick-job", { kind: "interval", everyMs: 60_000 }, null, {
        runImmediately: true,
      });
      await scheduler.tick();
      await scheduler.tick(); // second tick: not due again AND idempotency key active
      const jobs = await handle.db.selectFrom("jobs").selectAll().execute();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.idempotency_key).toBe("schedule:tick");
    } finally {
      await scheduler.stop();
      await cleanup();
    }
  });

  it("does not storm on startup — new schedules first fire after one interval", async () => {
    const { handle, cleanup } = await create();
    const engine = new JobEngine(handle.db, FAST);
    const scheduler = new Scheduler(handle.db, engine, 25);
    try {
      await scheduler.define("later", "later-job", { kind: "interval", everyMs: 60_000 });
      await scheduler.tick();
      expect(await handle.db.selectFrom("jobs").selectAll().execute()).toHaveLength(0);
      const schedule = await handle.db
        .selectFrom("job_schedules")
        .selectAll()
        .where("name", "=", "later")
        .executeTakeFirstOrThrow();
      expect(schedule.next_run_at > nowIso()).toBe(true);
    } finally {
      await scheduler.stop();
      await cleanup();
    }
  });
});

describe.each(dialects)("event log [$name]", ({ create }) => {
  it("appends and queries by correlation and resource", async () => {
    const { handle, cleanup } = await create();
    const log = new EventLog(handle.db);
    try {
      const live: string[] = [];
      log.live.on("event", (e) => live.push((e as { type: string }).type));

      await log.append("search.started", { correlationId: "c1", resourceRef: "movie:m1" });
      await log.append("search.completed", {
        correlationId: "c1",
        resourceRef: "movie:m1",
        payload: { results: 12 },
      });
      await log.append("import.started", { correlationId: "c2", resourceRef: "movie:m2" });

      const trace = await log.list({ correlationId: "c1" });
      expect(trace).toHaveLength(2);
      const byResource = await log.list({ resourceRef: "movie:m2" });
      expect(byResource).toHaveLength(1);
      expect(byResource[0]!.type).toBe("import.started");
      expect(live).toEqual(["search.started", "search.completed", "import.started"]);
    } finally {
      await cleanup();
    }
  });

  it("sanitizes durable and live event evidence before either can leave the boundary", async () => {
    const { handle, cleanup } = await create();
    const log = new EventLog(handle.db);
    try {
      let live: unknown;
      log.live.once("event", (event) => {
        live = event;
      });
      await log.append("provider.failed Bearer EVENT_TYPE_SECRET", {
        resourceRef: "provider:test",
        payload: {
          detail: "request https://user:EVENT_PASSWORD@example.invalid/?token=EVENT_TOKEN failed",
          nested: [{ authorization: "Bearer EVENT_BEARER" }],
        },
      });
      const row = await handle.db.selectFrom("events").selectAll().executeTakeFirstOrThrow();
      const byOriginalType = await log.list({
        type: "provider.failed Bearer EVENT_TYPE_SECRET",
      });
      expect(byOriginalType).toHaveLength(1);
      const durable = row.payload;
      const emitted = JSON.stringify(live);
      for (const canary of ["EVENT_TYPE_SECRET", "EVENT_PASSWORD", "EVENT_TOKEN", "EVENT_BEARER"]) {
        expect(`${row.type}:${durable}`).not.toContain(canary);
        expect(emitted).not.toContain(canary);
      }
      expect(durable).toContain("[REDACTED]");
    } finally {
      await cleanup();
    }
  });
});

describe.each(dialects)("outbox [$name]", ({ create }) => {
  it("delivers, retries with backoff and dead-letters", async () => {
    const { handle, cleanup } = await create();
    const outbox = new Outbox(handle.db, { pollMs: 25, backoffBaseMs: 1 });
    try {
      const delivered: unknown[] = [];
      let failures = 0;
      outbox.registerDeliverer("ok", async (_kind, payload) => {
        delivered.push(payload);
      });
      outbox.registerDeliverer("flaky", async () => {
        failures++;
        if (failures < 3) throw new Error("endpoint down");
      });
      outbox.registerDeliverer("dead", async () => {
        throw new Error("always down");
      });

      const okId = await outbox.enqueue("ok", { msg: 1 });
      const flakyId = await outbox.enqueue("flaky", { msg: 2 });
      const deadId = await outbox.enqueue("dead", { msg: 3 }, { maxAttempts: 2 });

      for (let i = 0; i < 10; i++) {
        await outbox.dispatchOnce();
        await sleep(10);
      }

      expect((await outbox.get(okId))!.status).toBe("delivered");
      expect(delivered).toEqual([{ msg: 1 }]);
      expect((await outbox.get(flakyId))!.status).toBe("delivered");
      expect(failures).toBe(3);
      const dead = (await outbox.get(deadId))!;
      expect(dead.status).toBe("dead");
      expect(dead.last_error).toBe("always down");
    } finally {
      await outbox.stop();
      await cleanup();
    }
  });

  it("coalesces by dedupe key while pending", async () => {
    const { handle, cleanup } = await create();
    const outbox = new Outbox(handle.db);
    try {
      const a = await outbox.enqueue("k", { v: 1 }, { dedupeKey: "same" });
      const b = await outbox.enqueue("k", { v: 2 }, { dedupeKey: "same" });
      expect(b).toBe(a);
    } finally {
      await cleanup();
    }
  });

  it("sanitizes payloads, rendered delivery and delivery errors", async () => {
    const { handle, cleanup } = await create();
    const outbox = new Outbox(handle.db, { backoffBaseMs: 1 });
    try {
      let rendered = "";
      outbox.registerDeliverer("notification", async (_kind, payload) => {
        rendered = JSON.stringify(payload);
        throw new Error("webhook https://u:OUTBOX_ERROR@example.invalid failed");
      });
      const id = await outbox.enqueue(
        "notification",
        {
          body: "Bearer OUTBOX_BEARER",
          nested: ["https://hook.invalid/?apikey=OUTBOX_QUERY"],
          cookie: "OUTBOX_COOKIE",
        },
        { maxAttempts: 1 }
      );
      const persisted = await handle.db
        .selectFrom("outbox")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      for (const canary of ["OUTBOX_BEARER", "OUTBOX_QUERY", "OUTBOX_COOKIE"]) {
        expect(persisted.payload).not.toContain(canary);
      }

      await outbox.dispatchOnce();
      const failed = await handle.db
        .selectFrom("outbox")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      for (const canary of ["OUTBOX_BEARER", "OUTBOX_QUERY", "OUTBOX_COOKIE"]) {
        expect(rendered).not.toContain(canary);
      }
      expect(failed.last_error).not.toContain("OUTBOX_ERROR");
      expect(failed.status).toBe("dead");
    } finally {
      await cleanup();
    }
  });

  it("dead-letters malformed legacy payloads without starving or leaking into the batch", async () => {
    const { handle, cleanup } = await create();
    const outbox = new Outbox(handle.db);
    try {
      const delivered: unknown[] = [];
      outbox.registerDeliverer("notification", async (_kind, payload) => {
        delivered.push(payload);
      });
      const now = nowIso();
      await handle.db
        .insertInto("outbox")
        .values({
          id: "malformed-legacy",
          kind: "notification",
          payload: '{"token":"RAW_LEGACY_CANARY"',
          dedupe_key: null,
          status: "pending",
          attempt: 0,
          max_attempts: 5,
          next_attempt_at: now,
          last_error: null,
          created_at: now,
          delivered_at: null,
        })
        .execute();
      const validId = await outbox.enqueue("notification", { message: "still delivered" });

      expect(await outbox.dispatchOnce()).toBe(1);
      expect(delivered).toEqual([{ message: "still delivered" }]);
      expect((await outbox.get(validId))?.status).toBe("delivered");

      const malformed = await outbox.get("malformed-legacy");
      expect(malformed).toMatchObject({
        status: "dead",
        attempt: 5,
        last_error: "Invalid persisted Outbox payload (malformed JSON)",
      });
      expect(malformed?.payload).not.toContain("RAW_LEGACY_CANARY");
    } finally {
      await outbox.stop();
      await cleanup();
    }
  });

  it("V5-F4: a pending delivery is WITHHELD when the mode denies (no external call, stays pending)", async () => {
    const { handle, cleanup } = await create();
    // deniedRetryMs 0: re-authorize on every dispatch so the test can flip the mode back at once.
    const outbox = new Outbox(handle.db, { pollMs: 25, deniedRetryMs: 0 });
    try {
      let externalCalls = 0;
      outbox.registerDeliverer("notification", async () => {
        externalCalls++;
      });
      // enqueued under "Normal"
      const id = await outbox.enqueue("notification", { to: "x" });

      // switch to a denying profile (DENY_ALL): the re-authorizer withholds every delivery
      let denyAll = true;
      outbox.setAuthorizer(async () =>
        denyAll ? { granted: false, reason: "deny-all" } : { granted: true }
      );
      for (let i = 0; i < 5; i++) await outbox.dispatchOnce();
      expect(externalCalls).toBe(0); // NOTHING delivered externally under DENY_ALL
      const held = (await outbox.get(id))!;
      expect(held.status).toBe("pending"); // stays pending, retried later
      expect(held.attempt).toBe(0); // no attempt consumed by the withheld dispatch

      // mode returns to Normal → the SAME pending delivery now goes out exactly once
      denyAll = false;
      await outbox.dispatchOnce();
      expect(externalCalls).toBe(1);
      expect((await outbox.get(id))!.status).toBe("delivered");
    } finally {
      await outbox.stop();
      await cleanup();
    }
  });

  it("A11: withheld deliveries step out of the batch head instead of starving later rows", async () => {
    const { handle, cleanup } = await create();
    const outbox = new Outbox(handle.db, { deniedRetryMs: 60_000 });
    try {
      const delivered: string[] = [];
      outbox.registerDeliverer("notification", async (_kind, payload) => {
        delivered.push((payload as { n: number }).n.toString());
      });
      outbox.registerDeliverer("webhook", async (_kind, payload) => {
        delivered.push(`w${(payload as { n: number }).n}`);
      });
      // 25 permanently denied rows ahead of one allowed row: the batch is 20 rows.
      const denied: string[] = [];
      for (let n = 0; n < 25; n++) denied.push(await outbox.enqueue("notification", { n }));
      await outbox.enqueue("webhook", { n: 1 });
      let authorizations = 0;
      outbox.setAuthorizer(async (kind) => {
        authorizations++;
        return kind === "webhook" ? { granted: true } : { granted: false, reason: "denied" };
      });
      await outbox.dispatchOnce(); // first 20 denied rows are pushed forward
      await outbox.dispatchOnce(); // probe the oldest withheld row, then 5 denied rows + the webhook
      expect(delivered).toEqual(["w1"]);
      expect(authorizations).toBe(27);
      // Withheld rows consumed no attempt and wait for the next re-authorization window.
      const rows = await handle.db
        .selectFrom("outbox")
        .select(["attempt", "status", "next_attempt_at"])
        .where("id", "in", denied)
        .execute();
      expect(rows.every((row) => row.attempt === 0 && row.status === "pending")).toBe(true);
      expect(rows.every((row) => row.next_attempt_at > nowIso())).toBe(true);
      await outbox.dispatchOnce();
      expect(authorizations).toBe(28); // one probe per poll, not one authorization per held row
    } finally {
      await outbox.stop();
      await cleanup();
    }
  });

  it("A11: withheld deliveries keep their creation order when the mode reopens", async () => {
    const { handle, cleanup } = await create();
    const outbox = new Outbox(handle.db, { deniedRetryMs: 60_000 });
    try {
      const delivered: string[] = [];
      outbox.registerDeliverer("notification", async (_kind, payload) => {
        delivered.push((payload as { n: string }).n);
      });
      let open = false;
      outbox.setAuthorizer(async () => (open ? { granted: true } : { granted: false }));
      for (const n of ["a", "b", "c"]) {
        await outbox.enqueue("notification", { n });
        await sleep(5);
      }
      await outbox.dispatchOnce(); // all three withheld
      await outbox.enqueue("notification", { n: "d" }); // newer, enqueued while closed
      expect(delivered).toEqual([]);
      open = true;
      await outbox.dispatchOnce();
      expect(delivered).toEqual(["a", "b", "c", "d"]);
    } finally {
      await outbox.stop();
      await cleanup();
    }
  });

  it("recovers a delivery stranded in 'delivering' by a crashed dispatcher and delivers it", async () => {
    const { handle, cleanup } = await create();
    const outbox = new Outbox(handle.db, { backoffBaseMs: 1, leaseMs: 60_000 });
    try {
      const delivered: unknown[] = [];
      outbox.registerDeliverer("notification", async (_kind, payload) => {
        delivered.push(payload);
      });
      const now = nowIso();
      const base = {
        kind: "notification",
        dedupe_key: null,
        status: "delivering" as const, // claimed, then the process died before any outcome was written
        attempt: 1,
        max_attempts: 5,
        next_attempt_at: now,
        last_error: null,
        created_at: now,
        delivered_at: null,
      };
      await handle.db
        .insertInto("outbox")
        .values([
          {
            ...base,
            id: "crashed-mid-delivery",
            payload: JSON.stringify({ message: "survives the crash" }),
            claimed_at: new Date(Date.now() - 120_000).toISOString(), // claim older than the lease
          },
          {
            ...base,
            id: "crashed-pre-0060",
            payload: JSON.stringify({ message: "legacy row without a claim timestamp" }),
            claimed_at: null, // stranded before migration 0060 existed → also stale
          },
        ])
        .execute();

      expect(await outbox.dispatchOnce()).toBe(2); // the tick recovers, re-claims and delivers both
      expect(delivered).toEqual([
        { message: "survives the crash" },
        { message: "legacy row without a claim timestamp" },
      ]);
      const row = (await outbox.get("crashed-mid-delivery"))!;
      expect(row.status).toBe("delivered");
      expect(row.attempt).toBe(2); // the crashed attempt is kept, the successful re-claim adds one
      expect(row.claimed_at).toBeNull();
      expect((await outbox.get("crashed-pre-0060"))!.status).toBe("delivered");
    } finally {
      await outbox.stop();
      await cleanup();
    }
  });

  it("does not steal a live 'delivering' claim whose lease has not expired", async () => {
    const { handle, cleanup } = await create();
    const outbox = new Outbox(handle.db, { leaseMs: 60_000 });
    try {
      let externalCalls = 0;
      outbox.registerDeliverer("notification", async () => {
        externalCalls++;
      });
      const now = nowIso();
      await handle.db
        .insertInto("outbox")
        .values({
          id: "in-flight",
          kind: "notification",
          payload: JSON.stringify({ message: "another instance is delivering this NOW" }),
          dedupe_key: null,
          status: "delivering",
          attempt: 1,
          max_attempts: 5,
          next_attempt_at: now,
          last_error: null,
          created_at: now,
          delivered_at: null,
          claimed_at: now, // fresh claim — the owning dispatcher is alive, not crashed
        })
        .execute();

      expect(await outbox.dispatchOnce()).toBe(0);
      const row = (await outbox.get("in-flight"))!;
      expect(row.status).toBe("delivering"); // left to its owner — no double delivery
      expect(row.attempt).toBe(1);
      expect(externalCalls).toBe(0);
    } finally {
      await outbox.stop();
      await cleanup();
    }
  });

  it("a crash-looping delivery converges to dead at max_attempts (attempts are not refunded)", async () => {
    const { handle, cleanup } = await create();
    const outbox = new Outbox(handle.db, { backoffBaseMs: 1, leaseMs: 60_000 });
    try {
      let externalCalls = 0;
      outbox.registerDeliverer("crashy", async () => {
        externalCalls++;
      });
      const id = await outbox.enqueue("crashy", { n: 1 }, { maxAttempts: 2 });
      // Each cycle the dispatcher performs the real claim UPDATE (pending → delivering, attempt+1,
      // claimed_at stamped) and then the process dies before writing any outcome; the stale
      // timestamp stands in for the lease having expired since.
      const crashOneCycle = async () => {
        const row = (await outbox.get(id))!;
        await handle.db
          .updateTable("outbox")
          .set({
            status: "delivering",
            attempt: row.attempt + 1,
            claimed_at: new Date(Date.now() - 120_000).toISOString(),
          })
          .where("id", "=", id)
          .where("status", "=", "pending")
          .execute();
      };

      await crashOneCycle(); // attempt 1 of 2 consumed, then crash
      expect(await outbox.recoverStalled()).toBe(1);
      let row = (await outbox.get(id))!;
      expect(row.status).toBe("pending");
      expect(row.attempt).toBe(1); // the crashed attempt is NOT refunded

      await crashOneCycle(); // attempt 2 of 2 consumed, crashes again
      expect(await outbox.recoverStalled()).toBe(1);
      row = (await outbox.get(id))!;
      expect(row.status).toBe("dead"); // budget exhausted → dead-lettered, not an endless crash loop
      expect(row.attempt).toBe(2);

      // dead rows stay dead: a dispatch tick neither recovers nor redelivers them
      expect(await outbox.dispatchOnce()).toBe(0);
      expect((await outbox.get(id))!.status).toBe("dead");
      expect(externalCalls).toBe(0);
    } finally {
      await outbox.stop();
      await cleanup();
    }
  });
});
