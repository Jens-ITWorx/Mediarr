import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { titleFilePaths } from "./services/titleRefresh.js";

describe("Refresh & Scan for one movie or series", () => {
  let ctx: TestDbContext, app: Awaited<ReturnType<typeof buildApp>>, runtime: ReturnType<typeof createRuntime>, dir: string, cookie: string;
  beforeEach(async () => {
    dir = mkdtempSync(path.join(realpathSync(tmpdir()), "mediarr-title-refresh-"));
    ctx = await createSqliteTestDb();
    runtime = createRuntime(ctx.handle.db, { dataDir: dir });
    app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-dist") });
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "fixture-title-refresh-strong" } });
    expect(setup.statusCode, setup.body).toBe(200);
    cookie = `mediarr_session=${setup.cookies.find((row) => row.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(false);
  });
  afterEach(async () => {
    await app?.close(); await runtime?.stop(); await ctx?.cleanup();
    if (dir && path.basename(dir).startsWith("mediarr-title-refresh-")) rmSync(dir, { recursive: true, force: true });
  });
  const jobs = (type: string) => ctx.handle.db.selectFrom("jobs").select(["payload", "resource_ref"]).where("type", "=", type).execute();

  it("queues metadata refresh and a media re-read of the movie's present files", async () => {
    const db = ctx.handle.db;
    const movieId = await new MovieRepository(db).create({ title: "Refresh fixture", year: 2024 });
    const editionId = (await db.selectFrom("movie_editions").select("id").where("movie_identity_id", "=", movieId).executeTakeFirstOrThrow()).id;
    const present = randomUUID(), missing = randomUUID(), now = nowIso();
    for (const [id, file, gone] of [[present, "/media/movies/a.mkv", null], [missing, "/media/movies/b.mkv", now]] as const)
      await db.insertInto("file_assets").values({ id, path: file, size_bytes: 1, mtime: null, media_info: null, discovered_at: now, verified_at: null, missing_since: gone,
        created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, import_revision: null, post_processing_until: null }).execute();
    await db.insertInto("movie_edition_files").values([{ edition_id: editionId, file_asset_id: present }, { edition_id: editionId, file_asset_id: missing }]).execute();
    expect(await titleFilePaths(db, "movie", movieId)).toEqual(["/media/movies/a.mkv"]);

    const result = await app.inject({ method: "POST", url: `/api/v1/movies/${movieId}/refresh`, headers: { cookie } });
    expect(result.statusCode, result.body).toBe(202);
    expect(result.json()).toMatchObject({ episodes: "skipped", filesQueued: 1 });
    expect(["queued", "reused"]).toContain(result.json().metadata);
    expect((await jobs("library.enrich")).some((job) => job.resource_ref === `movie:${movieId}`)).toBe(true);
    expect((await jobs("media.analyze")).map((job) => JSON.parse(job.payload))).toContainEqual({ paths: ["/media/movies/a.mkv"] });
  });

  it("also refreshes a series' episode list from its TMDB id", async () => {
    const db = ctx.handle.db;
    const seriesId = await new SeriesRepository(db).create({ title: "Series fixture", year: 2020 });
    await db.insertInto("external_aliases").values({ id: randomUUID(), identity_id: seriesId, provider: "tmdb", namespace: "series", value: "1234", confidence: 1, verified_at: null, created_at: nowIso() }).execute();
    const result = await app.inject({ method: "POST", url: `/api/v1/series/${seriesId}/refresh`, headers: { cookie } });
    expect(result.statusCode, result.body).toBe(202);
    expect(result.json()).toMatchObject({ filesQueued: 0 });
    expect(["queued", "reused"]).toContain(result.json().episodes);
    expect((await jobs("series.sync-episodes")).map((job) => JSON.parse(job.payload))).toContainEqual({ seriesId, tmdbId: "1234" });
  });

  it("refuses unknown titles, non-administrators and Observe", async () => {
    expect((await app.inject({ method: "POST", url: `/api/v1/movies/${randomUUID()}/refresh`, headers: { cookie } })).statusCode).toBe(404);
    const movieId = await new MovieRepository(ctx.handle.db).create({ title: "Observe fixture", year: 2024 });
    expect([401, 403]).toContain((await app.inject({ method: "POST", url: `/api/v1/movies/${movieId}/refresh` })).statusCode);
    await runtime.mode.setObserve(true);
    expect((await app.inject({ method: "POST", url: `/api/v1/movies/${movieId}/refresh`, headers: { cookie } })).statusCode).toBe(503);
    expect(await jobs("library.enrich")).toEqual([]);
  });
});
