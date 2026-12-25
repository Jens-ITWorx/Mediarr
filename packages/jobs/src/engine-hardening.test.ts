import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, sql, type Db, type JobsTable } from "@mediarr/database";
import { JobEngine, MAX_CONSECUTIVE_ABANDONMENTS, type JobChange } from "./engine.js";
import { ResourceGovernor } from "./governor.js";
import {
  defaultScheduledTimeoutMs,
  SCHEDULED_TIMEOUT_MAX_MS,
  SCHEDULED_TIMEOUT_MIN_MS,
  Scheduler,
  scheduledTimeoutMs,
} from "./scheduler.js";

/** Hardening wave 2 (audit A7–A10, A23): job engine claim/recovery/lease behaviour. */
let ctx: TestDbContext;
let db: Db;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
});
afterEach(async () => {
  await ctx.cleanup();
});

async function waitFor(cond: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await sleep(15);
  }
  throw new Error("condition not met in time");
}

const totalChanges = async (): Promise<number> =>
  Number((await sql<{ n: number }>`select total_changes() as n`.execute(db)).rows[0]!.n);

class CountingGovernor extends ResourceGovernor {
  admits = 0;
  admissionLocks = 0;
  boundWaits = 0;
  boundWaitFailures = 0;
  failBoundWaits = 0;
  refuseType: string | null = null;
  override async lockForAdmission(exec: Db): Promise<void> {
    this.admissionLocks++;
    return super.lockForAdmission(exec);
  }
  override async boundLockWait(exec: Db): Promise<void> {
    this.boundWaits++;
    if (this.failBoundWaits > 0) {
      this.failBoundWaits--;
      this.boundWaitFailures++;
      throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    }
    return super.boundLockWait(exec);
  }
  override async admit(
    job: Pick<JobsTable, "type" | "payload" | "workload" | "queued_at">,
    at?: Date,
    exec?: Db
  ) {
    this.admits++;
    if (job.type === this.refuseType)
      return { admit: false, reason: "fixture refusal", profile: this.profileFor(job) };
    return super.admit(job, at, exec);
  }
}

describe("A8 abandoned-lease recovery counts abandonments, not attempts", () => {
  const abandon = async (id: string) => {
    const row = await db
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("jobs")
      .set({
        status: "running",
        attempt: row.attempt + 1, // the claim consumed an attempt
        worker_id: "dead-worker",
        started_at: nowIso(),
        lease_expires_at: "2000-01-01T00:00:00.000Z",
        execution_generation: row.execution_generation + 1,
      })
      .where("id", "=", id)
      .execute();
  };

  it("a restart requeues an in-flight maxAttempts-1 job; repeated crashes back off, then fail", async () => {
    const engine = new JobEngine(db, { pollMs: 10_000 });
    const id = await engine.enqueue("journaled", null, { maxAttempts: 1, backoffBaseMs: 60_000 });
    const live = await engine.enqueue("journaled", null, { maxAttempts: 1 });
    await abandon(live);
    await db
      .updateTable("jobs")
      .set({ lease_expires_at: "2999-01-01T00:00:00.000Z" })
      .where("id", "=", live)
      .execute();

    // 1st abandonment (process restart): requeued at once, although attempt (1) >= max (1).
    await abandon(id);
    expect(await engine.recoverAbandoned()).toBe(1);
    let row = (await engine.get(id))!;
    expect(row).toMatchObject({ status: "queued", worker_id: null, lease_expires_at: null });
    expect(row.run_at <= nowIso()).toBe(true);
    expect(JSON.parse(row.error!)).toMatchObject({ code: "ABANDONED_RECOVERED", abandonments: 1 });
    expect((await engine.get(live))!.status).toBe("running");

    // 2nd consecutive abandonment: requeued after a backoff.
    await abandon(id);
    expect(await engine.recoverAbandoned()).toBe(1);
    row = (await engine.get(id))!;
    expect(row.status).toBe("queued");
    expect(new Date(row.run_at).getTime()).toBeGreaterThan(Date.now() + 50_000);
    expect(JSON.parse(row.error!)).toMatchObject({ abandonments: 2 });

    // 3rd: a crash loop ends in failed.
    await abandon(id);
    expect(await engine.recoverAbandoned()).toBe(1);
    row = (await engine.get(id))!;
    expect(row).toMatchObject({ status: "failed", lease_expires_at: null });
    expect(JSON.parse(row.error!)).toEqual({
      message: "abandoned lease, attempts exhausted",
      code: "ABANDONED",
      abandonments: MAX_CONSECUTIVE_ABANDONMENTS,
    });
    expect(await engine.recoverAbandoned()).toBe(0);
  });

  it("a requeued abandonment hands back the attempt its claim consumed", async () => {
    const engine = new JobEngine(db, { pollMs: 10_000 });
    const id = await engine.enqueue("journaled", null, { maxAttempts: 3 });
    await abandon(id);
    expect((await engine.get(id))!.attempt).toBe(1);
    expect(await engine.recoverAbandoned()).toBe(1);
    expect((await engine.get(id))!).toMatchObject({ status: "queued", attempt: 0 });
    // a second crash still leaves the whole retry budget for real handler failures
    await abandon(id);
    expect(await engine.recoverAbandoned()).toBe(1);
    expect((await engine.get(id))!).toMatchObject({ status: "queued", attempt: 0 });
  });

  it("a restarted journaled job with maxAttempts 1 actually runs to success", async () => {
    const engine = new JobEngine(db, { pollMs: 20 });
    let runs = 0;
    engine.registerHandler("journaled", async () => {
      runs++;
      return "resumed";
    });
    const id = await engine.enqueue("journaled", null, { maxAttempts: 1 });
    await abandon(id);
    try {
      await engine.start();
      await waitFor(async () => (await engine.get(id))?.status === "succeeded");
      expect(runs).toBe(1);
    } finally {
      await engine.stop();
    }
  });
});

