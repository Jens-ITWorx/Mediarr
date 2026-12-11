import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { librarySearchStates } from "./librarySearchState.js";

/** FS055 / VI063 — add-title hits already in the library show their follow state and what is on disk. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

it("reports a movie's follow state and present file quality", async () => {
  const movies = new MovieRepository(ctx.handle.db);
  const files = new FileAssetRepository(ctx.handle.db);
  const withFile = await movies.create({ title: "Dune", year: 2021 });
  const missing = await movies.create({ title: "Arrival", year: 2016, monitored: false });
  const edition = (await movies.get(withFile))!.editions[0]!.id;
  const file = await files.upsertByPath({ path: "/m/Dune.mkv", sizeBytes: 10, importQuality: "Bluray-2160p" });
  await movies.attachFile(edition, file.id);
  const gone = await files.upsertByPath({ path: "/m/Arrival.mkv", sizeBytes: 10, importQuality: "WEBDL-720p" });
  await movies.attachFile((await movies.get(missing))!.editions[0]!.id, gone.id);
  await files.markMissing(gone.id);
  const states = await librarySearchStates(ctx.handle.db, "movie", [withFile, missing, "unknown"]);
  expect(states.get(withFile)).toEqual({ kind: "movie", monitored: true, hasFile: true, quality: "Bluray-2160p" });
  expect(states.get(missing)).toEqual({ kind: "movie", monitored: false, hasFile: false, quality: null });
  expect(states.has("unknown")).toBe(false);
});

it("counts a series' aired followed episodes with a file", async () => {
  const series = new SeriesRepository(ctx.handle.db);
  const files = new FileAssetRepository(ctx.handle.db);
  const id = await series.create({ title: "Slow Horses" });
  const e1 = await series.addEpisode(id, { seasonNumber: 1, episodeNumber: 1, airDate: "2022-04-01" });
  await series.addEpisode(id, { seasonNumber: 1, episodeNumber: 2, airDate: "2022-04-08" });
  await series.addEpisode(id, { seasonNumber: 1, episodeNumber: 3, airDate: "2999-01-01" });
  await series.addEpisode(id, { seasonNumber: 0, episodeNumber: 1, airDate: "2022-01-01" });
  const file = await files.upsertByPath({ path: "/s/S01E01.mkv", sizeBytes: 10 });
  await series.mapFileToEpisodes(file.id, [e1]);
  const states = await librarySearchStates(ctx.handle.db, "series", [id]);
  expect(states.get(id)).toEqual({ kind: "series", monitored: true, episodesWithFile: 1, episodesWanted: 2 });
});
