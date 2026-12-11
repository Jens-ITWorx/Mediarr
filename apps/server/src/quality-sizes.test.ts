import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { readOutsideRange, readQualitySizes } from "./services/qualitySizes.js";

const GIB = 1024 ** 3;

describe("ST033/ST034 real file sizes per quality", () => {
  let ctx: TestDbContext;
  afterEach(async () => ctx?.cleanup());

  async function fixture() {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const now = new Date().toISOString();
    const movies = new MovieRepository(db);
    const series = new SeriesRepository(db);
    const asset = (id: string, gib: number, quality: string | null, minutes: number | null, missing: string | null = null) =>
      db
        .insertInto("file_assets")
        .values({
          id, path: `/media/${id}.mkv`, size_bytes: Math.round(gib * GIB), mtime: now,
          media_info: minutes === null ? null : JSON.stringify({ container: "mkv", durationSeconds: minutes * 60 }),
          discovered_at: now, verified_at: now, missing_since: missing, created_at: now, updated_at: now,
          device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: quality, post_processing_until: null,
        })
        .execute();
    const movie = async (title: string, assetId: string) => {
      await movies.create({ title, year: 2020, monitored: true });
      const id = (await db.selectFrom("movies").select("identity_id").where("title", "=", title).executeTakeFirstOrThrow()).identity_id;
      const edition = await db.selectFrom("movie_editions").select("id").where("movie_identity_id", "=", id).executeTakeFirstOrThrow();
      await db.insertInto("movie_edition_files").values({ edition_id: edition.id, file_asset_id: assetId }).execute();
    };
    await asset("a", 4, "Bluray-1080p", 100);
    await movie("Small", "a");
    await asset("b", 12, "Bluray-1080p", 120);
    await movie("Big", "b");
    await asset("c", 30, "Bluray-1080p", null);
    await movie("Huge No Duration", "c");
    await asset("d", 50, "Bluray-1080p", 100, now); // missing: never counted
    await movie("Gone", "d");
    await asset("e", 2, null, 60); // no recorded quality: left out
    await movie("Unknown", "e");
    await asset("f", 8, "WEBDL-1080p", 90);
    await movie("Corrected", "f");
    await db.insertInto("file_quality_overrides").values({ file_asset_id: "f", original_quality: "WEBDL-1080p", quality: "Bluray-1080p", reason: "test", set_by: null, set_at: now }).execute();
    await series.create({ title: "Show", year: 2020, monitored: true });
    const sid = (await db.selectFrom("series").select("identity_id").where("title", "=", "Show").executeTakeFirstOrThrow()).identity_id;
    await series.addSeason(sid, 1, true);
    const ep = await series.addEpisode(sid, { seasonNumber: 1, episodeNumber: 2, monitored: true, airDate: "2020-01-01" });
    await asset("g", 1.5, "HDTV-720p", 45);
    await db.insertInto("episode_file_mappings").values({ episode_identity_id: ep, file_asset_id: "g" }).execute();
    return db;
  }

  it("groups present files by corrected or imported quality, in GiB and MiB per minute", async () => {
    const db = await fixture();
    const sizes = await readQualitySizes(db);
    expect(Object.keys(sizes).sort()).toEqual(["Bluray-1080p", "HDTV-720p"]);
    const bluray = sizes["Bluray-1080p"]!;
    expect(bluray.files).toBe(4);
    expect(bluray.gib).toEqual([4, 8, 12, 30]);
    expect(bluray.withoutDuration).toBe(1);
    // 4 GiB over 100 min = 41 MiB/min; 8 GiB / 90 min = 91 MiB/min; 12 GiB / 120 min = 102.4
    expect(bluray.mibPerMinute).toEqual([41, 91, 102.4]);
    expect(bluray.sampled).toBe(false);
  });

  it("lists the files a proposed range would put outside it, with titles", async () => {
    const db = await fixture();
    const above = await readOutsideRange(db, { quality: "Bluray-1080p", unit: "GiB", min: 5, max: 20 });
    expect(above.total).toBe(2);
    expect(above.items.map((item) => [item.title, item.side, item.value])).toEqual([
      ["Huge No Duration (2020)", "above", 30],
      ["Small (2020)", "below", 4],
    ]);
    const rate = await readOutsideRange(db, { quality: "Bluray-1080p", unit: "MiB/min", min: null, max: 95 });
    expect(rate).toMatchObject({ total: 1, withoutDuration: 1 });
    expect(rate.items[0]).toMatchObject({ title: "Big (2020)", value: 102.4 });
    const episode = await readOutsideRange(db, { quality: "HDTV-720p", unit: "GiB", min: null, max: 1 });
    expect(episode.items[0]).toMatchObject({ kind: "episode", title: "Show", episode: "S01E02" });
  });
});