describe("A7 claim pass", () => {
  it("writes a refused job's waiting reason once, not on every poll", async () => {
    const governor = new CountingGovernor(db);
    governor.refuseType = "refused";
    const engine = new JobEngine(db, { pollMs: 10, governor });
    engine.registerHandler("refused", async () => null);
    const id = await engine.enqueue("refused", null);
    try {
      await engine.start();
      await waitFor(async () => (await engine.get(id))?.waiting_reason === "fixture refusal");
      const admitsBefore = governor.admits;
      const changesBefore = await totalChanges();
      // still re-evaluated each poll (waited for, not timed: the host may be loaded)...
      await waitFor(async () => governor.admits > admitsBefore + 3);
      expect(await totalChanges()).toBe(changesBefore); // ...but nothing is rewritten
    } finally {
      await engine.stop();
    }
  });

  it("skips saturated handler types and governor workloads in SQL and still explains the wait", async () => {
    const governor = new CountingGovernor(db, {
      global: { maxConcurrent: 5, reservedInteractive: 0 },
    });
    const engine = new JobEngine(db, { pollMs: 10, governor });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    engine.registerHandler("library.integrity", async () => gate); // integrity: concurrency 1
    engine.registerHandler("single", async () => gate, { concurrency: 1 });
    const integrity = [
      await engine.enqueue("library.integrity", null),
      await engine.enqueue("library.integrity", null),
    ];
    // "single" runs as interactive work so only its own per-type limit (1) applies.
    const single = [
      await engine.enqueue("single", null, { workload: "interactive" }),
      await engine.enqueue("single", null, { workload: "interactive" }),
    ];
    try {
      await engine.start();
      await waitFor(
        async () =>
          (await db.selectFrom("jobs").select("id").where("status", "=", "running").execute())
            .length === 2
      );
      // Jobs enqueued in the same millisecond tie on queued_at and fall back to random ids, so
      // either one of each pair may be the one that runs; assert on whichever is still queued.
      const queuedOf = async (ids: string[]) => {
        for (const id of ids) {
          const job = await engine.get(id);
          if (job?.status === "queued") return job;
        }
        return undefined;
      };
      await waitFor(
        async () =>
          (await queuedOf(integrity))?.waiting_reason === "integrity limited to 1 concurrent"
      );
      const admitsBefore = governor.admits;
      const changesBefore = await totalChanges();
      await sleep(250);
      // Neither the workload-capped nor the type-capped job is fetched or admitted again.
      expect(governor.admits).toBe(admitsBefore);
      expect(await totalChanges()).toBe(changesBefore);
      expect(await queuedOf(single)).toBeDefined();
      release();
      await waitFor(async () =>
        (await db.selectFrom("jobs").select("status").execute()).every(
          (row) => row.status === "succeeded"
        )
      );
    } finally {
      release();
      await engine.stop();
    }
  });

  it("continues the pass after a claim instead of re-admitting the refused head per free slot", async () => {
    const governor = new CountingGovernor(db, {
      global: { maxConcurrent: 10, reservedInteractive: 0 },
    });
    governor.refuseType = "head";
    const engine = new JobEngine(db, { pollMs: 60_000, maxConcurrent: 5, governor });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    engine.registerHandler("head", async () => null);
    engine.registerHandler("work", async () => gate);
    await engine.enqueue("head", null, { priority: 100 });
    for (let i = 0; i < 3; i++) await engine.enqueue("work", null, { workload: "interactive" });
    try {
      await engine.start(); // exactly one claim pass
      expect(
        (await db.selectFrom("jobs").select("id").where("status", "=", "running").execute()).length
      ).toBe(3);
      // head refused once + three admitted claims (previously the head was re-admitted per slot).
      expect(governor.admits).toBe(4);
    } finally {
      release();
      await engine.stop();
    }
  });
});

