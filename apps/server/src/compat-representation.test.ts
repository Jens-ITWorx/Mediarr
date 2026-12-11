import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultRepresentations } from "./services/representations.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { RuntimeModeService } from "./services/operations.js";
import {
  IdentityRepository,
  SeriesRepository,
  EpisodeRepresentationRepository,
  RepresentationProfileRepository,
} from "@mediarr/domain";

/**
 * M20 acceptance — Servarr Compatibility Gateway HD/UHD personas mapped to representation
 * profiles. Verifies: correct slot per persona, independent monitoring, coexistence, and NO
 * cross-slot deletion when both are requested.
 */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const keys = {} as { radarr: string; radarr4k: string; sonarr: string; sonarr4k: string };

async function issue(scope: string, name: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/tokens",
    headers: { cookie },
    payload: { name, scopes: [scope] },
  });
  expect(res.statusCode).toBe(201);
  return res.json().token as string;
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-m20-"));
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
  await ensureDefaultPolicies(dbCtx.handle.db);
  await ensureDefaultRepresentations(dbCtx.handle.db, runtime.libraryRoots);
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  keys.radarr = await issue("compat:radarr", "seerr-radarr");
  keys.radarr4k = await issue("compat:radarr-4k", "seerr-radarr-4k");
  keys.sonarr = await issue("compat:sonarr", "seerr-sonarr");
  keys.sonarr4k = await issue("compat:sonarr-4k", "seerr-sonarr-4k");
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function repRows(movieTitle: string) {
  const db = dbCtx.handle.db;
  const movie = await db
    .selectFrom("movies")
    .select("identity_id")
    .where("title", "=", movieTitle)
    .executeTakeFirstOrThrow();
  const edition = await db
    .selectFrom("movie_editions")
    .select("id")
    .where("movie_identity_id", "=", movie.identity_id)
    .executeTakeFirstOrThrow();
  return db
    .selectFrom("movie_representations")
    .selectAll()
    .where("edition_id", "=", edition.id)
    .execute();
}

async function addMovie(key: string, tmdbId: number, title: string) {
  return app.inject({
    method: "POST",
    url: `/compat/radarr${key === keys.radarr4k ? "-4k" : ""}/api/v3/movie`,
    headers: { "x-api-key": key },
    payload: { title, year: 2021, tmdbId },
  });
}

