import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { SeriesRepository } from "@mediarr/domain";
import {
  acquisitionInsights,
  airToImportHours,
  episodeRef,
  median,
  readIndexerCosts,
  seriesAirToImport,
  uniqueToIndexer,
  writeIndexerCost,
} from "./acquisitionInsights.js";

/** FE053 / FE054 — indexer value and time from airing to available, read-only. */
describe("acquisition insight helpers", () => {
  it("takes the median of odd and even samples", () => {
    expect(median([])).toBeNull();
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 10])).toBe(2.5);
  });

  it("measures from the start of the air day and ignores backlog fills and pre-air imports", () => {
    expect(airToImportHours("2026-11-01", "2026-11-01T06:30:00.000Z")).toBe(6.5);
    expect(airToImportHours("2026-11-02", "2026-11-01T06:30:00.000Z")).toBeNull();
    expect(airToImportHours("2020-01-01", "2026-11-01T06:30:00.000Z")).toBeNull();
    expect(airToImportHours(null, "2026-11-01T06:30:00.000Z")).toBeNull();
  });

  it("parses episode and season refs only", () => {
    expect(episodeRef("episode:abc")).toEqual({ kind: "episode", id: "abc" });
    expect(episodeRef("season:s1:2")).toEqual({ kind: "season", seriesId: "s1", season: 2 });
    expect(episodeRef("movie:abc")).toBeNull();
  });

  it("calls a release unique only when its indexer was the sole source", () => {
    expect(uniqueToIndexer("a", ["a"])).toBe(true);
    expect(uniqueToIndexer("a", ["a", "b"])).toBe(false);
    expect(uniqueToIndexer("a", null)).toBeNull();
    expect(uniqueToIndexer("a", ["b"])).toBeNull();
  });
});

describe("acquisition insights from the database", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  async function indexer(name: string) {
    const id = randomUUID();
    await ctx.handle.db
      .insertInto("indexers")
      .values({
        id,
        name,
        protocol: "torznab",
        enabled: 1,
        priority: 25,
        url: "https://indexer.invalid",
        api_key: null,
        categories: "[]",
        settings: "{}",
        definition_id: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      } as never)
      .execute();
    return id;
  }

  async function grab(input: { ref: string; title: string; indexerId: string; completedAt: string }) {
    await ctx.handle.db
      .insertInto("grabs")
      .values({
        id: randomUUID(),
        release_title: input.title,
        resource_ref: input.ref,
        indexer_id: input.indexerId,
        download_client_id: null,
        external_client_job_id: null,
        status: "imported",
        grabbed_at: input.completedAt,
        completed_at: input.completedAt,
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
  }

  async function snapshot(ref: string, title: string, sources: string[], decidedAt: string) {
    await ctx.handle.db
      .insertInto("decision_snapshots")
      .values({
        id: randomUUID(),
        resource_ref: ref,
        search_attempt_id: null,
        profile_id: null,
        config_fingerprint: "fixture",
        candidates: JSON.stringify([
          { title: "Other.Release", provenance: [{ indexerId: "zzz" }] },
          { title, provenance: sources.map((indexerId) => ({ indexerId, indexerName: "x" })) },
        ]),
        winner_title: title,
        decided_at: decidedAt,
        correlation_id: randomUUID(),
        policy: null,
      } as never)
      .execute();
  }

  it("counts unique imports per indexer and the median delay per series and indexer", async () => {
    const solo = await indexer("Solo");
    const shared = await indexer("Shared");
    const repo = new SeriesRepository(ctx.handle.db);
    const seriesId = await repo.create({ title: "Show" });
    await repo.addSeason(seriesId, 1);
    const now = new Date();
    const day = (offset: number) => new Date(now.getTime() + offset * 86_400_000).toISOString();
    const e1 = await repo.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1 });
    const e2 = await repo.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 2 });
    await ctx.handle.db.updateTable("episodes").set({ air_date: day(-10).slice(0, 10) }).where("identity_id", "=", e1).execute();
    await ctx.handle.db.updateTable("episodes").set({ air_date: day(-5).slice(0, 10) }).where("identity_id", "=", e2).execute();
    await snapshot(`episode:${e1}`, "Show.S01E01", [solo], day(-10));
    await grab({ ref: `episode:${e1}`, title: "Show.S01E01", indexerId: solo, completedAt: day(-9) });
    await snapshot(`episode:${e2}`, "Show.S01E02", [shared, solo], day(-5));
    await grab({ ref: `episode:${e2}`, title: "Show.S01E02", indexerId: shared, completedAt: day(-5) });
    await grab({ ref: "movie:none", title: "No.Snapshot", indexerId: shared, completedAt: day(-1) });

    const result = await acquisitionInsights(ctx.handle.db, false, now);
    const soloRow = result.indexers.find((row) => row.indexerId === solo)!;
    const sharedRow = result.indexers.find((row) => row.indexerId === shared)!;
    expect(soloRow).toMatchObject({ imported: 1, unique: 1, unknown: 0, freshSamples: 1 });
    expect(sharedRow).toMatchObject({ imported: 2, unique: 0, unknown: 1, freshSamples: 1 });
    expect(result.slowestSeries[0]).toMatchObject({ seriesId, title: "Show", samples: 2 });

    const detail = await seriesAirToImport(ctx.handle.db, seriesId, false, now);
    expect(detail.samples).toBe(2);
    expect(detail.perIndexer.map((row) => row.name).sort()).toEqual(["Shared", "Solo"]);
  });

  it("stores and clears a monthly cost", async () => {
    await writeIndexerCost(ctx.handle.db, "i1", 4.999);
    expect(await readIndexerCosts(ctx.handle.db)).toEqual({ i1: 5 });
    await writeIndexerCost(ctx.handle.db, "i1", null);
    expect(await readIndexerCosts(ctx.handle.db)).toEqual({});
  });
});
