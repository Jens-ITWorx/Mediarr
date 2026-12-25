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

  it("drops provider responses expired over a month ago and keeps recent stale fallbacks", async () => {
    const row = (key: string, expiresAt: string) => ({
      cache_key: key,
      provider: "tmdb",
      domain: "movie",
      payload: "{}",
      fetched_at: OLD,
      expires_at: expiresAt,
    });
    const recentlyExpired = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const fresh = new Date(Date.now() + 86_400_000).toISOString();
    await db
      .insertInto("metadata_cache")
      .values([row("ret-old", OLD), row("ret-stale", recentlyExpired), row("ret-fresh", fresh)])
      .execute();
    const report = await pruneRetention(db);
    expect(report.metadataCache).toBe(1);
    const left = await db
      .selectFrom("metadata_cache")
      .select("cache_key")
      .orderBy("cache_key")
      .execute();
    expect(left.map((r) => r.cache_key)).toEqual(["ret-fresh", "ret-stale"]);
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

describe("pruneRetention ownership remount duplicates", () => {
  async function file(id: string, device: string, inode: string, size = 1000, seen = OLD) {
    await db
      .insertInto("physical_files")
      .values({
        id,
        device_id: device,
        inode,
        size_bytes: size,
        link_count: 1,
        sample_hash: null,
        first_seen_at: seen,
        last_seen_at: seen,
      })
      .execute();
  }
  async function claim(id: string, pf: string, ref: string, path: string, active: 0 | 1) {
    await db
      .insertInto("ownership_claims")
      .values({
        id,
        physical_file_id: pf,
        owner_kind: "library",
        owner_ref: ref,
        path,
        active,
        created_at: OLD,
        removed_at: active ? null : OLD,
      })
      .execute();
  }

  it("drops only claims an identical active claim on a remounted device replaces", async () => {
    // fa1: two restarts left two inactive copies of the same file (device 70, 72); 74 is current.
    await file("pf70", "70", "100");
    await file("pf72", "72", "100");
    await file("pf74", "74", "100");
    await claim("c70", "pf70", "fa1", "/lib/a.mkv", 0);
    await claim("c72", "pf72", "fa1", "/lib/a.mkv", 0);
    await claim("c74", "pf74", "fa1", "/lib/a.mkv", 1);
    // fa2: the file was really replaced (other inode) — that history stays.
    await file("pfOld", "74", "200");
    await file("pfNew", "74", "201");
    await claim("cOld", "pfOld", "fa2", "/lib/b.mkv", 0);
    await claim("cNew", "pfNew", "fa2", "/lib/b.mkv", 1);
    // fa3: same inode on another device but a different size — not provably the same file.
    await file("pfSize", "70", "300", 500);
    await file("pfSizeNow", "74", "300", 900);
    await claim("cSize", "pfSize", "fa3", "/lib/c.mkv", 0);
    await claim("cSizeNow", "pfSizeNow", "fa3", "/lib/c.mkv", 1);
    // A physical file seen today without a claim may be mid-write; one named by torrent content stays.
    await file("pfFresh", "74", "400", 1000, new Date().toISOString());
    await file("pfTorrent", "70", "500");
    await sql`insert into owned_torrents (id, client_id, hash, name, missing, last_seen_at)
      values ('qbit:h', 'qbit', 'h', 'h', 0, ${OLD})`.execute(db);
    await sql`insert into torrent_content (id, torrent_id, rel_path, abs_path, size_bytes, physical_file_id, missing)
      values ('tc', 'qbit:h', 'x', '/dl/x', 1000, 'pfTorrent', 0)`.execute(db);

    const report = await pruneRetention(db);
    expect(report.failedSteps).toEqual([]);
    expect(report.remountedClaims).toBe(2);
    expect(report.unclaimedPhysicalFiles).toBe(2);

    const claims = await db.selectFrom("ownership_claims").select("id").orderBy("id").execute();
    expect(claims.map((c) => c.id)).toEqual(["c74", "cNew", "cOld", "cSize", "cSizeNow"]);
    const files = await db.selectFrom("physical_files").select("id").orderBy("id").execute();
    expect(files.map((f) => f.id)).toEqual([
      "pf74",
      "pfFresh",
      "pfNew",
      "pfOld",
      "pfSize",
      "pfSizeNow",
      "pfTorrent",
    ]);
  });
});

describe("pruneRetention routine jobs", () => {
  async function schedule(name: string, jobType: string, everyMs: number) {
    await db
      .insertInto("job_schedules")
      .values({
        name,
        job_type: jobType,
        schedule: JSON.stringify({ kind: "interval", everyMs }),
        payload: "null",
        enabled: 1,
        next_run_at: OLD,
        last_enqueued_at: null,
        created_at: OLD,
        updated_at: OLD,
      })
      .execute();
  }

  it("drops old successes of frequent schedules but keeps failures, manual runs, the newest success and daily jobs", async () => {
    await schedule("observe", "downloads.observe", 2 * 60_000);
    await schedule("daily", "backup.daily", 24 * 60 * 60_000);
    const user = randomUUID();
    await sql`insert into users (id, username, password_hash, role, created_at, updated_at)
      values (${user}, 'routine-admin', 'x', 'admin', ${OLD}, ${OLD})`.execute(db);
    const tenDays = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const nineDays = new Date(Date.now() - 9 * 86_400_000).toISOString();
    const eightDays = new Date(Date.now() - 8 * 86_400_000).toISOString();
    await job("old-tick", { type: "downloads.observe", finished_at: tenDays });
    await job("old-failed", { type: "downloads.observe", status: "failed", finished_at: tenDays });
    await job("manual", { type: "downloads.observe", finished_at: tenDays, actor_user_id: user });
    await job("newest", { type: "downloads.observe", finished_at: nineDays });
    await job("daily", { type: "backup.daily", finished_at: eightDays });
    await job("daily-newer", { type: "backup.daily", finished_at: new Date().toISOString() });

    const report = await pruneRetention(db);
    expect(report.failedSteps).toEqual([]);
    expect(report.routineJobs).toBe(1);
    const left = await db.selectFrom("jobs").select("id").orderBy("id").execute();
    expect(left.map((row) => row.id)).toEqual([
      "daily",
      "daily-newer",
      "manual",
      "newest",
      "old-failed",
    ]);
  });
});
