import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { libraryDeletionResultSchema, libraryDeletionReviewSchema } from "@mediarr/contracts";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  EpisodeRepresentationRepository,
  MovieRepository,
  MovieRepresentationRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import {
  activateMovieRepresentation,
  activateSeriesRepresentation,
} from "./services/compatRepresentation.js";

let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

async function setMode(mode: string) {
  const db = dbCtx.handle.db;
  const existing = await db
    .selectFrom("app_settings")
    .select("key")
    .where("key", "=", "runtime.mode")
    .executeTakeFirst();
  if (existing)
    await db
      .updateTable("app_settings")
      .set({ value: mode, updated_at: nowIso() })
      .where("key", "=", "runtime.mode")
      .execute();
  else
    await db
      .insertInto("app_settings")
      .values({ key: "runtime.mode", value: mode, updated_at: nowIso() })
      .execute();
}

async function asset(dir: string, name: string, bytes: string) {
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  writeFileSync(filePath, bytes);
  const id = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: filePath,
      size_bytes: bytes.length,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  return { id, filePath };
}

/** Files linked ONLY through representations: the case a whole delete used to leave on disk. */
async function seedMovie() {
  const db = dbCtx.handle.db;
  const title = `Movie-${randomUUID().slice(0, 6)}`;
  const movieId = await new MovieRepository(db).create({ title, year: 2021 });
  await activateMovieRepresentation(db, movieId, { slotKey: "1080p", label: "HD" });
  await activateMovieRepresentation(db, movieId, { slotKey: "2160p", label: "UHD" });
  const edition = await db
    .selectFrom("movie_editions")
    .select("id")
    .where("movie_identity_id", "=", movieId)
    .where("is_default", "=", 1)
    .executeTakeFirstOrThrow();
  const reps = new MovieRepresentationRepository(db);
  const paths: string[] = [];
  for (const [slotKey, bytes] of [
    ["1080p", "hd-bytes"],
    ["2160p", "uhd-bytes-longer"],
  ] as const) {
    const repId = await reps.ensureSlot({ editionId: edition.id, slotKey, monitored: true });
    await db
      .updateTable("movie_representations")
      .set({ status: "filled" })
      .where("id", "=", repId)
      .execute();
    const file = await asset(
      path.join(tmp, randomUUID().slice(0, 8), slotKey),
      "feature.mkv",
      bytes
    );
    await reps.attachFile(repId, file.id);
    paths.push(file.filePath);
  }
  return { movieId, title, paths };
}

async function seedSeries() {
  const db = dbCtx.handle.db;
  const series = new SeriesRepository(db);
  const title = `Show-${randomUUID().slice(0, 6)}`;
  const seriesId = await series.create({ title, year: 2022 });
  await series.addSeason(seriesId, 1);
  const episodeId = await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 1,
    title: "Pilot",
  });
  await activateSeriesRepresentation(db, seriesId, { slotKey: "1080p", label: "HD" });
  const reps = new EpisodeRepresentationRepository(db);
  const repId = await reps.ensureSlot({
    episodeIdentityId: episodeId,
    slotKey: "1080p",
    monitored: true,
  });
  await db
    .updateTable("episode_representations")
    .set({ status: "filled" })
    .where("id", "=", repId)
    .execute();
  const file = await asset(path.join(tmp, randomUUID().slice(0, 8)), "s01e01.mkv", "episode-bytes");
  await db
    .insertInto("episode_file_mappings")
    .values({ episode_identity_id: episodeId, file_asset_id: file.id })
    .execute();
  await reps.attachFile(repId, file.id);
  return { seriesId, episodeId, title, paths: [file.filePath] };
}

const review = async (kind: "movies" | "series", id: string) => {
  const response = await app.inject({
    url: `/api/v1/${kind}/${id}/deletion-review`,
    headers: { cookie },
  });
  expect(response.statusCode, response.body).toBe(200);
  return libraryDeletionReviewSchema.parse(response.json());
};
const confirm = (
  kind: "movies" | "series",
  id: string,
  current: Awaited<ReturnType<typeof review>>,
  mode: string,
  extra: Record<string, unknown> = {}
) =>
  app.inject({
    method: "POST",
    url: `/api/v1/${kind}/${id}/deletion`,
    headers: { cookie },
    payload: {
      version: 1,
      mode,
      expectedRevision: current.revision,
      reviewToken: current.reviewToken,
      ...extra,
    },
  });
