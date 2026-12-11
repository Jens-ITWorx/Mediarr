import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import type { MediaServerMovieItem } from "@mediarr/integrations";
import { mediaServerTitleEvidence } from "./mediaServerTitleEvidence.js";

let ctx: TestDbContext, id: string, fileId: string;
const mapping = [{ mediarrPath: "/movies", serverPath: "/srv/movies" }];
const item = (id = "42", path = "/srv/movies/exact.mkv"): MediaServerMovieItem => ({ id, paths: [path], title: "A completely different display title", year: null, tmdb: null, imdb: null, played: null, lastPlayedAt: null });
const source = (items = [item()]) => ({ itemsPage: vi.fn(async () => ({ items, next: null })), itemWebLink: vi.fn(async () => "https://media.example/web/index.html#/details?id=42&serverId=server") });
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  const movies = new MovieRepository(ctx.handle.db);
  id = await movies.create({ title: "Exact", year: 2020 });
  const movie = await movies.get(id);
  const file = await new FileAssetRepository(ctx.handle.db).upsertByPath({ path: "/movies/exact.mkv", sizeBytes: 1, mtime: nowIso() });
  fileId = file.id;
  await movies.attachFile(movie!.editions[0]!.id, fileId);
});
afterEach(async () => { await ctx.cleanup(); });

it("proves only current canonical path mappings and an exact unique item, never the display title", async () => {
  const remote = source();
  expect(await mediaServerTitleEvidence(ctx.handle.db, "movie", id, remote, mapping)).toMatchObject({ status: "present", matchedFiles: 1, totalFiles: 1, href: expect.stringContaining("id=42") });
  expect(remote.itemWebLink).toHaveBeenCalledWith("42");
  expect(await mediaServerTitleEvidence(ctx.handle.db, "movie", id, source([item("7", "/srv/movies/other.mkv")]), mapping)).toMatchObject({ status: "unknown", href: null, matchedFiles: 0 });
  expect(await mediaServerTitleEvidence(ctx.handle.db, "movie", id, source(), [{ mediarrPath: "/different", serverPath: "/srv/movies" }])).toMatchObject({ status: "unknown", href: null });
});

it("keeps duplicate, offline, role-refused and incomplete listings unknown with no link", async () => {
  for (const remote of [source([item(), item("43")]), { ...source(), itemsPage: vi.fn().mockRejectedValue(Object.assign(new Error("private token URL"), { statusCode: 403 })) }, { ...source(), itemWebLink: vi.fn().mockRejectedValue(new Error("offline")) }, { ...source(), itemsPage: vi.fn(async () => ({ items: [item()], next: "repeating" })) }]) {
    expect(await mediaServerTitleEvidence(ctx.handle.db, "movie", id, remote, mapping)).toMatchObject({ status: "unknown", href: null, matchedFiles: 0 });
  }
});

it("excludes private roots, missing assets and changed canonical bindings before returning links", async () => {
  const remote = source();
  expect(await mediaServerTitleEvidence(ctx.handle.db, "movie", id, remote, mapping, { privateRoots: ["/movies"] })).toMatchObject({ status: "unknown", totalFiles: 0, href: null });
  expect(remote.itemsPage).not.toHaveBeenCalled();
  await ctx.handle.db.updateTable("file_assets").set({ missing_since: nowIso() }).where("id", "=", fileId).execute();
  expect(await mediaServerTitleEvidence(ctx.handle.db, "movie", id, remote, mapping)).toMatchObject({ status: "unknown", totalFiles: 0 });
  await ctx.handle.db.updateTable("file_assets").set({ missing_since: null }).where("id", "=", fileId).execute();
  remote.itemsPage.mockImplementation(async () => {
    await ctx.handle.db.updateTable("file_assets").set({ path: `/movies/${randomUUID()}.mkv` }).where("id", "=", fileId).execute();
    return { items: [item()], next: null };
  });
  expect(await mediaServerTitleEvidence(ctx.handle.db, "movie", id, remote, mapping)).toMatchObject({ status: "unknown", href: null });
});

it("uses an explicit series identity, proves every episode asset and never picks an episode as the series link", async () => {
  const series = new SeriesRepository(ctx.handle.db), seriesId = await series.create({ title: "Series" });
  const first = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1 });
  const second = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 2 });
  const file = await new FileAssetRepository(ctx.handle.db).upsertByPath({ path: "/movies/second.mkv", sizeBytes: 1, mtime: nowIso() });
  await series.mapFileToEpisodes(fileId, [first]);
  await series.mapFileToEpisodes(file.id, [second]);
  const remote = source([item(), item("43", "/srv/movies/second.mkv")]);
  expect(await mediaServerTitleEvidence(ctx.handle.db, "series", seriesId, remote, mapping)).toMatchObject({ status: "present", matchedFiles: 2, totalFiles: 2, href: null });
  expect(remote.itemWebLink).not.toHaveBeenCalled();
  expect(await mediaServerTitleEvidence(ctx.handle.db, "series", seriesId, source(), mapping)).toMatchObject({ status: "unknown", reason: "not-matched", matchedFiles: 1, totalFiles: 2, href: null });
});
