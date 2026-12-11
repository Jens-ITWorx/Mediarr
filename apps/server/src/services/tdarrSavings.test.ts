import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository } from "@mediarr/domain";
import { localTdarrSavings, parseTdarrStatistics } from "./tdarrSavings.js";

/** FE104 — Tdarr savings from Mediarr's records and Tdarr's own statistics. */
describe("parseTdarrStatistics", () => {
  it("reads the saved GB and transcode count, and nothing more", () => {
    expect(parseTdarrStatistics({ sizeDiff: 412.5, totalTranscodeCount: "88" })).toEqual({ savedGb: 412.5, transcodes: 88 });
    expect(parseTdarrStatistics(null)).toEqual({ savedGb: null, transcodes: null });
  });
});

describe("localTdarrSavings", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("sums imported versions and counts those without a known source size", async () => {
    const db = ctx.handle.db;
    const movieId = await new MovieRepository(db).create({ title: "Dune", year: 2021, status: "released" });
    const file = await new FileAssetRepository(db).upsertByPath({ path: "/media/movies/Dune.mkv", sizeBytes: 10_000 });
    const derivation = (state: "imported" | "failed", source: string, output: number | null) =>
      db
        .insertInto("tdarr_derivations")
        .values({
          id: randomUUID(),
          integration_id: "t1",
          movie_id: movieId,
          slot_key: "1080p",
          source_file_asset_id: source,
          stage_path: "/stage/x.mkv",
          state,
          output_path: null,
          output_size: output,
          output_seen_at: null,
          imported_file_asset_id: null,
          error: null,
          created_at: "2026-11-01T10:00:00.000Z",
          updated_at: "2026-11-01T11:00:00.000Z",
        })
        .execute();
    await derivation("imported", file.id, 4_000);
    await derivation("imported", "missing-file", 3_000);
    await derivation("failed", file.id, null);
    const result = await localTdarrSavings(db, false);
    expect(result).toMatchObject({ imported: 2, unknownSize: 1, totalSourceBytes: 10_000, totalOutputBytes: 4_000, totalSavedBytes: 6_000 });
    expect(result.items[0]).toMatchObject({ title: "Dune", savedBytes: 6_000, slot: "1080p" });
  });
});