describe("M20 — persona representation binding", () => {
  it("Sonarr lookup and PUT keep empty Series HD/UHD wishes independent", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/compat/sonarr/api/v3/series",
      headers: { "x-api-key": keys.sonarr },
      payload: { title: "Future persona series", tvdbId: 875310, monitored: true },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    for (const suffix of ["/series", `/series/${id}`, "/series/lookup?term=tvdb:875310"]) {
      const response = await app.inject({
        method: "GET",
        url: `/compat/sonarr-4k/api/v3${suffix}`,
        headers: { "x-api-key": keys.sonarr4k },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json(),
        item = Array.isArray(body) ? body.find((row) => row.id === id) : body;
      expect(item?.monitored, suffix).toBe(false);
    }
    const enabled = await app.inject({
      method: "PUT",
      url: "/compat/sonarr-4k/api/v3/series",
      headers: { "x-api-key": keys.sonarr4k },
      payload: { id, monitored: true },
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().monitored).toBe(true);
    const disabled = await app.inject({
      method: "PUT",
      url: "/compat/sonarr/api/v3/series",
      headers: { "x-api-key": keys.sonarr },
      payload: { id, monitored: false },
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().monitored).toBe(false);
    const sibling = await app.inject({
      method: "GET",
      url: `/compat/sonarr-4k/api/v3/series/${id}`,
      headers: { "x-api-key": keys.sonarr4k },
    });
    expect(sibling.json().monitored).toBe(true);
  });

  it("a future episode inherits the requested HD wish without acquiring UHD", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/compat/sonarr/api/v3/series",
      headers: { "x-api-key": keys.sonarr },
      payload: { title: "Later episode request", tvdbId: 875311, monitored: true },
    });
    expect(created.statusCode).toBe(201);
    const db = dbCtx.handle.db,
      owner = await db
        .selectFrom("series")
        .select("identity_id")
        .where("title", "=", "Later episode request")
        .executeTakeFirstOrThrow();
    const series = new SeriesRepository(db);
    await series.addSeason(owner.identity_id, 1);
    const episode = await series.addEpisode(owner.identity_id, {
      seasonNumber: 1,
      episodeNumber: 1,
      title: "Later",
      airDate: "2020-01-01",
    });
    const { loadDefaultPolicy } = await import("./services/policy.js");
    const result = await runtime.orchestrator.acquireItem(
      `episode:${episode}`,
      await loadDefaultPolicy(db),
      { trigger: "auto" }
    );
    expect(result.perSlot.map((row) => row.slot)).toEqual(["1080p"]);
    const { listHuntTargets } = await import("./services/huntTargets.js");
    expect(
      (await listHuntTargets(db, { domain: "series", type: "missing" }, null, 50))
        .filter((row) => row.resourceRef === `episode:${episode}`)
        .map((row) => row.representationSlot)
    ).toEqual(["1080p"]);
    const { listWanted } = await import("./services/wanted.js");
    expect(
      (await listWanted(db, { domain: "series", state: "missing" })).items.some(
        (row) => row.id === episode
      )
    ).toBe(true);
    const profile = (await new RepresentationProfileRepository(db).list("series")).find(
      (profile) => profile.name === "Servarr HD+UHD"
    )!;
    const slot = profile.slots.find((slot) => slot.key === "1080p")!;
    const repId = await new EpisodeRepresentationRepository(db).ensureSlot({
      episodeIdentityId: episode,
      slotKey: slot.key,
      rootFolderId: slot.rootFolderId,
      qualityProfileId: slot.qualityProfileId,
      monitored: false,
    });
    await db
      .updateTable("episode_representations")
      .set({ monitored: 0 })
      .where("id", "=", repId)
      .execute();
    const view = await app.inject({
      method: "GET",
      url: `/compat/sonarr/api/v3/series/${created.json().id}`,
      headers: { "x-api-key": keys.sonarr },
    });
    expect(view.json().monitored).toBe(false);
    expect(
      (
        await runtime.orchestrator.acquireItem(`episode:${episode}`, await loadDefaultPolicy(db), {
          trigger: "auto",
        })
      ).perSlot
    ).toEqual([]);
    expect(
      (await listHuntTargets(db, { domain: "series", type: "missing" }, null, 50)).some(
        (row) => row.resourceRef === `episode:${episode}`
      )
    ).toBe(false);
    expect(
      (await listWanted(db, { domain: "series", state: "missing" })).items.some(
        (row) => row.id === episode
      )
    ).toBe(false);
  });
  it("Observe refuses Series persona changes before persisting a monitoring wish", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/compat/sonarr/api/v3/series",
      headers: { "x-api-key": keys.sonarr },
      payload: { title: "Observe Series wish", tvdbId: 875312 },
    });
    expect(created.statusCode).toBe(201);
    const db = dbCtx.handle.db,
      modes = new RuntimeModeService(db);
    const before = await db
      .selectFrom("series_slot_monitor_intents")
      .selectAll()
      .orderBy("series_identity_id")
      .orderBy("slot_key")
      .execute();
    await modes.setObserve(true);
    try {
      const response = await app.inject({
        method: "PUT",
        url: "/compat/sonarr-4k/api/v3/series",
        headers: { "x-api-key": keys.sonarr4k },
        payload: { id: created.json().id, monitored: true },
      });
      expect(response.statusCode).toBe(503);
      expect(
        await db
          .selectFrom("series_slot_monitor_intents")
          .selectAll()
          .orderBy("series_identity_id")
          .orderBy("slot_key")
          .execute()
      ).toEqual(before);
    } finally {
      await modes.setObserve(false);
    }
  });

  it("Seerr reuses a movie through persona-scoped lookup and PUT without masking or disabling the sibling", async () => {
    const created = await addMovie(keys.radarr, 246810, "Seerr existing-title monitoring");
    expect(created.statusCode).toBe(201);
    const numericId = created.json().id as number;
    for (const suffix of ["/movie", `/movie/${numericId}`, "/movie/lookup?term=tmdb:246810"]) {
      const response = await app.inject({
        method: "GET",
        url: `/compat/radarr-4k/api/v3${suffix}`,
        headers: { "x-api-key": keys.radarr4k },
      });
      expect(response.statusCode).toBe(200);
      const payload = response.json();
      const movie = Array.isArray(payload) ? payload.find((row) => row.id === numericId) : payload;
      expect(movie?.monitored, suffix).toBe(false);
    }
    const activate = await app.inject({
      method: "PUT",
      url: "/compat/radarr-4k/api/v3/movie",
      headers: { "x-api-key": keys.radarr4k },
      payload: { id: numericId, monitored: true },
    });
    expect(activate.statusCode).toBe(200);
    expect(
      (await repRows("Seerr existing-title monitoring"))
        .filter((row) => row.monitored === 1)
        .map((row) => row.slot_key)
        .sort()
    ).toEqual(["1080p", "2160p"]);
    const unmonitor = await app.inject({
      method: "PUT",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": keys.radarr },
      payload: { id: numericId, monitored: false },
    });
    expect(unmonitor.statusCode).toBe(200);
    expect(unmonitor.json().monitored).toBe(false);
    expect(
      (await repRows("Seerr existing-title monitoring"))
        .filter((row) => row.monitored === 1)
        .map((row) => row.slot_key)
    ).toEqual(["2160p"]);
    const sibling = await app.inject({
      method: "GET",
      url: `/compat/radarr-4k/api/v3/movie/${numericId}`,
      headers: { "x-api-key": keys.radarr4k },
    });
    expect(sibling.json().monitored).toBe(true);
  });
  it("the 4K personas mount with their own scoped tokens and report the 4K root", async () => {
    const status = await app.inject({
      method: "GET",
      url: "/compat/radarr-4k/api/v3/system/status",
      headers: { "x-api-key": keys.radarr4k },
    });
    expect(status.json().urlBase).toBe("/compat/radarr-4k");
    expect(status.json().instanceName).toContain("UHD");
    // HD token must NOT open the 4K persona
    const wrong = await app.inject({
      method: "GET",
      url: "/compat/radarr-4k/api/v3/system/status",
      headers: { "x-api-key": keys.radarr },
    });
    expect(wrong.statusCode).toBe(401);

    const root = await app.inject({
      method: "GET",
      url: "/compat/radarr-4k/api/v3/rootfolder",
      headers: { "x-api-key": keys.radarr4k },
    });
    expect(root.json()[0].path).toContain("-4k");
    const hdRoot = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/rootfolder",
      headers: { "x-api-key": keys.radarr },
    });
    expect(hdRoot.json()[0].path.endsWith("-4k")).toBe(false);
  });

  it("Movies HD request monitors ONLY the 1080p slot", async () => {
    const res = await addMovie(keys.radarr, 100, "HD Only");
    expect(res.statusCode).toBe(201);
    const reps = await repRows("HD Only");
    const monitored = reps.filter((r) => r.monitored === 1).map((r) => r.slot_key);
    expect(monitored).toEqual(["1080p"]);
  });

  it("Movies 4K request monitors ONLY the 2160p slot", async () => {
    const res = await addMovie(keys.radarr4k, 101, "UHD Only");
    expect(res.statusCode).toBe(201);
    const reps = await repRows("UHD Only");
    const monitored = reps.filter((r) => r.monitored === 1).map((r) => r.slot_key);
    expect(monitored).toEqual(["2160p"]);
  });

  it("Both requested on ONE identity: both representations coexist, monitored independently", async () => {
    const hd = await addMovie(keys.radarr, 603, "The Matrix");
    expect(hd.statusCode).toBe(201);
    const both = await addMovie(keys.radarr4k, 603, "The Matrix"); // same tmdbId → same identity
    expect(both.statusCode).toBe(201);

    // ONE movie identity, two representation slots, both monitored
    const db = dbCtx.handle.db;
    const matrixCount = await db
      .selectFrom("external_aliases")
      .selectAll()
      .where("provider", "=", "tmdb")
      .where("value", "=", "603")
      .execute();
    expect(matrixCount).toHaveLength(1);
    const reps = await repRows("The Matrix");
    const monitored = reps
      .filter((r) => r.monitored === 1)
      .map((r) => r.slot_key)
      .sort();
    expect(monitored).toEqual(["1080p", "2160p"]);
  });

  it("HD lookup and 4K lookup resolve to the SAME movie id (coexistence, not duplication)", async () => {
    const hdLookup = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/movie/lookup?term=tmdb:603",
      headers: { "x-api-key": keys.radarr },
    });
    const uhdLookup = await app.inject({
      method: "GET",
      url: "/compat/radarr-4k/api/v3/movie/lookup?term=tmdb:603",
      headers: { "x-api-key": keys.radarr4k },
    });
    expect(hdLookup.json()[0].id).toBe(uhdLookup.json()[0].id);
    expect(hdLookup.json()[0].id).toBeGreaterThan(0);
  });

  it("acquireItem pursues only the monitored slots (HD-only movie never fetches 4K)", async () => {
    const db = dbCtx.handle.db;
    // stub a 2160p profile policy so a would-be 4K search is possible if wrongly attempted
    const movie = await db
      .selectFrom("movies")
      .select("identity_id")
      .where("title", "=", "HD Only")
      .executeTakeFirstOrThrow();
    const { loadDefaultPolicy } = await import("./services/policy.js");
    const { perSlot } = await runtime.orchestrator.acquireItem(
      `movie:${movie.identity_id}`,
      await loadDefaultPolicy(db),
      { trigger: "auto" }
    );
    const attempted = perSlot.map((s) => s.slot);
    expect(attempted).toContain("1080p");
    expect(attempted).not.toContain("2160p"); // the unmonitored UHD slot is never pursued
  });

  it("Series HD and 4K personas bind the series to the HD+UHD profile independently", async () => {
    const add = (suffix: string, key: string, tvdbId: number, title: string) =>
      app.inject({
        method: "POST",
        url: `/compat/sonarr${suffix}/api/v3/series`,
        headers: { "x-api-key": key },
        payload: {
          title,
          tvdbId,
          seasons: [{ seasonNumber: 1, monitored: true }],
          seasonFolder: true,
          monitored: true,
          rootFolderPath: "/tv",
          seriesType: "standard",
        },
      });
    const hd = await add("", keys.sonarr, 371980, "Severance");
    expect(hd.statusCode).toBe(201);
    const uhd = await add("-4k", keys.sonarr4k, 371980, "Severance");
    expect(uhd.statusCode).toBe(201);
    const db = dbCtx.handle.db;
    const s = await db
      .selectFrom("series")
      .select("representation_profile_id")
      .where("title", "=", "Severance")
      .executeTakeFirstOrThrow();
    const profile = await db
      .selectFrom("representation_profiles")
      .select("name")
      .where("id", "=", s.representation_profile_id)
      .executeTakeFirst();
    expect(profile?.name).toBe("Servarr HD+UHD");
  });
});

