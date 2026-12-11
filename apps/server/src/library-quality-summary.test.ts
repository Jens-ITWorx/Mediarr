import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { CACHE_MS, computeQualitySummary, qualitySummary } from "./services/libraryQualitySummary.js";

describe("SN009 library quality summary", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("reports honest zeros for an empty library per video kind", async () => {
    const summary = await computeQualitySummary(ctx.handle.db, new Date("2026-11-10T00:00:00Z"));
    expect(summary.kinds.map((kind) => kind.kind)).toEqual(["movie", "series"]);
    for (const kind of summary.kinds)
      expect(kind).toMatchObject({ withFile: 0, belowCutoff: 0, belowCutoffCapped: false, withoutDutchSubtitles: 0, withoutArtwork: 0, titles: 0 });
  });

  it("serves the cached summary until it is stale or a refresh is asked for", async () => {
    const first = await qualitySummary(ctx.handle.db, { now: 1_000 });
    expect(await qualitySummary(ctx.handle.db, { now: 1_000 + CACHE_MS - 1 })).toBe(first);
    expect(await qualitySummary(ctx.handle.db, { now: 2_000, refresh: true })).not.toBe(first);
  });
});
