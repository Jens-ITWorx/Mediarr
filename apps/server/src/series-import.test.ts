import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { SeriesRepository } from "@mediarr/domain";
import { JobDeferredError, type JobContext } from "@mediarr/jobs";
import { buildApp } from "./app.js";
import { JOB_EFFECTS } from "./effects/jobEffects.js";
import {
  episodeOfFile,
  guessSeriesFromFolder,
  normaliseImportFolder,
  runSeriesFolderImport,
  SERIES_IMPORT_EPISODE_WAIT_MS,
  SeriesImportError,
} from "./services/seriesImport.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let library: string;
let cookie: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-series-import-"));
  library = path.join(tmp, "series");
  mkdirSync(library);
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, {
    dataDir: tmp,
    libraryRoots: { movie: path.join(tmp, "movies"), series: library },
    importRoots: [],
  });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const friends = {
  tmdbId: "1668",
  title: "Friends",
  originalTitle: null,
  year: 1994,
  date: "1994-09-22",
  overview: "Six young people from New York City navigate life and love.",
  posterUrl: null,
  backdropUrl: null,
  voteAverage: null,
  popularity: null,
  language: "en",
};

const SHOW = "Friends (1994)";
const media = (name: string) => path.join(library, SHOW, "Season 01", name);

async function seedShow() {
  mkdirSync(path.join(library, SHOW, "Season 01"), { recursive: true });
  writeFileSync(media("Friends.S01E01.1080p.mkv"), "pilot bytes that must never change");
  writeFileSync(media("Friends.S01E02.1080p.mkv"), "second episode bytes");
  writeFileSync(media("Friends.S01E03E04.1080p.mkv"), "a double episode");
  writeFileSync(media("sample.mkv"), "junk");
  const rootId = randomUUID();
  const profileId = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("root_folders")
    .values({ id: rootId, domain: "series", path: library, label: "Series", created_at: now })
    .execute();
  await dbCtx.handle.db
    .insertInto("representation_profiles")
    .values({
      id: profileId,
      name: "Series HD",
      domain: "series",
      slots: JSON.stringify([
        {
          key: "1080p",
          label: "1080p",
          qualityProfileId: null,
          rootFolderId: rootId,
          clientTag: null,
          required: true,
        },
      ]),
      is_default: 0,
      created_at: now,
      updated_at: now,
    })
    .execute();
  return { profileId, updatedAt: now };
}

async function seedEpisodes(seriesId: string) {
  const repo = new SeriesRepository(dbCtx.handle.db);
  await repo.addSeason(seriesId, 1);
  for (const episodeNumber of [1, 2, 3, 4])
    await repo.addEpisode(seriesId, {
      seasonNumber: 1,
      episodeNumber,
      title: `Episode ${episodeNumber}`,
    });
}

async function waitForJob(id: string) {
  let body: Record<string, unknown> = {};
  await vi.waitFor(
    async () => {
      const response = await app.inject({
        method: "GET",
        url: `/api/v1/recovery/video/series-import/jobs/${id}`,
        headers: { cookie },
      });
      expect(response.statusCode, response.body).toBe(200);
      body = response.json();
      expect(body.status, String(body.error)).toBe("succeeded");
    },
    { timeout: 15000, interval: 50 }
  );
  return body as { report: Record<string, unknown> & { files: Record<string, unknown>[] } };
}

async function addFriends(profile: { profileId: string; updatedAt: string }) {
  const add = await app.inject({
    method: "POST",
    url: "/api/v1/recovery/video/series-import/add",
    headers: { cookie },
    payload: {
      rootId: "library:series",
      folder: SHOW,
      slotKey: "1080p",
      series: {
        title: "Friends",
        year: 1994,
        tmdbId: "1668",
        monitored: true,
        monitorMode: "none",
        representationProfileId: profile.profileId,
        expectedRepresentationProfileUpdatedAt: profile.updatedAt,
      },
    },
  });
  expect(add.statusCode, add.body).toBe(202);
  return add.json<{ series: { id: string; existed: boolean }; previewJobId: string }>();
}

/** Keep this test offline: only the import job runs once the engine starts. */
async function holdOtherJobs() {
  await dbCtx.handle.db
    .updateTable("jobs")
    .set({ status: "cancelled", finished_at: nowIso() })
    .where("type", "!=", "library.import-series-folder")
    .where("status", "in", ["queued", "running"])
    .execute();
}

function fakeCtx(jobId: string, payload: unknown): JobContext {
  return {
    jobId,
    correlationId: randomUUID(),
    payload,
    signal: new AbortController().signal,
    setProgress: async () => undefined,
    setPhase: async () => undefined,
    enqueueChild: async () => randomUUID(),
  };
}