const tombstones = (ref: string) =>
  dbCtx.handle.db
    .selectFrom("deletion_tombstones")
    .select("id")
    .where("resource_ref", "=", ref)
    .execute();

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-libdel-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await runtime.mode.setObserve(false);
}, 120_000);
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("explicit library deletion intents", () => {
  it("reviews counts and modes without exposing paths or changing anything", async () => {
    await setMode("normal");
    const { movieId, paths } = await seedMovie();
    const current = await review("movies", movieId);
    expect(current).toMatchObject({
      kind: "movie",
      monitored: true,
      files: { count: 2, totalBytes: "hd-bytes".length + "uhd-bytes-longer".length },
      runtime: { canMutate: true, filesPlanOnly: false, reason: null },
      recycleRetentionDays: 14,
    });
    expect(current.modes.map((m) => [m.mode, m.available, m.requiresTypedTitle])).toEqual([
      ["files_keep_monitoring", true, false],
      ["files_unmonitor", true, false],
      ["remove_keep_files", true, true],
      ["remove_delete_files", true, true],
    ]);
    expect(JSON.stringify(current)).not.toContain(tmp);
    expect(paths.every(existsSync)).toBe(true);
  });

  it("recycles files but keeps the movie monitored and wanted, without a tombstone", async () => {
    await setMode("normal");
    const { movieId, paths } = await seedMovie();
    const response = await confirm(
      "movies",
      movieId,
      await review("movies", movieId),
      "files_keep_monitoring"
    );
    expect(response.statusCode, response.body).toBe(200);
    expect(libraryDeletionResultSchema.parse(response.json())).toEqual({
      version: 1,
      mode: "files_keep_monitoring",
      status: "removed",
      filesRecycled: 2,
      filesStillOnDisk: 0,
      filesPreservedShared: 0,
      entryRemoved: false,
      monitored: true,
      tombstoneRecorded: false,
    });
    expect(paths.some(existsSync)).toBe(false);
    const db = dbCtx.handle.db;
    const reps = await db
      .selectFrom("movie_representations")
      .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
      .select(["movie_representations.status", "movie_representations.monitored"])
      .where("movie_editions.movie_identity_id", "=", movieId)
      .execute();
    expect(reps.length).toBeGreaterThan(0);
    expect(reps.every((rep) => rep.monitored === 1 && rep.status !== "filled")).toBe(true);
    expect(await tombstones(`movie:${movieId}`)).toHaveLength(0);
    expect((await review("movies", movieId)).files.count).toBe(0);
  });

  it("recycles files and stops monitoring when asked", async () => {
    await setMode("normal");
    const { movieId } = await seedMovie();
    const response = await confirm(
      "movies",
      movieId,
      await review("movies", movieId),
      "files_unmonitor"
    );
    expect(response.json()).toMatchObject({
      status: "removed",
      monitored: false,
      entryRemoved: false,
    });
  });

  it("removes the entry only with the typed title, recycling representation-only files", async () => {
    await setMode("normal");
    const { movieId, title, paths } = await seedMovie();
    const current = await review("movies", movieId);
    expect((await confirm("movies", movieId, current, "remove_delete_files")).statusCode).toBe(409);
    expect(
      (await confirm("movies", movieId, current, "remove_delete_files", { confirmationTitle: "x" }))
        .statusCode
    ).toBe(409);
    expect(paths.every(existsSync)).toBe(true);
    const response = await confirm("movies", movieId, current, "remove_delete_files", {
      confirmationTitle: title,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "removed",
      filesRecycled: 2,
      entryRemoved: true,
      monitored: null,
      tombstoneRecorded: true,
    });
    expect(paths.some(existsSync)).toBe(false);
    expect(
      await dbCtx.handle.db
        .selectFrom("movies")
        .select("identity_id")
        .where("identity_id", "=", movieId)
        .execute()
    ).toHaveLength(0);
  });

  it("removes the entry but keeps every file on disk", async () => {
    await setMode("normal");
    const { movieId, title, paths } = await seedMovie();
    const response = await confirm(
      "movies",
      movieId,
      await review("movies", movieId),
      "remove_keep_files",
      {
        confirmationTitle: title,
      }
    );
    expect(response.json()).toMatchObject({
      entryRemoved: true,
      filesRecycled: 0,
      tombstoneRecorded: true,
    });
    expect(paths.every(existsSync)).toBe(true);
  });

  it("plans only in Safe Mode and refuses everything in Observe", async () => {
    const { movieId, paths } = await seedMovie();
    await setMode("safe");
    const safe = await review("movies", movieId);
    expect(safe.runtime).toMatchObject({ canMutate: true, filesPlanOnly: true });
    const planned = await confirm("movies", movieId, safe, "files_keep_monitoring");
    expect(planned.json()).toMatchObject({
      status: "plan_only",
      filesRecycled: 0,
      filesStillOnDisk: 2,
    });
    expect(paths.every(existsSync)).toBe(true);
    await setMode("normal");
    await runtime.mode.setObserve(true);
    try {
      const observed = await review("movies", movieId);
      expect(observed.runtime.canMutate).toBe(false);
      expect((await confirm("movies", movieId, observed, "files_keep_monitoring")).statusCode).toBe(
        503
      );
      expect(paths.every(existsSync)).toBe(true);
    } finally {
      await runtime.mode.setObserve(false);
    }
  });

  it("refuses a stale review after the files changed", async () => {
    await setMode("normal");
    const { movieId, paths } = await seedMovie();
    const current = await review("movies", movieId);
    await dbCtx.handle.db
      .updateTable("file_assets")
      .set({ missing_since: nowIso() })
      .where("path", "=", paths[0]!)
      .execute();
    expect((await confirm("movies", movieId, current, "files_keep_monitoring")).statusCode).toBe(
      409
    );
    expect(existsSync(paths[1]!)).toBe(true);
  });

  it("recycles series episode files while keeping the series monitored", async () => {
    await setMode("normal");
    const { seriesId, paths } = await seedSeries();
    const current = await review("series", seriesId);
    expect(current.files.count).toBe(1);
    const response = await confirm("series", seriesId, current, "files_keep_monitoring");
    expect(response.json()).toMatchObject({ status: "removed", filesRecycled: 1, monitored: true });
    expect(existsSync(paths[0]!)).toBe(false);
    expect(
      await dbCtx.handle.db
        .selectFrom("episode_file_mappings")
        .innerJoin("episodes", "episodes.identity_id", "episode_file_mappings.episode_identity_id")
        .select("episode_file_mappings.file_asset_id")
        .where("episodes.series_identity_id", "=", seriesId)
        .execute()
    ).toHaveLength(0);
  });

  it("refuses to recycle a file that another movie also uses, for every file mode", async () => {
    await setMode("normal");
    const first = await seedMovie();
    const second = await seedMovie();
    const db = dbCtx.handle.db;
    const shared = await db
      .selectFrom("movie_representation_files as rf")
      .innerJoin("movie_representations as r", "r.id", "rf.representation_id")
      .innerJoin("movie_editions as e", "e.id", "r.edition_id")
      .select("rf.file_asset_id")
      .where("e.movie_identity_id", "=", first.movieId)
      .executeTakeFirstOrThrow();
    const otherEdition = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", second.movieId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("movie_edition_files")
      .values({ edition_id: otherEdition.id, file_asset_id: shared.file_asset_id })
      .execute();
    const before = await db
      .selectFrom("movie_edition_files")
      .selectAll()
      .orderBy("file_asset_id")
      .execute();
    for (const mode of ["files_keep_monitoring", "remove_delete_files"]) {
      const response = await confirm(
        "movies",
        first.movieId,
        await review("movies", first.movieId),
        mode,
        {
          confirmationTitle: first.title,
        }
      );
      expect(response.json()).toMatchObject({
        status: "reconciliation_required",
        filesRecycled: 0,
        entryRemoved: false,
      });
    }
    expect(first.paths.every(existsSync)).toBe(true);
    expect(
      await db.selectFrom("movie_edition_files").selectAll().orderBy("file_asset_id").execute()
    ).toEqual(before);
    expect(await tombstones(`movie:${first.movieId}`)).toHaveLength(0);
  });

  it("re-checks authorization at execution time, after the review passed", async () => {
    await setMode("normal");
    const { movieId, title, paths } = await seedMovie();
    const current = await review("movies", movieId);
    const original = runtime.authorizeDatabaseMutation.bind(runtime);
    let calls = 0;
    // The confirm-time review still passes; Observe "arrives" before the command executes.
    runtime.authorizeDatabaseMutation = (async (connection, operation) =>
      ++calls <= 1
        ? original(connection, operation)
        : null) as typeof runtime.authorizeDatabaseMutation;
    try {
      const response = await confirm("movies", movieId, current, "remove_keep_files", {
        confirmationTitle: title,
      });
      expect(response.statusCode).toBe(503);
    } finally {
      runtime.authorizeDatabaseMutation = original;
    }
    expect(
      await dbCtx.handle.db
        .selectFrom("movies")
        .select("identity_id")
        .where("identity_id", "=", movieId)
        .execute()
    ).toHaveLength(1);
    expect(paths.every(existsSync)).toBe(true);
    expect(await tombstones(`movie:${movieId}`)).toHaveLength(0);
  });

  it("answers unknown entries with 404", async () => {
    const response = await app.inject({
      url: `/api/v1/movies/${randomUUID()}/deletion-review`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(404);
  });
});