describe("A9 abort keeps the lease while the handler winds down, within a grace", () => {
  it("a handler ignoring its timeout is not reclaimed while it returns within the grace", async () => {
    // grace = 2 x lease = 600 ms after the 100 ms timeout; the handler returns at ~450 ms
    const engine = new JobEngine(db, { pollMs: 20, leaseMs: 300 });
    const rival = new JobEngine(db, { pollMs: 20, leaseMs: 300, workerId: "rival" });
    let calls = 0;
    const slowIgnoringSignal = async () => {
      calls++;
      await sleep(450); // deliberately ignores ctx.signal
      return "late";
    };
    engine.registerHandler("stubborn", slowIgnoringSignal);
    rival.registerHandler("stubborn", slowIgnoringSignal);
    const id = await engine.enqueue("stubborn", null, { timeoutMs: 100, maxAttempts: 1 });
    try {
      await engine.start();
      await rival.start();
      await waitFor(async () => (await engine.get(id))?.status === "failed");
      const job = (await engine.get(id))!;
      expect(JSON.parse(job.error!).code).toBe("TIMEOUT");
      expect(calls).toBe(1); // the lease never lapsed under the still-running handler
      expect(job.attempt).toBe(1);
    } finally {
      await rival.stop();
      await engine.stop();
    }
  });
});

describe("A9 grace deadline", () => {
  it.each(["handler timeout", "resource lease loss"] as const)(
  "returns a stuck handler's slot and governor lease after the grace for %s", async (cause) => {
    const leaseMs = cause === "resource lease loss" ? 500 : 150;
    let firstLeaseId: string | null = null;
    let loseNextLease = false;
    let injectedLeaseLoss = false;
    const governor = new class extends ResourceGovernor {
      override async heartbeat(
        leaseId: string, connection?: Parameters<ResourceGovernor["heartbeat"]>[1]
      ): Promise<boolean> {
        firstLeaseId ??= leaseId;
        if (loseNextLease && leaseId === firstLeaseId) {
          loseNextLease = false;
          injectedLeaseLoss = true;
          return false;
        }
        return super.heartbeat(leaseId, connection);
      }
    }(db, undefined, leaseMs);
    const engine = new JobEngine(db, { pollMs: 20, leaseMs, maxConcurrent: 1, governor });
    const order: string[] = [];
    let stubbornRuns = 0;
    let releaseStuck!: () => void;
    const stuckHeld = new Promise<void>((resolve) => {
      releaseStuck = resolve;
    });
    engine.registerHandler("library.rename", async () => {
      stubbornRuns++;
      if (stubbornRuns === 1) {
        order.push("stuck:start");
        await stuckHeld; // ignores ctx.signal until slot and lease release are proven
        order.push("stuck:end");
      }
      return stubbornRuns;
    });
    engine.registerHandler("library.rename-resume", async () => {
      order.push("other");
      return null;
    });
    const stuck = await engine.enqueue("library.rename", null, cause === "handler timeout" ? { timeoutMs: 50 } : {});
    try {
      await engine.start();
      await waitFor(async () => order.includes("stuck:start"));
      if (cause === "resource lease loss") loseNextLease = true;
      const other = await engine.enqueue("library.rename-resume", null);
      // The single slot is released while the stuck handler still sleeps.
      await waitFor(async () => (await engine.get(other))?.status === "succeeded");
      expect(injectedLeaseLoss).toBe(cause === "resource lease loss");
      expect(order).not.toContain("stuck:end");
      const leases = await db
        .selectFrom("resource_leases")
        .select(["job_id", "released_at", "acquired_at"])
        .where("job_id", "=", stuck)
        .orderBy("acquired_at")
        .execute();
      expect(leases[0]!.released_at).not.toBeNull();
      // Abandoned-lease recovery requeues it; the next execution succeeds, and the late return of
      // the stuck one is fenced out by its superseded generation.
      await waitFor(async () => (await engine.get(stuck))?.status === "succeeded");
      releaseStuck();
      await waitFor(async () => order.includes("stuck:end"));
      await sleep(100);
      const job = (await engine.get(stuck))!;
      expect(job.status).toBe("succeeded");
      expect(JSON.parse(job.result!)).toBe(2);
    } finally {
      releaseStuck();
      await engine.stop();
    }
  });
});