describe("series import: read a show folder's name", () => {
  it.each([
    ["Friends (1994)", "Friends", 1994, null, null],
    ["The.Office.US", "The Office US", null, null, null],
    ["Doctor Who (2005) {tvdb-78804}", "Doctor Who", 2005, null, "78804"],
    ["Severance (2022) [tmdbid-95396]", "Severance", 2022, "95396", null],
    ["Series/Dark (2017) [tvdbid-334824]", "Dark", 2017, null, "334824"],
  ])("%s", (folder, title, year, tmdbId, tvdbId) => {
    expect(guessSeriesFromFolder(folder)).toMatchObject({ title, year, tmdbId, tvdbId });
  });

  it("reads an IMDb id in the folder name", () => {
    expect(guessSeriesFromFolder("Friends (1994) tt0108778").imdbId).toBe("tt0108778");
  });

  it("maps a file to exactly one episode or says why not", () => {
    expect(episodeOfFile("Season 01/Friends.S01E01.1080p.mkv")).toEqual({
      ok: true,
      season: 1,
      episode: 1,
    });
    expect(episodeOfFile("Season 02/Friends - 1x07 - Title.mkv")).toMatchObject({ season: 1 });
    expect(episodeOfFile("Season 01/Friends.S01E03E04.mkv")).toMatchObject({
      ok: false,
      reason: "multi-episode",
    });
    expect(episodeOfFile("Season 01/sample.mkv")).toMatchObject({
      ok: false,
      reason: "no-episode-number",
    });
  });

  it("keeps folders inside the root", () => {
    expect(normaliseImportFolder("Friends (1994)\\Season 01")).toBe("Friends (1994)/Season 01");
    for (const bad of ["../etc", "/abs", "C:/x", "a/../../b", ""])
      expect(() => normaliseImportFolder(bad)).toThrow(SeriesImportError);
  });
});

