import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { CredentialMissingError, MetadataNoMatchError } from "@mediarr/metadata";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { ensureDefaultRepresentations } from "./services/representations.js";
import { SeriesRepository } from "@mediarr/domain";

let context: TestDbContext;
let app: FastifyInstance;
let runtime: Runtime;
let dataDir: string;
let key: string;
let uhdKey: string;
const catalog = {
  tmdbId: "95396",
  title: "Fresh catalog fixture",
  year: 2022,
  status: "Returning Series",
  inProduction: true,
  type: "Scripted",
  seasons: [
    { seasonNumber: 0, name: "Specials", episodeCount: 1, airDate: null },
    { seasonNumber: 1, name: "Season 1", episodeCount: 9, airDate: "2022-01-01" },
    { seasonNumber: 2, name: "Season 2", episodeCount: 10, airDate: "2025-01-01" },
  ],
};
beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mediarr-compat-catalog-"));
  context = await createSqliteTestDb();
  runtime = createRuntime(context.handle.db, { dataDir });
  app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dataDir,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: context.handle,
    runtime,
    webDistDir: path.join(dataDir, "no-dist"),
  });
  await app.ready();
  await ensureDefaultPolicies(context.handle.db);
  await ensureDefaultRepresentations(context.handle.db, runtime.libraryRoots);
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "fixture", password: "disposable-catalog-fixture-password" },
  });
  const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const token = await app.inject({
    method: "POST",
    url: "/api/v1/tokens",
    headers: { cookie },
    payload: { name: "catalog", scopes: ["compat:sonarr"] },
  });
  expect(token.statusCode).toBe(201);
  key = token.json().token;
  const uhd = await app.inject({
    method: "POST",
    url: "/api/v1/tokens",
    headers: { cookie },
    payload: { name: "catalog-uhd", scopes: ["compat:sonarr-4k"] },
  });
  expect(uhd.statusCode).toBe(201);
  uhdKey = uhd.json().token;
});

