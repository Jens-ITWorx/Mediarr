import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { SeriesRepository } from "@mediarr/domain";
import { fileEpisodeName, partTitle, relinkEpisodeFilesByTitle } from "./services/episodeTitleRelink.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const QUALITY = "Bluray-2160p HDR AV1 DTS 5.1.mkv";

async function asset(name: string): Promise<string> {
  const id = randomUUID();
  const now = nowIso();
  await ctx.handle.db
    .insertInto("file_assets")
    .values({
      id, path: `/Series/Friends/Friends - Season 06/${name}`, size_bytes: 10, mtime: now, device_id: "1", inode: id,
      link_count: 1, media_info: null, quick_hash: null, import_quality: null, post_processing_until: null,
      verified_at: null, missing_since: null, discovered_at: now, created_at: now, updated_at: now,
    })
    .execute();
  return id;
}

/** Friends season 6 as TMDB numbers it: Unagi is E16, while Sonarr's file name says E17. */
async function friends() {
  const series = new SeriesRepository(ctx.handle.db);
  const id = await series.create({ title: "Friends" });
  await series.addSeason(id, 6);
  const titles = ["The One That Could Have Been", "The One with Unagi", "The One Where Ross Dates a Student", "The One with Joey's Fridge"];
  const episodes: string[] = [];
  for (const [index, title] of titles.entries())
    episodes.push(await series.addEpisode(id, { seasonNumber: 6, episodeNumber: 15 + index, title }));
  return { series, id, episodes };
}

const linksOf = async (episodeId: string) =>
  (
    await ctx.handle.db
      .selectFrom("episode_file_mappings as m")
      .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
      .select("f.path")
      .where("m.episode_identity_id", "=", episodeId)
      .execute()
  ).map((row) => row.path.split("/").pop());