describe("A7 review: the claim cursor never outlives a tick", () => {
  it("an interactive job queued behind a backlog is claimed on the next free slot", async () => {
    const engine = new JobEngine(db, { pollMs: 20, maxConcurrent: 2 });
    const order: string[] = [];
    const gates = new Map<number, () => void>();
    let releaseAll = false;
    engine.registerHandler("work", async (ctx) => {
      const n = (ctx.payload as { n: number }).n;
      order.push(`work${n}`);
      if (!releaseAll) await new Promise<void>((resolve) => gates.set(n, resolve));
      return null;
    });
    engine.registerHandler("urgent", async () => {
      order.push("urgent");
      return null;
    });
    for (let n = 0; n < 15; n++) await engine.enqueue("work", { n });
    try {
      await engine.start();
      await waitFor(async () => order.length === 2);
      await engine.enqueue("urgent", null, { priority: 50 });
      await sleep(60); // a few ticks with both slots busy
      // Backlog jobs enqueued in the same millisecond tie on queued_at and fall back to random
      // ids, so which two started first is arbitrary; free whichever one started first.
      const firstStarted = Number(order[0]!.slice("work".length));
      await waitFor(async () => gates.has(firstStarted));
      gates.get(firstStarted)!(); // free one slot
      await waitFor(async () => order.length === 3);
      expect(order[0]).toMatch(/^work\d+$/);
      expect(order[1]).toMatch(/^work\d+$/);
      expect(order[2]).toBe("urgent");
    } finally {
      releaseAll = true;
      for (const resolve of gates.values()) resolve();
      await waitFor(
        async () =>
          (
            await db
              .selectFrom("jobs")
              .select("id")
              .where("status", "in", ["queued", "running"])
              .execute()
          ).length === 0
      );
      await engine.stop();
    }
  });
});

describe("A10 heartbeat and completion skip the global admission lock", () => {
  it("only the claim takes the admission lock; a lock timeout in renewal/completion is retried", async () => {
    const governor = new CountingGovernor(db);
    governor.failBoundWaits = 1; // the first renewal hits 55P03
    const engine = new JobEngine(db, { pollMs: 20, leaseMs: 1_500, governor });
    engine.registerHandler("library.rename", async () => {
      // Observe real renewal attempts before returning. A short elapsed sleep could allow the
      // 120 ms fixture lease to expire under load and create a second, valid admission.
      await waitFor(async () => governor.boundWaits >= 3);
      governor.failBoundWaits = 1; // exercise retry at the renewal/completion boundary
      return "ok";
    });
    const id = await engine.enqueue("library.rename", null);
    try {
      await engine.start();
      await waitFor(async () => (await engine.get(id))?.status === "succeeded");
      expect(governor.admissionLocks).toBe(1);
      expect(governor.boundWaits).toBeGreaterThanOrEqual(4);
      expect(governor.boundWaitFailures).toBe(2);
      expect((await engine.get(id))!.attempt).toBe(1);
    } finally {
      await engine.stop();
    }
  });
});

