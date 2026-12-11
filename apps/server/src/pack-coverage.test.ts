import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { SeriesRepository } from "@mediarr/domain";
import { readPackCoverage } from "./routes/packCoverage.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

async function file(missing: boolean): Promise<string> {
  const id = randomUUID();
  const now = nowIso();
  await ctx.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: `/tv/${id}.mkv`,
      size_bytes: 1,
      mtime: now,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: missing ? now : null,
      created_at: now,
      updated_at: now,
      device_id: "1",
      inode: id,
      link_count: 1,
      quick_hash: null,
      import_quality: null,
      import_revision: null,
      post_processing_until: null,
    })
    .execute();
  return id;
}

it("FS075: reports a series' episodes with present files for season and episode targets", async () => {
  const series = new SeriesRepository(ctx.handle.db);
  const id = await series.create({ title: "Pack Show" });
  await series.addSeason(id, 1);
  const e1 = await series.addEpisode(id, { seasonNumber: 1, episodeNumber: 1 });
  const e2 = await series.addEpisode(id, { seasonNumber: 1, episodeNumber: 2 });
  await series.addEpisode(id, { seasonNumber: 1, episodeNumber: 3, monitored: false });
  await series.mapFileToEpisodes(await file(false), [e1]);
  await series.mapFileToEpisodes(await file(true), [e2]);

  const bySeason = await readPackCoverage(ctx.handle.db, `season:${id}:1`);
  expect(bySeason?.seriesTitle).toBe("Pack Show");
  expect(bySeason?.seasons[0]?.episodes.map((episode) => [episode.episodeNumber, episode.hasFile, episode.monitored])).toEqual([
    [1, true, true],
    [2, false, true],
    [3, false, false],
  ]);
  expect((await readPackCoverage(ctx.handle.db, `episode:${e2}`))?.seriesId).toBe(id);
  expect(await readPackCoverage(ctx.handle.db, "movie:abc")).toBeNull();
  expect(await readPackCoverage(ctx.handle.db, `episode:${randomUUID()}`)).toBeNull();
});
