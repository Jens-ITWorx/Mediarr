import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { operationalAnalytics } from "./services/operationalAnalytics.js";

let ctx: TestDbContext;
afterEach(async () => ctx?.cleanup());

const now = new Date("2026-10-23T12:00:00.000Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
const grab = (
  status: string,
  ref: string,
  grabbedHoursAgo: number,
  importedAfterHours?: number
) => ({
  id: randomUUID(),
  release_title: "Fixture",
  resource_ref: ref,
  indexer_id: null,
  download_client_id: null,
  external_client_job_id: null,
  status,
  grabbed_at: hoursAgo(grabbedHoursAgo),
  completed_at:
    importedAfterHours === undefined ? null : hoursAgo(grabbedHoursAgo - importedAfterHours),
  import_plan_id: null,
  correlation_id: randomUUID(),
  stall_strikes: null,
  last_progress: null,
});

describe("operational analytics", () => {
  it("reports success, time to import and waste per domain and source within the window", async () => {
    ctx = await createSqliteTestDb();
    await ctx.handle.db
      .insertInto("grabs")
      .values([
        grab("imported", "movie:a", 10, 2),
        grab("imported", "movie:b", 20, 4),
        grab("failed", "movie:c", 5),
        grab("abandoned", "episode:d", 30),
        grab("downloading", "album:e", 1),
        grab("imported", "movie:old", 24 * 40, 1), // outside a 30-day window
      ] as never)
      .execute();
    const report = await operationalAnalytics(ctx.handle.db, 30, now);
    expect(report.totals).toMatchObject({
      grabs: 5,
      imported: 2,
      failed: 1,
      abandoned: 1,
      inFlight: 1,
      wasted: 2,
      successRate: 0.5,
      medianHoursToImport: 2,
    });
    const movie = report.byDomain.find((entry) => entry.key === "movie");
    expect(movie).toMatchObject({ grabs: 3, imported: 2, failed: 1, successRate: 0.667 });
    expect(report.bySource).toEqual([
      expect.objectContaining({ label: "No indexer (direct/peer)", grabs: 5 }),
    ]);
  });
});