describe("series import: take over a show folder without NFO files", () => {
  it("adds the series, previews, and registers the matched episodes in place", async () => {
    expect(JOB_EFFECTS["library.import-series-folder"]).toBe("DB_MUTATE");
    const profile = await seedShow();
    const search = vi.spyOn(runtime.tmdb, "searchSeries").mockResolvedValue([friends]);

    const folders = await app.inject({
      method: "GET",
      url: "/api/v1/recovery/video/series-import/folders?rootId=library%3Aseries",
      headers: { cookie },
    });
    expect(folders.statusCode, folders.body).toBe(200);
    expect(folders.json()).toEqual({
      rootId: "library:series",
      truncated: false,
      folders: [
        { folder: SHOW, videoFiles: 4, registered: 0, guess: { title: "Friends", year: 1994 } },
      ],
    });
    expect(folders.body).not.toContain(library);

    const suggest = await app.inject({
      method: "GET",
      url: `/api/v1/recovery/video/series-import/suggest?${new URLSearchParams({ rootId: "library:series", folder: SHOW })}`,
      headers: { cookie },
    });
    expect(suggest.statusCode, suggest.body).toBe(200);
    expect(suggest.json()).toMatchObject({
      guess: { title: "Friends", year: 1994 },
      tagged: false,
      tmdbConfigured: true,
      matches: [{ tmdbId: "1668", title: "Friends", librarySeriesId: null }],
    });
    expect(search).toHaveBeenCalledWith("Friends", 1994);

    const added = await addFriends(profile);
    expect(added.series.existed).toBe(false);

    // While the episode sync is queued the preview waits (bounded), then says to retry.
    const payload = {
      rootId: "library:series",
      folder: SHOW,
      seriesIdentityId: added.series.id,
      slotKey: "1080p",
      mode: "preview",
    };
    const deps = {
      db: dbCtx.handle.db,
      roots: () => runtime.workbench.roots(),
      orchestrator: runtime.orchestrator,
      authorizeRegistration: (trx: typeof dbCtx.handle.db) =>
        runtime.authorizeDatabaseMutation(trx, "workbench.video.register"),
    };
    await expect(
      runSeriesFolderImport(deps, fakeCtx(added.previewJobId, payload))
    ).rejects.toBeInstanceOf(JobDeferredError);
    await expect(
      runSeriesFolderImport(
        { ...deps, now: () => Date.now() + SERIES_IMPORT_EPISODE_WAIT_MS + 1000 },
        fakeCtx(added.previewJobId, payload)
      )
    ).rejects.toThrow(/Episodes not loaded yet/);

    // The sync finished (seeded here instead of from TMDB).
    await holdOtherJobs();
    await seedEpisodes(added.series.id);
    await runtime.engine.start();

    const preview = await waitForJob(added.previewJobId);
    expect(preview.report).toMatchObject({
      mode: "preview",
      folder: SHOW,
      examined: 4,
      ready: 2,
      held: 2,
      registered: 0,
    });
    const byName = (files: Record<string, unknown>[]) =>
      Object.fromEntries(files.map((file) => [path.basename(String(file.relativePath)), file]));
    expect(byName(preview.report.files)).toMatchObject({
      "Friends.S01E01.1080p.mkv": { status: "ready", season: 1, episode: 1 },
      "Friends.S01E02.1080p.mkv": { status: "ready", season: 1, episode: 2 },
      "Friends.S01E03E04.1080p.mkv": { status: "held", reason: "multi-episode" },
      "sample.mkv": { status: "held", reason: "no-episode-number" },
    });
    expect(JSON.stringify(preview.report)).not.toContain(library);

    // E02 changes between preview and apply: it is refused, E01 is registered.
    writeFileSync(media("Friends.S01E02.1080p.mkv"), "second episode bytes, re-encoded");
    const apply = async (previewReportId: string) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/recovery/video/series-import/apply",
        headers: { cookie },
        payload: { previewReportId },
      });
      expect(response.statusCode, response.body).toBe(202);
      return waitForJob(response.json<{ applyJobId: string }>().applyJobId);
    };
    const first = await apply(added.previewJobId);
    expect(first.report).toMatchObject({
      mode: "apply",
      registered: 1,
      alreadyRegistered: 0,
      refused: 1,
      mediaBytesMutated: false,
    });
    expect(byName(first.report.files)).toMatchObject({
      "Friends.S01E01.1080p.mkv": { outcome: "registered" },
      "Friends.S01E02.1080p.mkv": { outcome: "changed" },
    });
    const assets = () =>
      dbCtx.handle.db
        .selectFrom("file_assets")
        .innerJoin("episode_file_mappings", "episode_file_mappings.file_asset_id", "file_assets.id")
        .innerJoin("episodes", "episodes.identity_id", "episode_file_mappings.episode_identity_id")
        .select(["file_assets.path", "episodes.episode_number"])
        .orderBy("episodes.episode_number")
        .execute();
    expect(await assets()).toEqual([
      { path: media("Friends.S01E01.1080p.mkv"), episode_number: 1 },
    ]);
    expect(readFileSync(media("Friends.S01E01.1080p.mkv"), "utf8")).toBe(
      "pilot bytes that must never change"
    );

    // Applying the same report again changes nothing.
    const again = await apply(added.previewJobId);
    expect(again.report).toMatchObject({ registered: 0, alreadyRegistered: 1, refused: 1 });
    expect(await assets()).toHaveLength(1);

    // A fresh preview sees E01 as registered and approves the changed E02.
    const repreview = await app.inject({
      method: "POST",
      url: "/api/v1/recovery/video/series-import/preview",
      headers: { cookie },
      payload: {
        rootId: "library:series",
        folder: SHOW,
        seriesIdentityId: added.series.id,
        slotKey: "1080p",
      },
    });
    expect(repreview.statusCode, repreview.body).toBe(202);
    const second = await waitForJob(repreview.json<{ previewJobId: string }>().previewJobId);
    expect(second.report).toMatchObject({ ready: 1, registered: 1, held: 2 });
    const secondApply = await apply(repreview.json<{ previewJobId: string }>().previewJobId);
    expect(secondApply.report).toMatchObject({ registered: 1, refused: 0 });
    expect(await assets()).toEqual([
      { path: media("Friends.S01E01.1080p.mkv"), episode_number: 1 },
      { path: media("Friends.S01E02.1080p.mkv"), episode_number: 2 },
    ]);
    expect(readFileSync(media("Friends.S01E02.1080p.mkv"), "utf8")).toBe(
      "second episode bytes, re-encoded"
    );
    const published = await dbCtx.handle.db
      .selectFrom("events")
      .select("payload")
      .where("type", "=", "representation.published")
      .execute();
    expect(published).toHaveLength(2);
    for (const event of published)
      expect(JSON.parse(event.payload)).toMatchObject({
        source: "existing-registration",
        mediaBytesMutated: false,
      });

    // The library now holds the TMDB series; the folder lists only what is still unregistered.
    const later = await app.inject({
      method: "GET",
      url: `/api/v1/recovery/video/series-import/suggest?${new URLSearchParams({ rootId: "library:series", folder: SHOW })}`,
      headers: { cookie },
    });
    expect(later.json().matches[0].librarySeriesId).toBe(added.series.id);
    const remaining = await app.inject({
      method: "GET",
      url: "/api/v1/recovery/video/series-import/folders?rootId=library%3Aseries",
      headers: { cookie },
    });
    expect(remaining.json().folders).toEqual([
      expect.objectContaining({ folder: SHOW, videoFiles: 4, registered: 2 }),
    ]);
  });

  it("refuses a folder outside the root and a version the series does not have", async () => {
    const profile = await seedShow();
    const outside = await app.inject({
      method: "GET",
      url: `/api/v1/recovery/video/series-import/suggest?${new URLSearchParams({ rootId: "library:series", folder: "../movies" })}`,
      headers: { cookie },
    });
    expect(outside.statusCode).toBe(400);
    const wrongRoot = await app.inject({
      method: "GET",
      url: "/api/v1/recovery/video/series-import/folders?rootId=library%3Amovie",
      headers: { cookie },
    });
    expect(wrongRoot.statusCode).toBe(400);
    const badSlot = await app.inject({
      method: "POST",
      url: "/api/v1/recovery/video/series-import/add",
      headers: { cookie },
      payload: {
        rootId: "library:series",
        folder: SHOW,
        slotKey: "2160p",
        series: {
          title: "Friends",
          tmdbId: "1668",
          representationProfileId: profile.profileId,
          expectedRepresentationProfileUpdatedAt: profile.updatedAt,
        },
      },
    });
    expect(badSlot.statusCode, badSlot.body).toBe(400);
    expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toHaveLength(
      0
    );
  });
});