describe("relinkEpisodeFilesByTitle", () => {
  it("reads the episode title from a Sonarr file name", () => {
    expect(fileEpisodeName(`/x/Friends - S06E17 - The One with Unagi - ${QUALITY}`)).toEqual({
      several: false,
      titles: ["The One with Unagi"],
    });
    expect(fileEpisodeName("/x/Show - S01E01-E02 - Pilot - Part 1 - WEBDL-1080p.mkv")).toEqual({
      several: true,
      titles: ["Pilot", "Pilot - Part 1"],
    });
    expect(fileEpisodeName("/x/Some Movie (2001).mkv")).toBeNull();
  });

  it("moves files to the episode their title names, and leaves correct links alone", async () => {
    const { series, episodes } = await friends();
    const [e15, e16, e17, e18] = episodes as [string, string, string, string];
    // Sonarr numbered by TheTVDB: Could Have Been is two episodes there, so everything after shifts by one.
    const unagi = await asset(`Friends - S06E17 - The One with Unagi - ${QUALITY}`);
    const ross = await asset(`Friends - S06E18 - The One Where Ross Dates a Student - ${QUALITY}`);
    const fridge = await asset(`Friends - S06E18 - The One with Joey's Fridge - ${QUALITY}`);
    const been = await asset(`Friends - S06E15 - The One That Could Have Been (1) - ${QUALITY}`);
    await series.mapFileToEpisodes(unagi, [e17]);
    await series.mapFileToEpisodes(ross, [e18]);
    await series.mapFileToEpisodes(been, [e15]);
    await series.mapFileToEpisodes(fridge, [e18]);

    const report = await relinkEpisodeFilesByTitle(ctx.handle.db);
    // Joey's Fridge names E18 already, and "Could Have Been (1)" contains its episode's title: both stay.
    expect(report).toEqual({ moved: 2, series: 1, held: 0 });
    expect(await linksOf(e15)).toEqual([`Friends - S06E15 - The One That Could Have Been (1) - ${QUALITY}`]);
    expect(await linksOf(e16)).toEqual([`Friends - S06E17 - The One with Unagi - ${QUALITY}`]);
    expect(await linksOf(e17)).toEqual([`Friends - S06E18 - The One Where Ross Dates a Student - ${QUALITY}`]);
    expect(await linksOf(e18)).toEqual([`Friends - S06E18 - The One with Joey's Fridge - ${QUALITY}`]);

    expect(await relinkEpisodeFilesByTitle(ctx.handle.db)).toEqual({ moved: 0, series: 0, held: 0 });
  });

  it("holds a file when its episode already has a file that names it, or when two files aim at one episode", async () => {
    const { series, episodes } = await friends();
    const [, e16, e17, e18] = episodes as [string, string, string, string];
    const own = await asset(`Friends - S06E16 - The One with Unagi - WEBDL-1080p.mkv`);
    const shifted = await asset(`Friends - S06E17 - The One with Unagi - ${QUALITY}`);
    await series.mapFileToEpisodes(own, [e16]);
    await series.mapFileToEpisodes(shifted, [e17]);
    const twice1 = await asset(`Friends - S06E18 - The One That Could Have Been - A.mkv`);
    await series.mapFileToEpisodes(twice1, [e18]);
    const twice2 = await asset(`Friends - S06E16 - The One That Could Have Been - B.mkv`);
    await series.mapFileToEpisodes(twice2, [e16]);

    expect(await relinkEpisodeFilesByTitle(ctx.handle.db)).toEqual({ moved: 0, series: 0, held: 3 });
    expect(await linksOf(e17)).toEqual([`Friends - S06E17 - The One with Unagi - ${QUALITY}`]);
  });

  it("holds files linked to several episodes and series with a chosen episode order", async () => {
    const { series, id, episodes } = await friends();
    const [e15, e16, e17] = episodes as [string, string, string, string];
    const double = await asset(`Friends - S06E17 - The One with Unagi - ${QUALITY}`);
    await series.mapFileToEpisodes(double, [e17, e15]);
    expect(await relinkEpisodeFilesByTitle(ctx.handle.db)).toEqual({ moved: 0, series: 0, held: 2 });

    await ctx.handle.db.deleteFrom("episode_file_mappings").execute();
    await series.mapFileToEpisodes(double, [e17]);
    await ctx.handle.db
      .insertInto("series_episode_order_selections")
      .values({
        series_identity_id: id, kind: "dvd", provider: "tmdb", provider_order_id: "x", provider_series_id: "1",
        revision: "r", catalog_revision: "c", provider_revision: null, selected_by: null, updated_at: nowIso(),
      })
      .execute();
    expect(await relinkEpisodeFilesByTitle(ctx.handle.db)).toEqual({ moved: 0, series: 0, held: 1 });
    expect(await linksOf(e16)).toEqual([]);
  });
  it("reads part markers", () => {
    expect(partTitle("The One That Could Have Been (2)")).toEqual({ base: "The One That Could Have Been", part: 2 });
    expect(partTitle("Crisis on Earth-X (II)")).toEqual({ base: "Crisis on Earth-X", part: 2 });
    expect(partTitle("Sea scouts part 1")).toEqual({ base: "Sea scouts", part: 1 });
    expect(partTitle("Requiem 1981+1987")).toBeNull();
    expect(partTitle("Room 2")).toBeNull();
  });

  it("joins the second half of a two-parter to the one episode the catalog makes of it", async () => {
    const { series, episodes } = await friends();
    const [e15, e16] = episodes as [string, string, string, string];
    const one = await asset(`Friends - S06E15 - The One That Could Have Been (1) - ${QUALITY}`);
    const two = await asset(`Friends - S06E16 - The One That Could Have Been (2) - ${QUALITY}`);
    const unagi = await asset(`Friends - S06E17 - The One with Unagi - ${QUALITY}`);
    await series.mapFileToEpisodes(one, [e15]);
    await series.mapFileToEpisodes(two, [e16]);
    await series.mapFileToEpisodes(unagi, [e16]);

    expect(await relinkEpisodeFilesByTitle(ctx.handle.db)).toEqual({ moved: 1, series: 1, held: 0 });
    expect((await linksOf(e15)).sort()).toEqual([
      `Friends - S06E15 - The One That Could Have Been (1) - ${QUALITY}`,
      `Friends - S06E16 - The One That Could Have Been (2) - ${QUALITY}`,
    ]);
    expect(await linksOf(e16)).toEqual([`Friends - S06E17 - The One with Unagi - ${QUALITY}`]);
    expect(await relinkEpisodeFilesByTitle(ctx.handle.db)).toEqual({ moved: 0, series: 0, held: 0 });
  });

  it("holds a part when the episode already has a file of that same part", async () => {
    const { series, episodes } = await friends();
    const [e15, e16] = episodes as [string, string, string, string];
    const own = await asset(`Friends - S06E15 - The One That Could Have Been (2) - WEBDL-1080p.mkv`);
    const two = await asset(`Friends - S06E16 - The One That Could Have Been (2) - ${QUALITY}`);
    await series.mapFileToEpisodes(own, [e15]);
    await series.mapFileToEpisodes(two, [e16]);
    expect(await relinkEpisodeFilesByTitle(ctx.handle.db)).toEqual({ moved: 0, series: 0, held: 1 });
  });
  it("leaves a part that already sits on its own episode, and never reaches into another season", async () => {
    const series = new SeriesRepository(ctx.handle.db);
    const id = await series.create({ title: "South Park" });
    await series.addSeason(id, 6);
    await series.addSeason(id, 11);
    const far = await series.addEpisode(id, { seasonNumber: 6, episodeNumber: 22, title: "Imaginationland" });
    const ii = await series.addEpisode(id, { seasonNumber: 11, episodeNumber: 11, title: "Imaginationland, Episode II" });
    const iii = await series.addEpisode(id, { seasonNumber: 11, episodeNumber: 12, title: "Imaginationland (III)" });
    const two = await asset(`South Park - S11E11 - Imaginationland (2) - ${QUALITY}`);
    const three = await asset(`South Park - S11E12 - Imaginationland (3) - ${QUALITY}`);
    await series.mapFileToEpisodes(two, [ii]);
    await series.mapFileToEpisodes(three, [iii]);
    const lone = await series.addEpisode(id, { seasonNumber: 11, episodeNumber: 1, title: "Something Else" });
    const stray = await asset(`South Park - S11E01 - Imaginationland (4) - ${QUALITY}`);
    await series.mapFileToEpisodes(stray, [lone]);

    expect(await relinkEpisodeFilesByTitle(ctx.handle.db)).toEqual({ moved: 0, series: 0, held: 0 });
    expect(await linksOf(far)).toEqual([]);
  });

  it("joins every part of a three-parter to its one episode", async () => {
    const series = new SeriesRepository(ctx.handle.db);
    const id = await series.create({ title: "Henry Danger" });
    await series.addSeason(id, 4);
    const games = await series.addEpisode(id, { seasonNumber: 4, episodeNumber: 4, title: "Danger Games" });
    const e5 = await series.addEpisode(id, { seasonNumber: 4, episodeNumber: 5, title: "Toon in for Danger" });
    const e6 = await series.addEpisode(id, { seasonNumber: 4, episodeNumber: 6, title: "Meet Cute Crush" });
    const one = await asset(`Henry Danger - S04E04 - Danger Games (1) - ${QUALITY}`);
    const two = await asset(`Henry Danger - S04E05 - Danger Games (2) - ${QUALITY}`);
    const three = await asset(`Henry Danger - S04E06 - Danger Games (3) - ${QUALITY}`);
    await series.mapFileToEpisodes(one, [games]);
    await series.mapFileToEpisodes(two, [e5]);
    await series.mapFileToEpisodes(three, [e6]);

    expect(await relinkEpisodeFilesByTitle(ctx.handle.db)).toEqual({ moved: 2, series: 1, held: 0 });
    expect((await linksOf(games)).length).toBe(3);
    expect(await linksOf(e5)).toEqual([]);
  });
});