describe("M21 — representation UX state endpoint", () => {
  it("reports per-representation status, monitor toggle, and per-slot search", async () => {
    const db = dbCtx.handle.db;
    const movie = await db
      .selectFrom("movies")
      .select("identity_id")
      .where("title", "=", "UHD Only")
      .executeTakeFirstOrThrow();
    const id = movie.identity_id;

    const state = await app.inject({
      method: "GET",
      url: `/api/v1/library/movie/${id}/representations`,
      headers: { cookie },
    });
    expect(state.statusCode).toBe(200);
    const body = state.json();
    expect(body.profile).toBe("Servarr HD+UHD");
    const bySlot = Object.fromEntries(
      body.representations.map((r: { slot: string }) => [r.slot, r])
    );
    // UHD-only movie: 2160p monitored + missing/searching; 1080p unmonitored -> retired
    expect(bySlot["2160p"].monitored).toBe(true);
    expect(["missing", "searching", "desired"]).toContain(bySlot["2160p"].status);
    expect(bySlot["1080p"].monitored).toBe(false);
    expect(bySlot["1080p"].status).toBe("retired");

    // toggle the 1080p slot on
    const toggle = await app.inject({
      method: "PUT",
      url: `/api/v1/library/movie/${id}/representations/1080p/monitor`,
      headers: { cookie },
      payload: { monitored: true },
    });
    expect(toggle.statusCode).toBe(200);
    const after = await app.inject({
      method: "GET",
      url: `/api/v1/library/movie/${id}/representations`,
      headers: { cookie },
    });
    const hd = after.json().representations.find((r: { slot: string }) => r.slot === "1080p");
    expect(hd.monitored).toBe(true);
    expect(hd.status).not.toBe("retired");

    // per-representation search enqueues a job
    const search = await app.inject({
      method: "POST",
      url: `/api/v1/library/movie/${id}/representations/2160p/search`,
      headers: { cookie },
    });
    expect(search.statusCode).toBe(202);
    expect(search.json().jobId).toBeTruthy();
  });
});

