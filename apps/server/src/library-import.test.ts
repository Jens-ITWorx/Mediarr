import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { guessMovieFromPath } from "./services/libraryImport.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let library: string;
let cookie: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-library-import-"));
  library = path.join(tmp, "movies");
  mkdirSync(library);
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, {
    dataDir: tmp,
    libraryRoots: { movie: library, series: path.join(tmp, "series") },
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
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function seedFolder(directoryName: string, mediaName: string) {
  const directory = path.join(library, directoryName);
  mkdirSync(directory);
  writeFileSync(path.join(directory, mediaName), "movie bytes that must never change");
  const rootId = randomUUID();
  const profileId = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("root_folders")
    .values({ id: rootId, domain: "movie", path: library, label: "Movies", created_at: now })
    .execute();
  await dbCtx.handle.db
    .insertInto("representation_profiles")
    .values({
      id: profileId,
      name: "Movie HD",
      domain: "movie",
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
  const scan = await app.inject({
    method: "GET",
    url: "/api/v1/recovery/video/scan?rootId=library%3Amovie&limit=10",
    headers: { cookie },
  });
  expect(scan.statusCode, scan.body).toBe(200);
  const relativePath = `${directoryName}/${mediaName}`;
  const candidate = scan
    .json<{ candidates: Array<{ id: string; relativePath: string }> }>()
    .candidates.find((entry) => entry.relativePath === relativePath)!;
  expect(candidate).toBeDefined();
  return {
    rootId: "library:movie",
    relativePath,
    candidateId: candidate.id,
    representationProfileId: profileId,
    slotKey: "1080p",
  };
}

const alien = {
  tmdbId: "348",
  title: "Alien",
  originalTitle: null,
  year: 1979,
  date: "1979-05-25",
  overview: "In deep space, the crew of the commercial starship Nostromo is awakened.",
  posterUrl: null,
  backdropUrl: null,
  voteAverage: null,
  popularity: null,
  language: "en",
};

function fakeTmdb() {
  const search = vi.spyOn(runtime.tmdb, "searchMovies").mockResolvedValue([alien]);
  const lookup = vi.spyOn(runtime.tmdb, "lookupExternal").mockResolvedValue([alien]);
  vi.spyOn(runtime.tmdb, "collectionMovieIdentity").mockResolvedValue({
    imdbId: "tt0078748",
    complete: true,
  });
  return { search, lookup };
}

describe("library import: guess a movie from its folder", () => {
  it.each([
    ["Alien (1979)/Alien.1979.1080p.mkv", "Alien", 1979, null],
    ["The.Matrix.1999.1080p.BluRay.x264-GROUP/movie.mkv", "The Matrix", 1999, null],
    ["Blade Runner (1982) {tmdb-78}/br.mkv", "Blade Runner", 1982, "78"],
    ["Heat (1995) [tmdbid-949]/heat.mkv", "Heat", 1995, "949"],
    ["Loose File (2001).mkv", "Loose File", 2001, null],
  ])("%s", (relativePath, title, year, tmdbId) => {
    const guess = guessMovieFromPath(relativePath);
    expect(guess).toMatchObject({ title, year, tmdbId });
  });

  it("reads an IMDb id in the folder name", () => {
    expect(guessMovieFromPath("Alien (1979) tt0078748/a.mkv").imdbId).toBe("tt0078748");
  });
});

describe("library import: add a movie folder without an NFO", () => {
  it("suggests TMDB matches for the folder and imports the confirmed one in place", async () => {
    const tmdb = fakeTmdb();
    const selection = await seedFolder("Alien (1979)", "Alien.1979.1080p.mkv");

    const suggest = await app.inject({
      method: "GET",
      url: `/api/v1/recovery/video/reconstruct/suggest?${new URLSearchParams({ rootId: selection.rootId, relativePath: selection.relativePath })}`,
      headers: { cookie },
    });
    expect(suggest.statusCode, suggest.body).toBe(200);
    expect(suggest.json()).toMatchObject({
      guess: { title: "Alien", year: 1979 },
      tagged: false,
      tmdbConfigured: true,
      matches: [{ tmdbId: "348", title: "Alien", year: 1979, libraryMovieId: null }],
    });
    expect(tmdb.search).toHaveBeenCalledWith("Alien", 1979);

    // Without a choice the folder still needs an NFO.
    const noChoice = await app.inject({
      method: "POST",
      url: "/api/v1/recovery/video/reconstruct/preview",
      headers: { cookie },
      payload: selection,
    });
    expect(noChoice.statusCode).toBe(409);
    expect(noChoice.json().message).toMatch(/NFO/);

    const chosen = { ...selection, tmdbId: "348" };
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/recovery/video/reconstruct/preview",
      headers: { cookie },
      payload: chosen,
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const reviewed = preview.json<{
      previewToken: string;
      identity: unknown;
      nfoSha256: unknown;
      source: { nfoRelativePath: unknown };
    }>();
    expect(reviewed.identity).toEqual({
      title: "Alien",
      year: 1979,
      aliases: [
        { provider: "imdb", namespace: "movie", value: "tt0078748" },
        { provider: "tmdb", namespace: "movie", value: "348" },
      ],
    });
    expect(reviewed.nfoSha256).toBeNull();
    expect(reviewed.source.nfoRelativePath).toBeNull();

    const apply = await app.inject({
      method: "POST",
      url: "/api/v1/recovery/video/reconstruct/apply",
      headers: { cookie },
      payload: { ...chosen, previewToken: reviewed.previewToken },
    });
    expect(apply.statusCode, apply.body).toBe(200);
    expect(apply.json().status).toBe("reconstructed");

    const movie = await dbCtx.handle.db
      .selectFrom("movies")
      .select(["identity_id", "title", "year", "minimum_availability"])
      .executeTakeFirstOrThrow();
    expect(movie).toMatchObject({
      title: "Alien",
      year: 1979,
      minimum_availability: "legacy_status",
    });
    const file = await dbCtx.handle.db
      .selectFrom("file_assets")
      .select("path")
      .executeTakeFirstOrThrow();
    expect(file.path).toBe(path.join(library, "Alien (1979)", "Alien.1979.1080p.mkv"));
    const event = await dbCtx.handle.db
      .selectFrom("events")
      .select("payload")
      .where("type", "=", "recovery.movie.reconstructed")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(event.payload)).toMatchObject({ identitySource: "tmdb", nfoEvidence: null });

    // Applying the same review again is recognised, not duplicated.
    const again = await app.inject({
      method: "POST",
      url: "/api/v1/recovery/video/reconstruct/apply",
      headers: { cookie },
      payload: { ...chosen, previewToken: reviewed.previewToken },
    });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().status).toBe("already-reconstructed");

    // The library now owns that TMDB id, so a later suggestion points at the movie instead.
    const later = await app.inject({
      method: "GET",
      url: `/api/v1/recovery/video/reconstruct/suggest?${new URLSearchParams({ rootId: selection.rootId, relativePath: selection.relativePath })}`,
      headers: { cookie },
    });
    expect(later.json().matches[0].libraryMovieId).toBe(movie.identity_id);
  });

  it("takes an explicit TMDB tag in the folder name as the answer", async () => {
    const tmdb = fakeTmdb();
    const selection = await seedFolder("Alien (1979) {tmdb-348}", "a.mkv");
    const suggest = await app.inject({
      method: "GET",
      url: `/api/v1/recovery/video/reconstruct/suggest?${new URLSearchParams({ rootId: selection.rootId, relativePath: selection.relativePath })}`,
      headers: { cookie },
    });
    expect(suggest.json()).toMatchObject({ tagged: true, matches: [{ tmdbId: "348" }] });
    expect(tmdb.lookup).toHaveBeenCalledWith(
      { provider: "tmdb", id: "348", kind: "movie" },
      "movie"
    );
    expect(tmdb.search).not.toHaveBeenCalled();
  });

  it("refuses a TMDB movie that is already in the library", async () => {
    fakeTmdb();
    const first = await seedFolder("Alien (1979)", "a.mkv");
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/recovery/video/reconstruct/preview",
      headers: { cookie },
      payload: { ...first, tmdbId: "348" },
    });
    await app.inject({
      method: "POST",
      url: "/api/v1/recovery/video/reconstruct/apply",
      headers: { cookie },
      payload: { ...first, tmdbId: "348", previewToken: preview.json().previewToken },
    });
    const dir = path.join(library, "Alien copy");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "b.mkv"), "a different copy");
    const scan = await app.inject({
      method: "GET",
      url: "/api/v1/recovery/video/scan?rootId=library%3Amovie&limit=10",
      headers: { cookie },
    });
    const second = scan
      .json<{ candidates: Array<{ id: string; relativePath: string }> }>()
      .candidates.find((c) => c.relativePath === "Alien copy/b.mkv")!;
    const refused = await app.inject({
      method: "POST",
      url: "/api/v1/recovery/video/reconstruct/preview",
      headers: { cookie },
      payload: {
        ...first,
        relativePath: second.relativePath,
        candidateId: second.id,
        tmdbId: "348",
      },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toMatch(/already in the library/);
  });
});
