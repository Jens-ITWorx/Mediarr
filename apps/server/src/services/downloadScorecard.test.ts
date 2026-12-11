import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { downloadScorecard, scoreGrabs } from "./downloadScorecard.js";

/** FE055 — download client and tracker scorecard, read-only. */
describe("scoreGrabs", () => {
  it("counts outcomes, the median time and the speed only where a size is known", () => {
    const row = scoreGrabs("c", "qbit", [
      { id: "1", status: "imported", grabbed_at: "2026-11-01T10:00:00Z", completed_at: "2026-11-01T10:10:00Z", failure_reason: null, sizeBytes: 600_000_000 },
      { id: "2", status: "imported", grabbed_at: "2026-11-01T10:00:00Z", completed_at: "2026-11-01T10:30:00Z", failure_reason: null, sizeBytes: null },
      { id: "3", status: "failed", grabbed_at: "2026-11-01T10:00:00Z", completed_at: null, failure_reason: "import failed: no video file", sizeBytes: null },
      { id: "4", status: "downloading", grabbed_at: "2026-11-01T10:00:00Z", completed_at: null, failure_reason: null, sizeBytes: null },
    ]);
    expect(row).toMatchObject({ grabs: 4, imported: 2, failed: 1, importFailures: 1, open: 1, medianMinutes: 20, sizedSamples: 1 });
    expect(row.successRate).toBeCloseTo(0.667, 3);
    expect(row.averageBytesPerSecond).toBe(1_000_000);
  });

  it("stays honest with nothing settled", () => {
    expect(scoreGrabs("c", "x", [])).toMatchObject({ successRate: null, medianMinutes: null, averageBytesPerSecond: null });
  });
});

describe("downloadScorecard", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("groups recent grabs per client and per tracker and skips old ones", async () => {
    const db = ctx.handle.db;
    const now = new Date("2026-11-10T12:00:00Z");
    const grab = (status: "imported" | "failed", grabbedAt: string, clientId: string | null, indexerId: string | null) =>
      db
        .insertInto("grabs")
        .values({
          id: randomUUID(),
          release_title: "Some.Release",
          resource_ref: null,
          indexer_id: indexerId,
          download_client_id: clientId,
          external_client_job_id: null,
          status,
          grabbed_at: grabbedAt,
          completed_at: status === "imported" ? grabbedAt : null,
          import_plan_id: null,
          correlation_id: randomUUID(),
          stall_strikes: null,
          last_progress: null,
          last_progress_at: null,
          failure_reason: null,
          output_path: null,
          representation_slot: null,
          representation_slot_id: null,
          representation_slot_key: null,
          idempotency_key: null,
        })
        .execute();
    await grab("imported", "2026-11-05T10:00:00.000Z", "c1", "i1");
    await grab("failed", "2026-11-06T10:00:00.000Z", "c1", "i1");
    await grab("imported", "2026-09-01T10:00:00.000Z", "c1", "i1");
    const result = await downloadScorecard(db, false, now);
    expect(result.grabsExamined).toBe(2);
    expect(result.clients).toHaveLength(1);
    expect(result.clients[0]).toMatchObject({ id: "c1", imported: 1, failed: 1, successRate: 0.5 });
    expect(result.trackers[0]).toMatchObject({ id: "i1", grabs: 2 });
  });
});
