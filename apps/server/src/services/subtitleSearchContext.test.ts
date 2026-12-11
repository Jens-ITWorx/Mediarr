import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  EpisodeRepresentationRepository,
  FileAssetRepository,
  MovieRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { resolveSubtitleSearchContext } from "./subtitleSearchContext.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});
const file = (mediaPath = "/library/Renamed.S99E99.1080p-GROUP.mkv") =>
  new FileAssetRepository(ctx.handle.db).upsertByPath({ path: mediaPath, sizeBytes: 100 });

it("uses canonical series coordinates across legacy and representation aliases rather than browser or filename claims", async () => {
  const db = ctx.handle.db,
    asset = await file(),
    series = new SeriesRepository(db);
  const show = await series.create({ title: "Canonical Show" });
  const episode = await series.addEpisode(show, { seasonNumber: 2, episodeNumber: 3 });
  await db
    .insertInto("episode_file_mappings")
    .values({ episode_identity_id: episode, file_asset_id: asset.id })
    .execute();
  const reps = new EpisodeRepresentationRepository(db);
  const rep = await reps.ensureSlot({ episodeIdentityId: episode, slotKey: "hd" });
  await reps.attachFile(rep, asset.id);
  expect(
    await resolveSubtitleSearchContext(db, asset.id, asset.path, {
      mediaTitle: "Wrong Show",
      season: 99,
      episode: 99,
      fileHash: "0123456789abcdef",
    })
  ).toEqual({
    kind: "episode",
    query: { mediaTitle: "Canonical Show", season: 2, episode: 3 },
    context: {
      releaseTitle: "Renamed.S99E99.1080p-GROUP",
      releaseGroup: "GROUP",
      season: 2,
      episode: 3,
    },
  });
});

it("uses a movie's canonical title and leaves genuinely unbound manual search explicit without a hash", async () => {
  const db = ctx.handle.db,
    asset = await file("/library/release.2026-GROUP.mkv");
  const movies = new MovieRepository(db),
    movieId = await movies.create({ title: "Canonical Film" });
  const movie = await movies.get(movieId);
  await movies.attachFile(movie!.editions[0]!.id, asset.id);
  expect((await resolveSubtitleSearchContext(db, asset.id, asset.path))?.query).toEqual({
    mediaTitle: "Canonical Film",
  });
  const manual = await file("/library/unassigned.mkv");
  expect(
    (
      await resolveSubtitleSearchContext(db, manual.id, manual.path, {
        mediaTitle: "Explicit title",
        fileHash: "0123456789abcdef",
      })
    )?.query
  ).toEqual({ mediaTitle: "Explicit title" });
});

it("refuses a multi-episode attachment and a disappeared or changed file binding", async () => {
  const db = ctx.handle.db,
    asset = await file(),
    series = new SeriesRepository(db);
  const show = await series.create({ title: "One Show" });
  for (const number of [1, 2]) {
    const episode = await series.addEpisode(show, { seasonNumber: 1, episodeNumber: number });
    await db
      .insertInto("episode_file_mappings")
      .values({ episode_identity_id: episode, file_asset_id: asset.id })
      .execute();
  }
  expect(await resolveSubtitleSearchContext(db, asset.id, asset.path)).toBeNull();
  expect(await resolveSubtitleSearchContext(db, asset.id, "/library/other.mkv")).toBeNull();
  const unbound = await file("/library/missing.mkv");
  await db
    .updateTable("file_assets")
    .set({ missing_since: new Date().toISOString() })
    .where("id", "=", unbound.id)
    .execute();
  expect(await resolveSubtitleSearchContext(db, unbound.id, unbound.path)).toBeNull();
});
