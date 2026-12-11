import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { scheduleTimeline } from "./services/scheduleTimeline.js";

/** FE016 — recurring tasks with interval, next run and last recorded outcome. */
let ctx: TestDbContext;
const at = "2026-11-09T08:00:00.000Z";

beforeAll(async () => {
  ctx = await createSqliteTestDb();
  await ctx.handle.db.deleteFrom("job_schedules").execute();
}, 120_000);
afterAll(async () => ctx.cleanup());

const schedule = (name: string, jobType: string, scheduleJson: string, enabled = 1) =>
  ctx.handle.db
    .insertInto("job_schedules")
    .values({
      name,
      job_type: jobType,
      schedule: scheduleJson,
      payload: "{}",
      enabled,
      next_run_at: "2026-11-09T12:00:00.000Z",
      last_enqueued_at: "2026-11-09T06:00:00.000Z",
      created_at: at,
      updated_at: at,
    })
    .execute();

const job = (type: string, status: "succeeded" | "failed" | "running", finishedAt: string | null) =>
  ctx.handle.db
    .insertInto("jobs")
    .values({
      id: randomUUID(),
      type,
      status,
      priority: 0,
      resource_ref: null,
      payload: "{}",
      idempotency_key: null,
      attempt: 1,
      max_attempts: 1,
      backoff_base_ms: 1000,
      run_at: at,
      timeout_ms: null,
      queued_at: at,
      started_at: at,
      finished_at: finishedAt,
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
    } as never)
    .execute();

it("lists schedules with their interval and the latest success and failure per job type", async () => {
  await schedule("rss-sync", "rss.sync", JSON.stringify({ kind: "interval", everyMs: 900_000 }));
  await schedule("weird", "weird.job", "not json", 0);
  await schedule("adult-sync", "adult.sync", JSON.stringify({ kind: "interval", everyMs: 3_600_000 }));
  await job("rss.sync", "succeeded", "2026-11-09T07:00:00.000Z");
  await job("rss.sync", "succeeded", "2026-11-09T07:15:00.000Z");
  await job("rss.sync", "failed", "2026-11-09T05:00:00.000Z");
  await job("rss.sync", "running", null);

  const timeline = await scheduleTimeline(ctx.handle.db);
  expect(timeline.map((entry) => entry.name)).toEqual(["rss-sync", "weird"]);
  expect(timeline[0]).toMatchObject({
    jobType: "rss.sync",
    enabled: true,
    everyMs: 900_000,
    nextRunAt: "2026-11-09T12:00:00.000Z",
    lastSucceededAt: "2026-11-09T07:15:00.000Z",
    lastFailedAt: "2026-11-09T05:00:00.000Z",
  });
  // an unreadable schedule has no interval and no invented outcome
  expect(timeline[1]).toMatchObject({ enabled: false, everyMs: null, lastSucceededAt: null, lastFailedAt: null });
});

it("shows adult job types only inside the adult privacy scope", async () => {
  const inside = await scheduleTimeline(ctx.handle.db, { adult: true });
  expect(inside.map((entry) => entry.name)).toContain("adult-sync");
});