describe("A23 progress events come from the written values", () => {
  it("setProgress/setPhase emit changes without re-reading the job row", async () => {
    const engine = new JobEngine(db, { pollMs: 20 });
    const getSpy = vi.spyOn(engine, "get");
    const changes: JobChange[] = [];
    engine.changes.on("change", (change: JobChange) => changes.push(change));
    let reads = -1;
    engine.registerHandler("progress", async (ctx) => {
      const before = getSpy.mock.calls.length;
      await ctx.setProgress(1, 4, "steps", "first");
      await ctx.setProgress(2, 4, "steps");
      await ctx.setPhase("second");
      reads = getSpy.mock.calls.length - before;
      return null;
    });
    const id = await engine.enqueue("progress", null);
    try {
      await engine.start();
      await waitFor(async () => (await engine.get(id))?.status === "succeeded");
      expect(reads).toBe(0);
      const progress = changes.filter(
        (change) => change.jobId === id && change.status === "running"
      );
      expect(progress.map((c) => [c.progressCurrent, c.progressTotal, c.phase])).toEqual(
        expect.arrayContaining([
          [1, 4, "first"],
          [2, 4, "first"],
          [2, 4, "second"],
        ])
      );
    } finally {
      await engine.stop();
    }
  });
});

describe("A9 scheduled-run timeouts are opt-in", () => {
  it("no timeout unless a schedule opts in; the opt-in default clamps into [30 min, 6 h]", () => {
    expect(scheduledTimeoutMs({ kind: "interval", everyMs: 60_000 })).toBeUndefined();
    expect(
      scheduledTimeoutMs({ kind: "interval", everyMs: 60_000, timeoutMs: null })
    ).toBeUndefined();
    expect(scheduledTimeoutMs({ kind: "interval", everyMs: 60_000, timeoutMs: 5_000 })).toBe(5_000);
    expect(defaultScheduledTimeoutMs(60_000)).toBe(SCHEDULED_TIMEOUT_MIN_MS);
    expect(defaultScheduledTimeoutMs(2 * 3_600_000)).toBe(2 * 3_600_000);
    expect(defaultScheduledTimeoutMs(86_400_000)).toBe(SCHEDULED_TIMEOUT_MAX_MS);
  });

  it("enqueues each scheduled run with its own timeout", async () => {
    const engine = new JobEngine(db, { pollMs: 10_000 });
    const scheduler = new Scheduler(db, engine, 10_000);
    await scheduler.define(
      "tick",
      "fixture.tick",
      { kind: "interval", everyMs: 60_000, timeoutMs: defaultScheduledTimeoutMs(60_000) },
      null,
      { runImmediately: true }
    );
    await scheduler.define(
      "nightly",
      "fixture.nightly",
      { kind: "interval", everyMs: 86_400_000 },
      null,
      {
        runImmediately: true,
      }
    );
    await scheduler.tick();
    const jobs = await db
      .selectFrom("jobs")
      .select(["type", "timeout_ms"])
      .orderBy("type")
      .execute();
    expect(jobs).toEqual([
      { type: "fixture.nightly", timeout_ms: null },
      { type: "fixture.tick", timeout_ms: SCHEDULED_TIMEOUT_MIN_MS },
    ]);
  });
});

describe("A22 idle polls skip the CASE-ordered claim scan", () => {
  it("an idle engine runs no governor pre-filter until work is due", async () => {
    class FilterCountingGovernor extends ResourceGovernor {
      filters = 0;
      override async claimFilter(at?: Date) {
        this.filters++;
        return super.claimFilter(at);
      }
    }
    const governor = new FilterCountingGovernor(db);
    const engine = new JobEngine(db, { pollMs: 10, governor });
    let ran = 0;
    engine.registerHandler("fixture.a22", async () => {
      ran++;
      return null;
    });
    // a queued job that is not due yet must not wake the full claim path either
    await engine.enqueue("fixture.a22", null, {
      runAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    try {
      await engine.start();
      await sleep(200);
      expect(governor.filters).toBe(0);
      const id = await engine.enqueue("fixture.a22", null);
      await waitFor(async () => (await engine.get(id))?.status === "succeeded");
      expect(governor.filters).toBeGreaterThan(0);
      expect(ran).toBe(1);
    } finally {
      await engine.stop();
    }
  });
});