describe("M24 — metadata foundation API", () => {
  it("exposes provider health and manual field lock/unlock", async () => {
    const db = dbCtx.handle.db;
    const { IdentityRepository } = await import("@mediarr/domain");
    const identityId = await new IdentityRepository(db).create("movie");

    // manual set locks the field
    const set = await app.inject({
      method: "PUT",
      url: `/api/v1/metadata/${identityId}/fields/title`,
      headers: { cookie },
      payload: { value: "My Manual Title" },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json().locked).toBe(true);

    const get = await app.inject({
      method: "GET",
      url: `/api/v1/metadata/${identityId}/fields/title`,
      headers: { cookie },
    });
    expect(get.json().field.value).toBe("My Manual Title");
    expect(get.json().field.locked).toBe(true);

    // unlock releases it
    const unlock = await app.inject({
      method: "DELETE",
      url: `/api/v1/metadata/${identityId}/fields/title/lock`,
      headers: { cookie },
    });
    expect(unlock.statusCode).toBe(200);
    const after = await app.inject({
      method: "GET",
      url: `/api/v1/metadata/${identityId}/fields/title`,
      headers: { cookie },
    });
    expect(after.json().field.locked).toBe(false);

    const health = await app.inject({
      method: "GET",
      url: "/api/v1/metadata/providers/health",
      headers: { cookie },
    });
    expect(health.statusCode).toBe(200);
    expect(Array.isArray(health.json().providers)).toBe(true);
  });
});

describe("M20 explicit per-persona season contract", () => {
  it("does not reopen sibling admission on parent OFF with a listed positive season", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/compat/sonarr/api/v3/series",
      headers: { "x-api-key": keys.sonarr },
      payload: {
        title: "Negative parent preserves native OFF",
        tvdbId: 981757,
        monitored: true,
        seasons: [{ seasonNumber: 1, monitored: true }],
      },
    });
    expect(created.statusCode).toBe(201);
    const enabled = await app.inject({
      method: "PUT",
      url: "/compat/sonarr-4k/api/v3/series",
      headers: { "x-api-key": keys.sonarr4k },
      payload: {
        id: created.json().id,
        monitored: true,
        seasons: [{ seasonNumber: 1, monitored: true }],
      },
    });
    expect(enabled.statusCode).toBe(200);
    const db = dbCtx.handle.db,
      owner = await db
        .selectFrom("series")
        .select("identity_id")
        .where("title", "=", "Negative parent preserves native OFF")
        .executeTakeFirstOrThrow();
    const repo = new SeriesRepository(db),
      episode = await repo.addEpisode(owner.identity_id, {
        seasonNumber: 1,
        episodeNumber: 1,
        monitoringOrigin: "metadata",
      });
    await repo.setSeasonMonitored(owner.identity_id, 1, false);
    const response = await app.inject({
      method: "PUT",
      url: "/compat/sonarr/api/v3/series",
      headers: { "x-api-key": keys.sonarr },
      payload: {
        id: created.json().id,
        monitored: false,
        seasons: [{ seasonNumber: 1, monitored: true }],
      },
    });
    expect(response.statusCode).toBe(200);
    expect(
      (
        await db
          .selectFrom("seasons")
          .select("monitored")
          .where("series_identity_id", "=", owner.identity_id)
          .where("season_number", "=", 1)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(0);
    expect(
      (
        await db
          .selectFrom("episodes")
          .select("monitored")
          .where("identity_id", "=", episode)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(0);
    expect(
      (
        await db
          .selectFrom("series_slot_monitor_intents")
          .select("monitored")
          .where("series_identity_id", "=", owner.identity_id)
          .where("slot_key", "=", "2160p")
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(1);
    const { listHuntTargets } = await import("./services/huntTargets.js");
    expect(
      (await listHuntTargets(db, { domain: "series", type: "missing" }, null, 50)).some(
        (row) => row.resourceRef === `episode:${episode}`
      )
    ).toBe(false);
  });
  it("enables proven metadata-created season OFF while preserving later native episode OFF and unknown flags", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/compat/sonarr/api/v3/series",
      headers: { "x-api-key": keys.sonarr },
      payload: {
        title: "Metadata season selection",
        tvdbId: 981756,
        monitored: true,
        seasons: [
          { seasonNumber: 1, monitored: true },
          { seasonNumber: 2, monitored: false },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const db = dbCtx.handle.db,
      owner = await db
        .selectFrom("series")
        .select("identity_id")
        .where("title", "=", "Metadata season selection")
        .executeTakeFirstOrThrow();
    const tmdbId = "851269";
    await new IdentityRepository(db).setExternalAlias(owner.identity_id, {
      provider: "tmdb",
      namespace: "series",
      value: tmdbId,
    });
    const structure = vi.spyOn(runtime.tmdb, "seriesStructure").mockResolvedValue({
      tmdbId,
      title: "Metadata season selection",
      year: 2026,
      status: "Returning Series",
      inProduction: true,
      type: "Scripted",
      seasons: [1, 2].map((seasonNumber) => ({
        seasonNumber,
        name: null,
        episodeCount: 2,
        airDate: "2020-01-01",
      })),
    });
    const episodes = vi
      .spyOn(runtime.tmdb, "seasonEpisodes")
      .mockImplementation(async (_id, seasonNumber) =>
        [1, 2].map((episodeNumber) => ({
          tmdbId: null,
          seasonNumber,
          episodeNumber,
          title: `Episode ${episodeNumber}`,
          airDate: "2020-01-01",
          overview: null,
          runtime: 45,
        }))
      );
    try {
      await runtime.engine.start();
      const job = await runtime.engine.enqueue("series.sync-episodes", {
        seriesId: owner.identity_id,
        tmdbId,
      });
      await expect
        .poll(async () => (await runtime.engine.get(job))?.status, { timeout: 15000 })
        .toBe("succeeded");
      await runtime.engine.stop();
      const secondSeason = await db
        .selectFrom("episodes")
        .select(["identity_id", "monitored"])
        .where("series_identity_id", "=", owner.identity_id)
        .where("season_number", "=", 2)
        .orderBy("episode_number")
        .execute();
      expect(secondSeason.map((row) => row.monitored)).toEqual([0, 0]);
      const repo = new SeriesRepository(db);
      await repo.setEpisodeMonitored(secondSeason[1]!.identity_id, false);
      const unknown = await repo.addEpisode(owner.identity_id, {
        seasonNumber: 2,
        episodeNumber: 3,
        monitored: false,
      });
      const activated = await app.inject({
        method: "PUT",
        url: "/compat/sonarr-4k/api/v3/series",
        headers: { "x-api-key": keys.sonarr4k },
        payload: {
          id: created.json().id,
          monitored: true,
          seasons: [
            { seasonNumber: 1, monitored: false },
            { seasonNumber: 2, monitored: true },
          ],
        },
      });
      expect(activated.statusCode).toBe(200);
      expect(
        (
          await db
            .selectFrom("episodes")
            .select("monitored")
            .where("series_identity_id", "=", owner.identity_id)
            .where("season_number", "=", 2)
            .orderBy("episode_number")
            .execute()
        ).map((row) => row.monitored)
      ).toEqual([1, 0, 0]);
      expect(
        await db
          .selectFrom("episode_monitor_origins")
          .select("origin")
          .where("episode_identity_id", "=", unknown)
          .execute()
      ).toEqual([]);
      const { listHuntTargets } = await import("./services/huntTargets.js");
      const targets = (
        await listHuntTargets(db, { domain: "series", type: "missing" }, null, 50)
      ).filter(
        (row) =>
          secondSeason.some((ep) => row.resourceRef === `episode:${ep.identity_id}`) ||
          row.resourceRef === `episode:${unknown}`
      );
      expect(
        targets.map((row) => ({ ref: row.resourceRef, slot: row.representationSlot }))
      ).toEqual([{ ref: `episode:${secondSeason[0]!.identity_id}`, slot: "2160p" }]);
    } finally {
      await runtime.engine.stop();
      structure.mockRestore();
      episodes.mockRestore();
    }
  });
  it("keeps UHD season 2 requested without enabling UHD season 1 or HD season 2", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/compat/sonarr/api/v3/series",
      headers: { "x-api-key": keys.sonarr },
      payload: {
        title: "Synthetic scoped seasons",
        tvdbId: 981754,
        monitored: true,
        seasons: [
          { seasonNumber: 1, monitored: true },
          { seasonNumber: 2, monitored: false },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const db = dbCtx.handle.db;
    const owner = await db
      .selectFrom("series")
      .select("identity_id")
      .where("title", "=", "Synthetic scoped seasons")
      .executeTakeFirstOrThrow();
    const repository = new SeriesRepository(db);
    const one = await repository.addEpisode(owner.identity_id, {
      seasonNumber: 1,
      episodeNumber: 1,
      airDate: "2020-01-01",
    });
    const two = await repository.addEpisode(owner.identity_id, {
      seasonNumber: 2,
      episodeNumber: 1,
      airDate: "2020-01-01",
    });
    const unrequestedPersona = await app.inject({
      method: "GET",
      url: `/compat/sonarr-4k/api/v3/series/${created.json().id}`,
      headers: { "x-api-key": keys.sonarr4k },
    });
    expect(
      unrequestedPersona.json().seasons.map((season: { monitored: boolean }) => season.monitored)
    ).toEqual([false, false]);
    const updated = await app.inject({
      method: "PUT",
      url: "/compat/sonarr-4k/api/v3/series",
      headers: { "x-api-key": keys.sonarr4k },
      payload: {
        id: created.json().id,
        monitored: true,
        seasons: [
          { seasonNumber: 1, monitored: false },
          { seasonNumber: 2, monitored: true },
        ],
      },
    });
    expect(updated.statusCode).toBe(200);
    const { listHuntTargets } = await import("./services/huntTargets.js");
    const targets = (
      await listHuntTargets(db, { domain: "series", type: "missing" }, null, 50)
    ).filter((row) => row.resourceRef === `episode:${one}` || row.resourceRef === `episode:${two}`);
    const seasons = await db
      .selectFrom("seasons")
      .select(["season_number", "monitored"])
      .where("series_identity_id", "=", owner.identity_id)
      .orderBy("season_number")
      .execute();
    const wishes = await db
      .selectFrom("series_slot_monitor_intents")
      .select(["slot_key", "monitored"])
      .where("series_identity_id", "=", owner.identity_id)
      .orderBy("slot_key")
      .execute();
    expect(seasons).toEqual([
      { season_number: 1, monitored: 1 },
      { season_number: 2, monitored: 1 },
    ]);
    expect(wishes).toHaveLength(2);
    expect(
      targets.some(
        (row) => row.resourceRef === `episode:${two}` && row.representationSlot === "2160p"
      )
    ).toBe(true);
    expect(
      targets.some(
        (row) => row.resourceRef === `episode:${one}` && row.representationSlot === "2160p"
      )
    ).toBe(false);
    const futureOne = await repository.addEpisode(owner.identity_id, {
      seasonNumber: 1,
      episodeNumber: 2,
      airDate: "2020-01-01",
    });
    const futureTwo = await repository.addEpisode(owner.identity_id, {
      seasonNumber: 2,
      episodeNumber: 2,
      airDate: "2020-01-01",
    });
    const beforeMap = await db
      .selectFrom("series_slot_season_monitor_intents")
      .selectAll()
      .where("series_identity_id", "=", owner.identity_id)
      .orderBy("slot_key")
      .orderBy("season_number")
      .execute();
    const retained = await app.inject({
      method: "PUT",
      url: "/compat/sonarr-4k/api/v3/series",
      headers: { "x-api-key": keys.sonarr4k },
      payload: { id: created.json().id, monitored: true },
    });
    expect(retained.statusCode).toBe(200);
    expect(
      await db
        .selectFrom("series_slot_season_monitor_intents")
        .selectAll()
        .where("series_identity_id", "=", owner.identity_id)
        .orderBy("slot_key")
        .orderBy("season_number")
        .execute()
    ).toEqual(beforeMap);
    const futureTargets = async () =>
      (await listHuntTargets(db, { domain: "series", type: "missing" }, null, 50)).filter((row) =>
        [one, two, futureOne, futureTwo].some((id) => row.resourceRef === `episode:${id}`)
      );
    expect(
      (await futureTargets())
        .filter((row) => row.resourceRef === `episode:${futureOne}`)
        .map((row) => row.representationSlot)
    ).toEqual(["1080p"]);
    expect(
      (await futureTargets())
        .filter((row) => row.resourceRef === `episode:${futureTwo}`)
        .map((row) => row.representationSlot)
    ).toEqual(["2160p"]);
    // A generic required-slot realization must not erase the durable HD season-2 OFF.
    const assigned = await db
      .selectFrom("series")
      .select("representation_profile_id")
      .where("identity_id", "=", owner.identity_id)
      .executeTakeFirstOrThrow();
    const profiles = new RepresentationProfileRepository(db),
      profile = (await profiles.get(assigned.representation_profile_id!))!;
    await profiles.update(profile.id, {
      slots: profile.slots.map((slot) => ({
        ...slot,
        required: slot.key === "1080p" ? true : slot.required,
      })),
    });
    const hd = profile.slots.find((slot) => slot.key === "1080p")!;
    const requiredRow = await new EpisodeRepresentationRepository(db).ensureSlot({
      episodeIdentityId: futureTwo,
      slotKey: hd.key,
      rootFolderId: hd.rootFolderId,
      qualityProfileId: hd.qualityProfileId,
    });
    expect(
      (
        await db
          .selectFrom("episode_representations")
          .select("monitored")
          .where("id", "=", requiredRow)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(1);
    expect(
      (await futureTargets())
        .filter((row) => row.resourceRef === `episode:${futureTwo}`)
        .map((row) => row.representationSlot)
    ).toEqual(["2160p"]);
    const { loadDefaultPolicy } = await import("./services/policy.js");
    expect(
      (
        await runtime.orchestrator.acquireItem(
          `episode:${futureTwo}`,
          await loadDefaultPolicy(db),
          { trigger: "auto" }
        )
      ).perSlot.map((row) => row.slot)
    ).toEqual(["2160p"]);
    const { listWanted } = await import("./services/wanted.js");
    expect(
      (await listWanted(db, { domain: "series", state: "missing" })).items.find(
        (row) => row.id === futureTwo
      )?.reasons
    ).toEqual(["2160p: no present file"]);
    for (const [suffix, key, expected] of [
      ["", keys.sonarr, [true, false]],
      ["-4k", keys.sonarr4k, [false, true]],
    ] as const) {
      const view = await app.inject({
        method: "GET",
        url: `/compat/sonarr${suffix}/api/v3/series/${created.json().id}`,
        headers: { "x-api-key": key },
      });
      expect(view.json().seasons.map((season: { monitored: boolean }) => season.monitored)).toEqual(
        expected
      );
    }
    const jobsBefore = await db.selectFrom("jobs").select("id").execute();
    const refusedSearch = await app.inject({
      method: "POST",
      url: "/compat/sonarr-4k/api/v3/command",
      headers: { "x-api-key": keys.sonarr4k },
      payload: { name: "SeasonSearch", seriesId: created.json().id, seasonNumber: 1 },
    });
    expect(refusedSearch.statusCode).toBe(201);
    expect(await db.selectFrom("jobs").select("id").execute()).toEqual(jobsBefore);
    await repository.setSeasonMonitored(owner.identity_id, 2, false);
    expect(
      (await futureTargets()).some((row) =>
        [two, futureTwo].some((id) => row.resourceRef === `episode:${id}`)
      )
    ).toBe(false);
    await repository.setSeasonMonitored(owner.identity_id, 2, true);
    expect(
      (await futureTargets())
        .filter((row) => row.resourceRef === `episode:${futureTwo}`)
        .map((row) => row.representationSlot)
    ).toEqual(["2160p"]);
  });
});
