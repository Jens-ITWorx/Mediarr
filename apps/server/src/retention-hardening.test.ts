import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, sql, type Db, type JobsTable } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { pruneRetention } from "./services/retention.js";

/** Audit D2/A1, A6, A24 — retention is FK-safe, step-isolated and bounded. */

let ctx: TestDbContext;
let db: Db;
const OLD = new Date(Date.now() - 120 * 86_400_000).toISOString();

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
});
afterEach(async () => {
  await ctx.cleanup();
});

async function job(id: string, over: Partial<JobsTable> = {}): Promise<void> {
  await db
    .insertInto("jobs")
    .values({
      id,
      type: "retention.test-fixture",
      status: "succeeded",
      priority: 0,
      resource_ref: null,
      payload: "null",
      idempotency_key: null,
      attempt: 1,
      max_attempts: 1,
      backoff_base_ms: 1000,
      run_at: OLD,
      timeout_ms: null,
      queued_at: OLD,
      started_at: OLD,
      finished_at: OLD,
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

async function event(type: string, at = OLD): Promise<void> {
  await db
    .insertInto("events")
    .values({
      id: randomUUID(),
      type,
      occurred_at: at,
      correlation_id: null,
      resource_ref: null,
      job_id: null,
      payload: "null",
    })
    .execute();
}

/** A terminal (applied) Music Add request keeps pointing at its old job — ON DELETE RESTRICT. */
async function musicAddReferencing(jobId: string): Promise<void> {
  const userId = randomUUID();
  await db
    .insertInto("users")
    .values({
      id: userId,
      username: `retention-${userId}`,
      password_hash: "x",
      role: "admin",
      created_at: OLD,
      updated_at: OLD,
      disabled_at: null,
    })
    .execute();
  await sql`insert into music_add_requests
    (id, actor_user_id, input_json, input_hash, revision, status, cursor, total, reverify_rounds,
     current_job_id, error, result_json, result_hash, correlation_id, created_at, updated_at)
    values (${randomUUID()}, ${userId}, '{}', 'h', 1, 'applied', 0, 0, 0, ${jobId}, null, null, null,
     ${randomUUID()}, ${OLD}, ${OLD})`.execute(db);
}

describe("pruneRetention hardening", () => {
  it("keeps an old job a Music Add request still references, prunes the rest, and later steps run", async () => {
    await job("ret-referenced");
    await job("ret-unreferenced");
    await musicAddReferencing("ret-referenced");
    // a lapsed login lockout: the step AFTER jobs that used to be starved forever
    await db
      .insertInto("login_lockouts")
      .values({ lock_key: "10.9.9.9 stale", failures: 1, locked_until: null, updated_at: OLD })
      .execute();

    // precondition: the old single-statement delete really fails on the FK
    await expect(
      db.deleteFrom("jobs").where("id", "in", ["ret-referenced", "ret-unreferenced"]).execute()
    ).rejects.toThrow(/FOREIGN KEY/i);

    const report = await pruneRetention(db);
    expect(report.failedSteps).toEqual([]);
    expect(report.jobs).toBe(1);
    const jobs = (await db.selectFrom("jobs").select("id").execute()).map((row) => row.id);
    expect(jobs).toContain("ret-referenced");
    expect(jobs).not.toContain("ret-unreferenced");
    expect(report.loginLockouts).toBeGreaterThanOrEqual(1);
    expect(
      await db
        .selectFrom("login_lockouts")
        .select("lock_key")
        .where("lock_key", "=", "10.9.9.9 stale")
        .execute()
    ).toEqual([]);
  });

  it("isolates a failing step: it is reported and every later step still runs", async () => {
    await event("ret.old");
    await job("ret-isolated");
    await sql`create trigger refuse_event_delete before delete on events begin select raise(abort, 'synthetic events failure'); end`.execute(
      db
    );
    const report = await pruneRetention(db);
    expect(report.failedSteps).toEqual([
      { step: "events", error: expect.stringContaining("synthetic events failure") },
    ]);
    expect(report.jobs).toBe(1);
    expect(
      await db.selectFrom("jobs").select("id").where("id", "=", "ret-isolated").execute()
    ).toEqual([]);
  });

  it("deletes in bounded batches and leaves the remainder for the next run", async () => {
    for (let i = 0; i < 5; i++) await event("ret.batch");
    const capped = await pruneRetention(db, { batchSize: 2, maxBatches: 1 });
    expect(capped.events).toBe(2);
    const rest = await pruneRetention(db, { batchSize: 2 });
    expect(rest.events).toBe(3);
    expect(
      await db.selectFrom("events").select("id").where("type", "=", "ret.batch").execute()
    ).toEqual([]);
  });

  it("prunes released leases and aged dead outbox rows, never live leases or recent dead letters", async () => {
    const lease = (id: string, releasedAt: string | null, expiresAt = OLD) => ({
      id,
      job_id: randomUUID(),
      workload: "integrity",
      resource_class: "mixed",
      keys: "[]",
      acquired_at: OLD,
      heartbeat_at: OLD,
      expires_at: expiresAt,
      released_at: releasedAt,
    });
    await db
      .insertInto("resource_leases")
      .values([
        lease("lease-released-old", OLD),
        lease("lease-released-recent", nowIso()),
        lease("lease-unreleased", null, new Date(Date.now() + 60_000).toISOString()),
      ])
      .execute();
    const outbox = (id: string, status: "dead" | "pending", createdAt: string, nextAt: string) => ({
      id,
      kind: "notification",
      payload: "{}",
      dedupe_key: null,
      status,
      attempt: 5,
      max_attempts: 5,
      next_attempt_at: nextAt,
      last_error: "x",
      created_at: createdAt,
      delivered_at: null,
      claimed_at: null,
    });
    await db
      .insertInto("outbox")
      .values([
        outbox("dead-old", "dead", OLD, OLD),
        outbox("dead-recently-died", "dead", OLD, nowIso()),
        outbox("dead-recent", "dead", nowIso(), nowIso()),
        outbox("pending-old", "pending", OLD, new Date(Date.now() + 60_000).toISOString()),
      ])
      .execute();

    const report = await pruneRetention(db);
    expect(report.resourceLeases).toBe(1);
    expect(report.outboxDead).toBe(1);
    expect(
      (await db.selectFrom("resource_leases").select("id").orderBy("id").execute()).map((r) => r.id)
    ).toEqual(["lease-released-recent", "lease-unreleased"]);
    expect(
      (await db.selectFrom("outbox").select("id").orderBy("id").execute()).map((r) => r.id)
    ).toEqual(["dead-recent", "dead-recently-died", "pending-old"]);
  });

  it("keeps jobs named by a PENDING Book fulfillment's provenance or an in-flight Series search request", async () => {
    const pendingJob = randomUUID();
    const completedJob = randomUUID();
    const syncJob = randomUUID();
    const finishedSearchJob = randomUUID();
    for (const id of [pendingJob, completedJob, syncJob, finishedSearchJob]) await job(id);
    const fulfillment = async (jobId: string, status: "pending" | "completed") => {
      const planId = randomUUID();
      await db
        .insertInto("import_plans")
        .values({
          id: planId,
          status: "completed",
          plan: "{}",
          correlation_id: planId,
          created_at: OLD,
          updated_at: OLD,
          completed_at: OLD,
          error: null,
          op_count: 0,
        })
        .execute();
      // the stored shape: JSON.stringify of the payload, provenance.jobId as a plain uuid string
      const payload = JSON.stringify({
        version: 1,
        provenance: { kind: "grab", grabId: randomUUID(), resourceRef: "book-edition:x", jobId },
      });
      await db
        .insertInto("book_import_fulfillments")
        .values({
          plan_id: planId,
          edition_id: randomUUID(),
          format: "epub",
          payload,
          materialized_root: null,
          status,
          file_asset_id: null,
          created_at: OLD,
          completed_at: status === "completed" ? OLD : null,
        })
        .execute();
    };
    await fulfillment(pendingJob, "pending");
    await fulfillment(completedJob, "completed");
    // series_search_requests requires a series row; the FK is irrelevant to the retention guard
    await sql`pragma foreign_keys = off`.execute(db);
    for (const [status, syncId, jobId] of [
      ["syncing", syncJob, null],
      ["completed", null, finishedSearchJob],
    ] as const)
      await sql`insert into series_search_requests
        (id, series_identity_id, tmdb_id, status, sync_job_id, job_id, scan_cursor, targets_registered,
         error, correlation_id, created_at, updated_at)
        values (${randomUUID()}, ${randomUUID()}, null, ${status}, ${syncId}, ${jobId}, null, 0, null,
         ${randomUUID()}, ${OLD}, ${OLD})`.execute(db);
    await sql`pragma foreign_keys = on`.execute(db);

    const report = await pruneRetention(db);
    expect(report.failedSteps).toEqual([]);
    const left = new Set((await db.selectFrom("jobs").select("id").execute()).map((r) => r.id));
    expect(left.has(pendingJob)).toBe(true);
    expect(left.has(syncJob)).toBe(true);
    expect(left.has(completedJob)).toBe(false);
    expect(left.has(finishedSearchJob)).toBe(false);
  });
});