describe("Sonarr per-episode monitoring cannot override native authority or a sibling", () => {
  it("preserves native Episode OFF, and scopes a later unmonitor to the requesting persona", async () => {
    const inject = (
      persona: "sonarr" | "sonarr-4k",
      method: "POST" | "PUT" | "GET",
      route: string,
      payload?: Record<string, unknown>
    ) =>
      app.inject({
        method,
        url: `/compat/${persona}/api/v3/${route}`,
        headers: { "x-api-key": persona === "sonarr" ? key : uhdKey },
        ...(payload === undefined ? {} : { payload }),
      });
    const created = await inject("sonarr", "POST", "series", {
      title: "Episode scope fixture",
      tvdbId: 81189,
      monitored: true,
      seasons: [{ seasonNumber: 1, monitored: true }],
    });
    expect(created.statusCode).toBe(201);
    const owner = await context.handle.db
      .selectFrom("series")
      .select("identity_id")
      .where("title", "=", "Episode scope fixture")
      .executeTakeFirstOrThrow();
    const series = new SeriesRepository(context.handle.db);
    const episode = await series.addEpisode(owner.identity_id, {
      seasonNumber: 1,
      episodeNumber: 1,
      monitored: true,
      airDate: "2020-01-01",
    });
    for (const persona of ["sonarr", "sonarr-4k"] as const)
      expect(
        (
          await inject(persona, "PUT", "series", {
            id: created.json().id,
            monitored: true,
            seasons: [{ seasonNumber: 1, monitored: true }],
          })
        ).statusCode
      ).toBe(200);
    const listed = await inject("sonarr-4k", "GET", `episode?seriesId=${created.json().id}`);
    const episodeId = listed.json()[0].id as number;
    await series.setEpisodeMonitored(episode, false);
    expect(
      (
        await inject("sonarr-4k", "PUT", "episode/monitor", {
          episodeIds: [episodeId],
          monitored: true,
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await context.handle.db
          .selectFrom("episodes")
          .select("monitored")
          .where("identity_id", "=", episode)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(0);
    expect(
      (await inject("sonarr-4k", "GET", `episode?seriesId=${created.json().id}`)).json()[0]
        .monitored
    ).toBe(false);
    await series.setEpisodeMonitored(episode, true);
    expect(
      (
        await inject("sonarr-4k", "PUT", "episode/monitor", {
          episodeIds: [episodeId],
          monitored: false,
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await context.handle.db
          .selectFrom("episodes")
          .select("monitored")
          .where("identity_id", "=", episode)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(1);
    expect(
      (await inject("sonarr", "GET", `episode?seriesId=${created.json().id}`)).json()[0].monitored
    ).toBe(true);
    expect(
      (await inject("sonarr-4k", "GET", `episode?seriesId=${created.json().id}`)).json()[0]
        .monitored
    ).toBe(false);
    await runtime.mode.setObserve(true);
    expect(
      (
        await inject("sonarr-4k", "PUT", "episode/monitor", {
          episodeIds: [episodeId],
          monitored: true,
        })
      ).statusCode
    ).toBe(503);
    expect(
      (
        await context.handle.db
          .selectFrom("episode_representations")
          .select("monitored")
          .where("episode_identity_id", "=", episode)
          .where("slot_key", "=", "2160p")
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(0);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await runtime.mode.setObserve(false);
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await context.cleanup();
  rmSync(dataDir, { recursive: true, force: true });
});
const lookup = (term = "tvdb:371980") =>
  app.inject({
    method: "GET",
    url: `/compat/sonarr/api/v3/series/lookup?term=${encodeURIComponent(term)}`,
    headers: { "x-api-key": key },
  });

describe("new-title Sonarr lookup preserves the catalog before Seerr chooses seasons", () => {
  it("returns the complete unmonitored catalog through the governed read-only path, including Observe", async () => {
    const tables = ["series", "seasons", "grabs", "file_operations"] as const;
    const before = await Promise.all(
      tables.map((table) => context.handle.db.selectFrom(table).selectAll().execute())
    );
    const provider = vi.spyOn(runtime.tmdb, "seriesStructureByTvdb").mockResolvedValue(catalog);
    const governor = vi.spyOn(runtime.metadataGovernor, "schedule");
    await runtime.mode.setObserve(true);
    const response = await lookup();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      expect.objectContaining({
        id: 0,
        tvdbId: 371980,
        title: catalog.title,
        year: 2022,
        monitored: false,
        seasons: catalog.seasons.map((s) => ({
          seasonNumber: s.seasonNumber,
          monitored: false,
          statistics: {
            episodeFileCount: 0,
            episodeCount: s.episodeCount,
            totalEpisodeCount: s.episodeCount,
            percentOfEpisodes: 0,
          },
        })),
      }),
    ]);
    expect(provider).toHaveBeenCalledExactlyOnceWith("371980");
    expect(governor).toHaveBeenCalledWith("tmdb", "foreground", expect.any(Function));
    expect(
      await Promise.all(
        tables.map((table) => context.handle.db.selectFrom(table).selectAll().execute())
      )
    ).toEqual(before);
  });
  it("fails clearly without credentials instead of returning a lossy empty stub", async () => {
    vi.spyOn(runtime.tmdb, "seriesStructureByTvdb").mockRejectedValue(
      new CredentialMissingError("tmdb")
    );
    const response = await lookup();
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      displayMessage: { key: "successMessage.compatSeries.metadataNotConfigured" },
      details: { reasonCode: "COMPAT_SERIES_METADATA_NOT_CONFIGURED" },
    });
  });
  it("returns a specific no-match and keeps provider diagnostics private", async () => {
    const provider = vi
      .spyOn(runtime.tmdb, "seriesStructureByTvdb")
      .mockRejectedValueOnce(new MetadataNoMatchError("tmdb"))
      .mockRejectedValueOnce(new Error("private-fixture-canary"));
    expect((await lookup()).statusCode).toBe(404);
    const response = await lookup();
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("private-fixture-canary");
    expect(provider).toHaveBeenCalledTimes(2);
  });
  it("refuses an empty catalog and does not call a provider for invalid identity", async () => {
    const provider = vi
      .spyOn(runtime.tmdb, "seriesStructureByTvdb")
      .mockResolvedValue({ ...catalog, seasons: [] });
    expect((await lookup()).statusCode).toBe(503);
    expect((await lookup("tvdb:9007199254740992")).json()).toEqual([]);
    expect((await lookup("tvdb:0")).json()).toEqual([]);
    expect(provider).toHaveBeenCalledTimes(1);
  });
});
