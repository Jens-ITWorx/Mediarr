import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import {
  lastPlayedAt,
  movieWatchPredicate,
  movieWatchStates,
  playedEpisodeIds,
  seriesWatchPredicate,
  seriesWatchStates,
} from "./watchState.js";

/** FE001/FE002 — watch state from recorded media-server play states, presentation only. */
let ctx: TestDbContext;
let integrationId: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  integrationId = randomUUID();
  await ctx.handle.db
    .insertInto("integrations")
    .values({
      id: integrationId,
      kind: "plex",
      name: "Plex",
      settings: "{}",
      enabled: 1,
      last_health: null,
      last_health_at: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
});
afterEach(async () => {
  await ctx.cleanup();
});

const MTIME = "2026-10-01T00:00:00.000Z";

async function file(path: string) {
  return (
    await new FileAssetRepository(ctx.handle.db).upsertByPath({ path, sizeBytes: 10, mtime: MTIME })
  ).id;
}

async function play(fileAssetId: string, played: boolean, sizeBytes = 10) {
  await ctx.handle.db
    .insertInto("media_server_play_states")
    .values({
      integration_id: integrationId,
      file_asset_id: fileAssetId,
      played: played ? 1 : 0,
      last_played_at: null,
      observed_at: nowIso(),
      file_size_bytes: sizeBytes,
      file_mtime: MTIME,
    })
    .execute();
}

async function movie(title: string) {
  const movies = new MovieRepository(ctx.handle.db);
  const id = await movies.create({ title, year: 2020 });
  const fileId = await file(`/media/Films/${title}.mkv`);
  await movies.attachFile((await movies.get(id))!.editions[0]!.id, fileId);
  return { id, fileId };
}

async function series(title: string, episodes: number) {
  const repo = new SeriesRepository(ctx.handle.db);
  const id = await repo.create({ title });
  await repo.addSeason(id, 1);
  const files: string[] = [];
  const episodeIds: string[] = [];
  for (let n = 1; n <= episodes; n++) {
    const episode = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: n });
    const fileId = await file(`/media/TV/${title}/S01E0${n}.mkv`);
    await repo.mapFileToEpisodes(fileId, [episode]);
    files.push(fileId);
    episodeIds.push(episode);
  }
  return { id, files, episodeIds };
}

const movieIds = async (filter: "watched" | "partial" | "unwatched") =>
  (
    await ctx.handle.db
      .selectFrom("movies")
      .select("identity_id")
      .where(movieWatchPredicate(filter))
      .execute()
  ).map((row) => row.identity_id);
const seriesIds = async (filter: "watched" | "partial" | "unwatched") =>
  (
    await ctx.handle.db
      .selectFrom("series")
      .select("identity_id")
      .where(seriesWatchPredicate(filter))
      .execute()
  ).map((row) => row.identity_id);

it("reports movies watched, unwatched or unknown and filters on it", async () => {
  const db = ctx.handle.db;
  const seen = await movie("Seen");
  const unseen = await movie("Unseen");
  const unknown = await movie("Unknown");
  const changed = await movie("Changed");
  await play(seen.fileId, true);
  await play(unseen.fileId, false);
  // the file changed since the server read it: the evidence no longer holds
  await play(changed.fileId, true, 99);

  const states = await movieWatchStates(db, [seen.id, unseen.id, unknown.id, changed.id]);
  expect(states.get(seen.id)).toBe("watched");
  expect(states.get(unseen.id)).toBe("unwatched");
  expect(states.has(unknown.id)).toBe(false);
  expect(states.has(changed.id)).toBe(false);
  expect(await movieIds("watched")).toEqual([seen.id]);
  expect(await movieIds("unwatched")).toEqual([unseen.id]);
  expect(await movieIds("partial")).toEqual([]);

  // a disabled server's evidence does not count
  await db.updateTable("integrations").set({ enabled: 0 }).execute();
  expect((await movieWatchStates(db, [seen.id])).size).toBe(0);
  expect(await movieIds("watched")).toEqual([]);
});

it("reports series progress over episodes with a present file", async () => {
  const db = ctx.handle.db;
  const done = await series("Done", 2);
  const half = await series("Half", 3);
  const fresh = await series("Fresh", 2);
  const none = await series("None", 2);
  for (const id of done.files) await play(id, true);
  await play(half.files[0]!, true);
  await play(half.files[1]!, false);
  await play(fresh.files[0]!, false);

  const states = await seriesWatchStates(db, [done.id, half.id, fresh.id, none.id]);
  expect(states.get(done.id)).toEqual({
    watchState: "watched",
    watchedEpisodeCount: 2,
    episodeWithFileCount: 2,
  });
  expect(states.get(half.id)).toEqual({
    watchState: "partial",
    watchedEpisodeCount: 1,
    episodeWithFileCount: 3,
  });
  expect(states.get(fresh.id)?.watchState).toBe("unwatched");
  expect(states.has(none.id)).toBe(false);
  expect(await seriesIds("watched")).toEqual([done.id]);
  expect(await seriesIds("partial")).toEqual([half.id]);
  expect(await seriesIds("unwatched")).toEqual([fresh.id]);
  expect([...(await playedEpisodeIds(db, half.episodeIds))]).toEqual([half.episodeIds[0]]);

  // a missing file leaves the progress denominator
  await db
    .updateTable("file_assets")
    .set({ missing_since: nowIso() })
    .where("id", "=", half.files[2]!)
    .execute();
  await db
    .updateTable("file_assets")
    .set({ missing_since: nowIso() })
    .where("id", "=", half.files[1]!)
    .execute();
  expect((await seriesWatchStates(db, [half.id])).get(half.id)?.watchState).toBe("watched");
});

it("reports the latest reported play date only for current played evidence (VI035)", async () => {
  const db = ctx.handle.db;
  const seen = await movie("Dated");
  const other = await movie("Undated");
  expect(await lastPlayedAt(db, [seen.fileId])).toBeNull();
  await play(seen.fileId, true);
  // played without a date: still no line, never an invented one
  expect(await lastPlayedAt(db, [seen.fileId])).toBeNull();
  await db
    .updateTable("media_server_play_states")
    .set({ last_played_at: "2026-10-12T20:00:00.000Z" })
    .where("file_asset_id", "=", seen.fileId)
    .execute();
  await play(other.fileId, false);
  await db
    .updateTable("media_server_play_states")
    .set({ last_played_at: "2026-11-01T20:00:00.000Z" })
    .where("file_asset_id", "=", other.fileId)
    .execute();
  // the unplayed file's date does not count
  expect(await lastPlayedAt(db, [seen.fileId, other.fileId])).toBe("2026-10-12T20:00:00.000Z");
  await db.updateTable("integrations").set({ enabled: 0 }).execute();
  expect(await lastPlayedAt(db, [seen.fileId])).toBeNull();
});
