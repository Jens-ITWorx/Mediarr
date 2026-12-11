import { mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  MovieRepository,
  SeriesRepository,
  RepresentationProfileRepository,
  setSeriesSlotMonitoring,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import {
  applySeasonPass,
  monitoredUnderMode,
  recentCutoff,
  reviewSeasonPass,
  seasonMonitoredUnderMode,
} from "./services/seriesMonitoringReapply.js";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { CampaignsTable } from "@mediarr/database";
import { listWanted } from "./services/wanted.js";
import { listHuntTargets } from "./services/huntTargets.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { unmonitorDeletedAfterMissing } from "./services/unmonitorDeleted.js";

/**
 * Ledger #269 G4-G7: Sonarr monitor modes existing/pilot/recent and the specials toggle, season
 * pass across series, "unmonitor deleted" (default off) and the Movie/Series mass editor.
 */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string;
let cookie: string, userCookie: string;
const db = () => dbCtx.handle.db;
const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `mediarr_session=${res.cookies.find((c) => c.name === "mediarr_session")!.value}`;
const call = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown, as = cookie) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie: as },
    ...(payload !== undefined ? { payload: payload as never } : {}),
  });
const day = (offset: number) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};
async function denyAll(on: boolean) {
  await runtime.mode.setObserve(on);
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-movie-series-editor-"));
  dbCtx = await createSqliteTestDb();
  await ensureDefaultPolicies(dbCtx.handle.db);
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(db(), { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "x"),
  });
  await app.ready();
  cookie = cookieOf(
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery-admin" },
    })
  );
  await createUser(db(), {
    username: "viewer",
    password: "correct-horse-battery-user",
    role: "user",
  });
  userCookie = cookieOf(
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "correct-horse-battery-user" },
    })
  );
  await runtime.mode.setObserve(false);
}, 120_000);
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function fileAsset(
  filePath: string,
  missing = false,
  deviceId: string | null = "test-device"
) {
  const id = randomUUID();
  const now = nowIso();
  await db()
    .insertInto("file_assets")
    .values({
      id,
      path: filePath,
      size_bytes: 1,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: missing ? now : null,
      created_at: now,
      updated_at: now,
      device_id: deviceId,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  return id;
}

/** Specials, an aired season with one file, and a season with recent, undated and future rows. */
async function seedSeries() {
  const repo = new SeriesRepository(db());
  const seriesId = await repo.create({ title: `Editor-${randomUUID().slice(0, 6)}` });
  await repo.addSeason(seriesId, 0, false);
  await repo.addSeason(seriesId, 1, true);
  await repo.addSeason(seriesId, 2, true);
  const ids: Record<string, string> = {};
  for (const [season, episode, airDate, monitored] of [
    [0, 1, day(-400), false],
    [1, 1, day(-200), true],
    [1, 2, day(-193), true],
    [2, 1, day(-30), false],
    [2, 2, null, false],
    [2, 3, day(30), true],
  ] as const)
    ids[`${season}x${episode}`] = await repo.addEpisode(seriesId, {
      seasonNumber: season,
      episodeNumber: episode,
      ...(airDate ? { airDate } : {}),
      monitored,
    });
  await db()
    .insertInto("episode_file_mappings")
    .values({
      episode_identity_id: ids["1x1"]!,
      file_asset_id: await fileAsset(path.join(tmp, `${randomUUID()}.mkv`)),
    })
    .execute();
  return { seriesId, ids };
}
const episodeFlags = async (seriesId: string) =>
  Object.fromEntries(
    (
      await db()
        .selectFrom("episodes")
        .select(["season_number", "episode_number", "monitored"])
        .where("series_identity_id", "=", seriesId)
        .execute()
    ).map((r) => [`${r.season_number}x${r.episode_number}`, r.monitored])
  );
const seasonFlags = async (seriesId: string) =>
  (
    await db()
      .selectFrom("seasons")
      .select(["season_number", "monitored"])
      .where("series_identity_id", "=", seriesId)
      .orderBy("season_number")
      .execute()
  ).map((r) => [r.season_number, r.monitored]);
const review = (seriesId: string, mode: string, specials?: string) =>
  call(
    "GET",
    `/series/${seriesId}/monitoring-review?mode=${mode}${specials ? `&specials=${specials}` : ""}`
  );
const codes = (sample: { code: string }[]) => sample.map((e) => e.code);

describe("G4: Sonarr monitor modes", () => {
  it("assigns existing, pilot and recent exactly as Sonarr does", () => {
    const seasons = { first: 1, last: 3 };
    const today = "2026-10-28";
    const ep = (season: number, episode: number, airDate: string | null, hasFile = false) => ({
      season,
      episode,
      airDate,
      hasFile,
    });
    expect(recentCutoff(today)).toBe("2026-07-30");
    expect(monitoredUnderMode("recent", ep(1, 1, "2026-07-30"), seasons, today)).toBe(true);
    expect(monitoredUnderMode("recent", ep(1, 1, "2026-07-29"), seasons, today)).toBe(false);
    expect(monitoredUnderMode("recent", ep(1, 1, "2099-01-01"), seasons, today)).toBe(true);
    expect(monitoredUnderMode("recent", ep(1, 1, null), seasons, today)).toBe(true);
    expect(monitoredUnderMode("existing", ep(2, 4, null, true), seasons, today)).toBe(true);
    expect(monitoredUnderMode("existing", ep(2, 4, null, false), seasons, today)).toBe(false);
    expect(monitoredUnderMode("pilot", ep(1, 1, null), seasons, today)).toBe(true);
    expect(monitoredUnderMode("pilot", ep(1, 2, null), seasons, today)).toBe(false);
    expect(monitoredUnderMode("pilot", ep(2, 1, null), seasons, today)).toBe(false);
    // Pilot unmonitors every season (Sonarr), existing keeps seasons that have a file.
    // Pilot monitors only the pilot's season, so Wanted and Hunts can reach S01E01.
    expect(seasonMonitoredUnderMode("pilot", 1, seasons, true)).toBe(true);
    expect(seasonMonitoredUnderMode("pilot", 2, seasons, false)).toBe(false);
    expect(seasonMonitoredUnderMode("existing", 2, seasons, true)).toBe(true);
    expect(seasonMonitoredUnderMode("existing", 3, seasons, false)).toBe(false);
    expect(seasonMonitoredUnderMode("recent", 1, seasons, false)).toBe(true);
  });

  it("reviews existing, pilot and recent on fixture episodes; specials stay untouched", async () => {
    const { seriesId } = await seedSeries();
    const existing = (await review(seriesId, "existing")).json();
    expect(existing).toMatchObject({
      episodes: 5,
      specialEpisodes: 1,
      toMonitor: 0,
      toUnmonitor: 2,
    });
    expect(codes(existing.sampleUnmonitor)).toEqual(["S01E02", "S02E03"]);
    expect(existing.seasonChanges).toEqual([{ season: 2, monitored: false }]);

    const pilot = (await review(seriesId, "pilot")).json();
    expect(codes(pilot.sampleUnmonitor)).toEqual(["S01E02", "S02E03"]);
    expect(pilot.seasonChanges).toEqual([{ season: 2, monitored: false }]);

    const recent = (await review(seriesId, "recent")).json();
    expect(codes(recent.sampleMonitor)).toEqual(["S02E01", "S02E02"]);
    expect(codes(recent.sampleUnmonitor)).toEqual(["S01E01", "S01E02"]);
    expect(recent).toMatchObject({ unmonitoredWithFiles: 1, seasonChanges: [] });
  });

  it("applies a mode together with the independent specials toggle", async () => {
    const { seriesId } = await seedSeries();
    const body = (await review(seriesId, "recent", "monitor")).json();
    expect(codes(body.sampleMonitor)).toEqual(["S00E01", "S02E01", "S02E02"]);
    expect(body.seasonChanges).toEqual([{ season: 0, monitored: true }]);
    const applied = await call("POST", `/series/${seriesId}/monitoring-apply`, {
      version: 1,
      mode: "recent",
      specials: "monitor",
      expectedRevision: body.revision,
      reviewToken: body.reviewToken,
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({ monitored: 3, unmonitored: 2, seasonsChanged: 1 });
    expect(await episodeFlags(seriesId)).toEqual({
      "0x1": 1,
      "1x1": 0,
      "1x2": 0,
      "2x1": 1,
      "2x2": 1,
      "2x3": 1,
    });
    expect(await seasonFlags(seriesId)).toEqual([
      [0, 1],
      [1, 1],
      [2, 1],
    ]);

    // Specials only: "keep" leaves every regular episode and season flag as it is.
    const off = (await review(seriesId, "keep", "unmonitor")).json();
    expect(off).toMatchObject({ toMonitor: 0, toUnmonitor: 1 });
    expect(off.seasonChanges).toEqual([{ season: 0, monitored: false }]);
    // A review for another specials choice cannot be replayed with this one.
    const mismatch = await call("POST", `/series/${seriesId}/monitoring-apply`, {
      version: 1,
      mode: "keep",
      specials: "monitor",
      expectedRevision: off.revision,
      reviewToken: off.reviewToken,
    });
    expect(mismatch.statusCode).toBe(409);
    expect(
      (
        await call("POST", `/series/${seriesId}/monitoring-apply`, {
          version: 1,
          mode: "keep",
          specials: "unmonitor",
          expectedRevision: off.revision,
          reviewToken: off.reviewToken,
        })
      ).statusCode
    ).toBe(200);
    expect((await episodeFlags(seriesId))["0x1"]).toBe(0);
    expect((await episodeFlags(seriesId))["2x1"]).toBe(1);
    expect((await review(seriesId, "latest")).statusCode).toBe(400);
  });

  it("makes the pilot wanted and huntable after a pilot reapply, and nothing else", async () => {
    const { seriesId, ids } = await seedSeries();
    // S01E01 is the pilot; remove its file so it is missing.
    await db()
      .deleteFrom("episode_file_mappings")
      .where("episode_identity_id", "=", ids["1x1"]!)
      .execute();
    const body = (await review(seriesId, "pilot")).json();
    expect(
      (
        await call("POST", `/series/${seriesId}/monitoring-apply`, {
          version: 1,
          mode: "pilot",
          expectedRevision: body.revision,
          reviewToken: body.reviewToken,
        })
      ).statusCode
    ).toBe(200);
    const wanted = (
      await listWanted(db(), { state: "missing", domain: "series", limit: 100 })
    ).items
      .map((i) => i.id)
      .filter((id) => Object.values(ids).includes(id));
    expect(wanted).toEqual([ids["1x1"]]);
    const now = nowIso();
    const campaign: CampaignsTable = {
      id: randomUUID(),
      name: "Pilot Hunt",
      type: "missing",
      domain: "series",
      state: "active",
      batch_size: 50,
      cooldown_hours: 24,
      max_queue_depth: 50,
      cursor: null,
      last_serviced_at: null,
      items_searched: 0,
      items_found: 0,
      created_at: now,
      updated_at: now,
    };
    const targets = (await listHuntTargets(db(), campaign, null, 500))
      .map((t) => t.resourceRef)
      .filter((ref) => Object.values(ids).some((id) => ref.endsWith(id)));
    expect(targets).toEqual([`episode:${ids["1x1"]}`]);
  });
});

describe("G5: season pass", () => {
  it("reviews and applies one mode across series with per-series results", async () => {
    const a = await seedSeries();
    const b = await seedSeries();
    const unknown = randomUUID();
    const reviewed = await call("POST", "/series/season-pass/review", {
      seriesIds: [a.seriesId, b.seriesId, unknown],
      mode: "existing",
    });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const items = reviewed.json().items as {
      ok: boolean;
      seriesId: string;
      code?: string;
      revision: string;
      reviewToken: string;
    }[];
    expect(items.map((i) => [i.seriesId, i.ok, i.code ?? null])).toEqual([
      [a.seriesId, true, null],
      [b.seriesId, true, null],
      [unknown, false, "NOT_FOUND"],
    ]);
    // b changes after the review: only b is refused, a is applied.
    await db()
      .updateTable("episodes")
      .set({ monitored: 0 })
      .where("identity_id", "=", b.ids["2x3"]!)
      .execute();
    const applied = await call("POST", "/series/season-pass/apply", {
      version: 1,
      mode: "existing",
      items: items
        .filter((i) => i.ok)
        .map((i) => ({
          seriesId: i.seriesId,
          expectedRevision: i.revision,
          reviewToken: i.reviewToken,
        })),
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({ applied: 1, failed: 1 });
    expect(applied.json().results).toEqual([
      expect.objectContaining({ ok: true, seriesId: a.seriesId, unmonitored: 2 }),
      expect.objectContaining({ ok: false, seriesId: b.seriesId, code: "CONFLICT" }),
    ]);
    expect(await episodeFlags(a.seriesId)).toMatchObject({ "1x1": 1, "1x2": 0, "2x3": 0 });
    expect((await episodeFlags(b.seriesId))["1x2"]).toBe(1);

    // bounded batch and strict body
    const tooMany = await call("POST", "/series/season-pass/review", {
      seriesIds: Array.from({ length: 51 }, () => randomUUID()),
      mode: "all",
    });
    expect(tooMany.statusCode).toBe(400);
  });

  it("is admin-only and refuses the whole batch under deny-all", async () => {
    const a = await seedSeries();
    expect(
      (
        await call(
          "POST",
          "/series/season-pass/review",
          { seriesIds: [a.seriesId], mode: "none" },
          userCookie
        )
      ).statusCode
    ).toBe(403);
    const item = (
      await call("POST", "/series/season-pass/review", { seriesIds: [a.seriesId], mode: "none" })
    ).json().items[0];
    const body = {
      version: 1,
      mode: "none",
      items: [
        { seriesId: a.seriesId, expectedRevision: item.revision, reviewToken: item.reviewToken },
      ],
    };
    expect((await call("POST", "/series/season-pass/apply", body, userCookie)).statusCode).toBe(
      403
    );
    const before = await episodeFlags(a.seriesId);
    await denyAll(true);
    try {
      expect((await call("POST", "/series/season-pass/apply", body)).statusCode).toBe(503);
    } finally {
      await denyAll(false);
    }
    expect(await episodeFlags(a.seriesId)).toEqual(before);
    expect((await call("POST", "/series/season-pass/apply", body)).json()).toMatchObject({
      applied: 1,
    });
  });

  it("reports the rest of a batch as denied when deny-all switches on mid-batch", async () => {
    const a = await seedSeries();
    const b = await seedSeries();
    const c = await seedSeries();
    const reviewed = await reviewSeasonPass(db(), {
      seriesIds: [a.seriesId, b.seriesId, c.seriesId],
      mode: "none",
    });
    let calls = 0;
    // calls: 1 = batch gate, 2 = series a, 3 = series b (denied from here on)
    const flaky = async () => {
      calls += 1;
      if (calls >= 3)
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          "Library changes are disabled in the current runtime mode",
          503
        );
    };
    const result = await applySeasonPass(
      db(),
      {
        version: 1,
        mode: "none",
        items: reviewed.items.map((i) => ({
          seriesId: i.seriesId,
          expectedRevision: (i as { revision: string }).revision,
          reviewToken: (i as { reviewToken: string }).reviewToken,
        })),
      },
      flaky
    );
    expect(result).toMatchObject({ applied: 1, failed: 2, denied: 2 });
    expect(result.results.map((r) => (r.ok ? "ok" : r.code))).toEqual([
      "ok",
      "EFFECT_DENIED",
      "EFFECT_DENIED",
    ]);
    expect(Object.values(await episodeFlags(a.seriesId)).every((v) => v === 0)).toBe(true);
    expect((await episodeFlags(b.seriesId))["1x1"]).toBe(1);
    expect((await episodeFlags(c.seriesId))["1x1"]).toBe(1);
  });
});

describe("Native monitoring batch provenance", () => {
  it("records native bulk OFF/ON epochs and preserves admin/Observe and episode counts", async () => {
    const repo = new SeriesRepository(db()),
      profile = await new RepresentationProfileRepository(db()).create({
        name: "Native batch fixture",
        domain: "series",
        slots: [
          {
            key: "uhd",
            label: "UHD",
            rootFolderId: null,
            qualityProfileId: null,
            clientTag: null,
            required: false,
          },
        ],
      });
    const owner = await repo.create({
      title: "Native batch scope",
      representationProfileId: profile,
    });
    await repo.addSeason(owner, 1, true);
    const ep = await repo.addEpisode(owner, {
      seasonNumber: 1,
      episodeNumber: 1,
      monitoringOrigin: "metadata",
    });
    await setSeriesSlotMonitoring(db(), owner, "uhd", true, 0, [
      { seasonNumber: 1, monitored: true },
    ]);
    const off = await call("POST", `/series/${owner}/episodes/bulk`, {
      ids: [ep],
      action: "unmonitor",
    });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toMatchObject({ requested: 1, updated: 1, monitored: false });
    expect(
      (
        await db()
          .selectFrom("episode_monitor_origins")
          .select("origin")
          .where("episode_identity_id", "=", ep)
          .executeTakeFirstOrThrow()
      ).origin
    ).toBe("native-episode");
    await setSeriesSlotMonitoring(db(), owner, "uhd", true, undefined, [
      { seasonNumber: 1, monitored: true },
    ]);
    expect((await episodeFlags(owner))["1x1"]).toBe(0);
    expect(
      (
        await call("POST", `/series/${owner}/episodes/bulk`, { ids: [ep], action: "monitor" })
      ).json()
    ).toMatchObject({ updated: 1, monitored: true });
    for (const action of ["unmonitor", "monitor"])
      expect((await call("POST", "/series/bulk", { ids: [owner], action })).json()).toMatchObject({
        updated: 1,
      });
    const epoch = await db()
      .selectFrom("series_native_monitor_revisions")
      .select("revision")
      .where("series_identity_id", "=", owner)
      .executeTakeFirstOrThrow();
    expect(epoch.revision).toBe(4);
    expect(
      (
        await call(
          "POST",
          `/series/${owner}/episodes/bulk`,
          { ids: [ep], action: "unmonitor" },
          userCookie
        )
      ).statusCode
    ).toBe(403);
    await denyAll(true);
    try {
      expect(
        (await call("POST", "/series/bulk", { ids: [owner], action: "unmonitor" })).statusCode
      ).toBe(503);
    } finally {
      await denyAll(false);
    }
    expect(
      await db()
        .selectFrom("series_native_monitor_revisions")
        .select("revision")
        .where("series_identity_id", "=", owner)
        .executeTakeFirstOrThrow()
    ).toEqual(epoch);
  });
});

describe("G6: unmonitor deleted", () => {
  it("marks owner-policy OFF as nonautomatic so later compat cannot unmute it", async () => {
    const repo = new SeriesRepository(db()),
      profile = await new RepresentationProfileRepository(db()).create({
        name: "Unmonitor policy fixture",
        domain: "series",
        slots: [
          {
            key: "uhd",
            label: "UHD",
            rootFolderId: null,
            qualityProfileId: null,
            clientTag: null,
            required: false,
          },
        ],
      });
    const owner = await repo.create({
      title: "Policy off origin",
      representationProfileId: profile,
    });
    await repo.addSeason(owner, 2, true);
    const ep = await repo.addEpisode(owner, {
      seasonNumber: 2,
      episodeNumber: 1,
      monitoringOrigin: "metadata",
    });
    const asset = await fileAsset(path.join(tmp, `${randomUUID()}.mkv`), true);
    await repo.mapFileToEpisodes(asset, [ep]);
    await call("PUT", "/library/unmonitor-deleted", { movies: false, episodes: true });
    const result = await unmonitorDeletedAfterMissing(db(), [asset], async (trx) =>
      Boolean(await runtime.authorizeDatabaseMutation(trx, "library.unmonitor-deleted"))
    );
    expect(result).toEqual({ movies: [], episodes: [ep] });
    expect(
      (
        await db()
          .selectFrom("episode_monitor_origins")
          .select("origin")
          .where("episode_identity_id", "=", ep)
          .executeTakeFirstOrThrow()
      ).origin
    ).toBe("reapply");
    const epochBeforeRepeat = await db()
      .selectFrom("series_native_monitor_revisions")
      .selectAll()
      .where("series_identity_id", "=", owner)
      .executeTakeFirstOrThrow();
    expect(
      await unmonitorDeletedAfterMissing(db(), [asset], async (trx) =>
        Boolean(await runtime.authorizeDatabaseMutation(trx, "library.unmonitor-deleted"))
      )
    ).toEqual({ movies: [], episodes: [] });
    expect(
      await db()
        .selectFrom("series_native_monitor_revisions")
        .selectAll()
        .where("series_identity_id", "=", owner)
        .executeTakeFirstOrThrow()
    ).toEqual(epochBeforeRepeat);
    await setSeriesSlotMonitoring(db(), owner, "uhd", true, 0, [
      { seasonNumber: 2, monitored: true },
    ]);
    expect((await episodeFlags(owner))["2x1"]).toBe(0);
    await call("PUT", "/library/unmonitor-deleted", { movies: false, episodes: false });
  });
  async function movieWithFile(title: string, present: boolean[]) {
    const movieId = await new MovieRepository(db()).create({ title });
    const editionId = randomUUID();
    await db()
      .insertInto("movie_editions")
      .values({
        id: editionId,
        movie_identity_id: movieId,
        name: null,
        is_default: 1,
        created_at: nowIso(),
      })
      .execute();
    const assets: string[] = [];
    for (const isPresent of present) {
      const asset = await fileAsset(path.join(tmp, `${randomUUID()}.mkv`), !isPresent);
      await db()
        .insertInto("movie_edition_files")
        .values({ edition_id: editionId, file_asset_id: asset })
        .execute();
      assets.push(asset);
    }
    return { movieId, assets };
  }
  const monitored = async (table: "movies" | "episodes", id: string) =>
    (
      await db()
        .selectFrom(table)
        .select("monitored")
        .where("identity_id", "=", id)
        .executeTakeFirstOrThrow()
    ).monitored;
  const authorize = (trx: Parameters<Runtime["authorizeDatabaseMutation"]>[0]) =>
    runtime.authorizeDatabaseMutation(trx, "library.unmonitor-deleted").then(Boolean);

  it("is off by default and only unmonitors items with no remaining present file", async () => {
    expect((await call("GET", "/library/unmonitor-deleted")).json()).toEqual({
      movies: false,
      episodes: false,
    });
    const lone = await movieWithFile("Lone file", [false]);
    const off = await unmonitorDeletedAfterMissing(db(), lone.assets, authorize);
    expect(off).toMatchObject({ skipped: "disabled", movies: [] });
    expect(await monitored("movies", lone.movieId)).toBe(1);

    expect(
      (
        await call(
          "PUT",
          "/library/unmonitor-deleted",
          { movies: true, episodes: true },
          userCookie
        )
      ).statusCode
    ).toBe(403);
    const saved = await call("PUT", "/library/unmonitor-deleted", {
      movies: true,
      episodes: false,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const kept = await movieWithFile("Second copy", [false, true]);
    const { seriesId, ids } = await seedSeries();
    const episodeAsset = (
      await db()
        .selectFrom("episode_file_mappings")
        .select("file_asset_id")
        .where("episode_identity_id", "=", ids["1x1"]!)
        .executeTakeFirstOrThrow()
    ).file_asset_id;
    await db()
      .updateTable("file_assets")
      .set({ missing_since: nowIso() })
      .where("id", "=", episodeAsset)
      .execute();
    const on = await unmonitorDeletedAfterMissing(
      db(),
      [...lone.assets, kept.assets[0]!, episodeAsset],
      authorize
    );
    expect(on).toEqual({ movies: [lone.movieId], episodes: [] });
    expect(await monitored("movies", lone.movieId)).toBe(0);
    expect(await monitored("movies", kept.movieId)).toBe(1);
    expect(await monitored("episodes", ids["1x1"]!)).toBe(1);

    await call("PUT", "/library/unmonitor-deleted", { movies: false, episodes: true });
    expect(await unmonitorDeletedAfterMissing(db(), [episodeAsset], authorize)).toEqual({
      movies: [],
      episodes: [ids["1x1"]!],
    });
    expect((await episodeFlags(seriesId))["1x1"]).toBe(0);
    expect(
      (await call("PUT", "/library/unmonitor-deleted", { movies: "yes", episodes: true }))
        .statusCode
    ).toBe(400);
  });

  it("skips files without a recorded device and trips the bulk fuse instead of mass-unmonitoring", async () => {
    await call("PUT", "/library/unmonitor-deleted", { movies: true, episodes: true });
    const noDevice = await new MovieRepository(db()).create({ title: "No device" });
    const editionId = randomUUID();
    await db()
      .insertInto("movie_editions")
      .values({
        id: editionId,
        movie_identity_id: noDevice,
        name: null,
        is_default: 1,
        created_at: nowIso(),
      })
      .execute();
    const asset = await fileAsset(path.join(tmp, `${randomUUID()}.mkv`), true, null);
    await db()
      .insertInto("movie_edition_files")
      .values({ edition_id: editionId, file_asset_id: asset })
      .execute();
    expect(await unmonitorDeletedAfterMissing(db(), [asset], authorize)).toEqual({
      movies: [],
      episodes: [],
      withoutDevice: 1,
    });
    expect(await monitored("movies", noDevice)).toBe(1);

    const many = await Promise.all(
      Array.from({ length: 26 }, (_, i) => movieWithFile(`Fuse ${i}`, [false]))
    );
    const fused = await unmonitorDeletedAfterMissing(
      db(),
      many.flatMap((m) => m.assets),
      authorize,
      { inventorySize: 1000 }
    );
    expect(fused).toMatchObject({ skipped: "fuse", movies: [], episodes: [] });
    for (const m of many) expect(await monitored("movies", m.movieId)).toBe(1);
    const incident = await db()
      .selectFrom("attention_incidents")
      .select(["kind", "state"])
      .where("id", "=", fused.incidentId!)
      .executeTakeFirstOrThrow();
    expect(incident).toEqual({ kind: "library-unmonitor-deleted-fuse", state: "open" });
    // the share rule: 5 of 20 files is over 10%
    const five = await Promise.all(
      Array.from({ length: 5 }, (_, i) => movieWithFile(`Share ${i}`, [false]))
    );
    expect(
      (
        await unmonitorDeletedAfterMissing(
          db(),
          five.flatMap((m) => m.assets),
          authorize,
          { inventorySize: 20 }
        )
      ).skipped
    ).toBe("fuse");
    expect(
      (
        await unmonitorDeletedAfterMissing(
          db(),
          five.flatMap((m) => m.assets),
          authorize,
          { inventorySize: 100 }
        )
      ).movies
    ).toHaveLength(5);
    await call("PUT", "/library/unmonitor-deleted", { movies: false, episodes: false });
  });

  it("unmonitors from the real integrity scan when on, and never under deny-all", async () => {
    await call("PUT", "/library/unmonitor-deleted", { movies: true, episodes: true });
    const root = runtime.workbench.roots().find((r) => r.id === "library:movie")!.path;
    mkdirSync(root, { recursive: true });
    const scan = async () => {
      const jobId = await runtime.engine.enqueue("library.integrity", null, {});
      await runtime.engine.start();
      for (let i = 0; i < 200; i++) {
        const job = await runtime.engine.get(jobId);
        if (job?.status === "succeeded" || job?.status === "failed") break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const job = await runtime.engine.get(jobId);
      expect(job?.status, JSON.stringify(job)).toBe("succeeded");
      const stored = await db()
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "integrity.lastReport")
        .executeTakeFirstOrThrow();
      return JSON.parse(stored.value) as {
        markedMissing: number;
        unmonitoredDeleted: Record<string, unknown>;
      };
    };
    const place = async (title: string) => {
      const movieId = await new MovieRepository(db()).create({ title });
      const editionId = randomUUID();
      await db()
        .insertInto("movie_editions")
        .values({
          id: editionId,
          movie_identity_id: movieId,
          name: null,
          is_default: 1,
          created_at: nowIso(),
        })
        .execute();
      const filePath = path.join(root, `${title}.mkv`);
      writeFileSync(filePath, "x");
      const asset = await fileAsset(filePath, false, String(statSync(root).dev));
      await db()
        .insertInto("movie_edition_files")
        .values({ edition_id: editionId, file_asset_id: asset })
        .execute();
      return { movieId, filePath };
    };
    const denied = await place("Denied Scan Movie");
    unlinkSync(denied.filePath);
    await denyAll(true);
    try {
      // Owner decision 2026-11-12: the scan itself runs under deny-all and records the missing file,
      // but its unmonitor step is refused there, so the movie stays followed.
      const observed = await scan();
      expect(observed.markedMissing).toBe(1);
      expect(observed.unmonitoredDeleted).toMatchObject({ movies: 0, episodes: 0, skipped: "denied" });
      const asset = (
        await db()
          .selectFrom("file_assets")
          .select("id")
          .where("path", "=", denied.filePath)
          .executeTakeFirstOrThrow()
      ).id;
      await db()
        .updateTable("file_assets")
        .set({ missing_since: nowIso() })
        .where("id", "=", asset)
        .execute();
      expect(await unmonitorDeletedAfterMissing(db(), [asset], authorize)).toMatchObject({
        movies: [],
        skipped: "denied",
      });
    } finally {
      await denyAll(false);
    }
    expect(await monitored("movies", denied.movieId)).toBe(1);

    const gone = await place("Vanished Scan Movie");
    unlinkSync(gone.filePath);
    const report = await scan();
    expect(report.markedMissing).toBe(1);
    expect(report.unmonitoredDeleted).toEqual({ movies: 1, episodes: 0 });
    expect(await monitored("movies", gone.movieId)).toBe(0);
    // The event is the undo list: monitoring is not restored automatically.
    const event = await db()
      .selectFrom("events")
      .select("payload")
      .where("type", "=", "library.unmonitored-deleted")
      .orderBy("occurred_at", "desc")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(event.payload as string)).toMatchObject({
      movies: [gone.movieId],
      episodes: [],
    });
    await call("PUT", "/library/unmonitor-deleted", { movies: false, episodes: false });
  });
});

describe("G7: mass editor", () => {
  /** Preview, then apply with the revisions the preview returned (unknown for failed items). */
  const reviewedEdit = async (body: Record<string, unknown>, as = cookie) => {
    const preview = await call("POST", "/library/mass-edit", { ...body, dryRun: true }, as);
    if (preview.statusCode !== 200) return preview;
    const revisions = Object.fromEntries(
      (body.ids as string[]).map((id) => [
        id,
        (preview.json().results as { id: string; revision?: string }[]).find((r) => r.id === id)
          ?.revision ?? "0".repeat(64),
      ])
    );
    return call("POST", "/library/mass-edit", { ...body, expectedRevisions: revisions }, as);
  };

  it("adds and removes tags, sets series type and reports per-item results", async () => {
    const s1 = await new SeriesRepository(db()).create({ title: "Mass A" });
    const s2 = await new SeriesRepository(db()).create({ title: "Mass B" });
    const legacy = await new SeriesRepository(db()).create({ title: "Mass legacy" });
    await db()
      .updateTable("series")
      .set({ monitor_policy: "not-a-profile-id" })
      .where("identity_id", "=", legacy)
      .execute();
    const tagOf = async (label: string) => {
      const snapshot = (await call("GET", `/library/series/${s1}/tags`)).json();
      const created = await call("POST", `/library/series/${s1}/tags/catalog`, {
        expectedRevision: snapshot.revision,
        label,
      });
      expect(created.statusCode, created.body).toBe(201);
      return created.json().createdTagId as number;
    };
    const hd = await tagOf("hd");
    const kids = await tagOf("kids");
    const unknown = randomUUID();
    const preview = await call("POST", "/library/mass-edit", {
      kind: "series",
      ids: [s1, s2, legacy, unknown],
      dryRun: true,
      tags: { add: [hd, kids] },
      seriesType: "anime",
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ dryRun: true, succeeded: 2, failed: 2 });
    expect(preview.json().results[0].revision).toMatch(/^[0-9a-f]{64}$/);
    expect((await call("GET", `/library/series/${s1}/tags`)).json().selectedTagIds).toEqual([]);
    // An apply without the preview's revisions is refused outright.
    expect(
      (await call("POST", "/library/mass-edit", { kind: "series", ids: [s1], seriesType: "anime" }))
        .statusCode
    ).toBe(400);

    const res = await reviewedEdit({
      kind: "series",
      ids: [s1, s2, legacy, unknown],
      tags: { add: [hd, kids] },
      seriesType: "anime",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ requested: 4, succeeded: 2, failed: 2 });
    expect(res.json().results.map((r: { ok: boolean; code?: string }) => r.code ?? "ok")).toEqual([
      "ok",
      "ok",
      "CONFLICT",
      "NOT_FOUND",
    ]);
    expect(res.json().results[0]).toMatchObject({ tags: "changed", seriesType: "changed" });
    // A failing item is rolled back as a whole: the legacy series got no tags either.
    expect((await call("GET", `/library/series/${legacy}/tags`)).json().selectedTagIds).toEqual([]);
    expect((await call("GET", `/library/series/${s2}/options`)).json()).toMatchObject({
      seriesType: "anime",
    });

    const removed = await reviewedEdit({ kind: "series", ids: [s1], tags: { remove: [kids] } });
    expect(removed.json().results[0]).toMatchObject({ ok: true, tags: "changed" });
    expect((await call("GET", `/library/series/${s1}/tags`)).json().selectedTagIds).toEqual([hd]);
    const again = await reviewedEdit({ kind: "series", ids: [s1], tags: { remove: [kids] } });
    expect(again.json().results[0]).toMatchObject({ ok: true, tags: "unchanged" });
  });

  it("refuses an item whose state changed after the preview (CAS)", async () => {
    const m1 = await new MovieRepository(db()).create({ title: "CAS movie 1" });
    const m2 = await new MovieRepository(db()).create({ title: "CAS movie 2" });
    const body = {
      kind: "movie",
      ids: [m1, m2],
      representationProfile: { representationProfileId: null },
    };
    const preview = (await call("POST", "/library/mass-edit", { ...body, dryRun: true })).json();
    const revisions = Object.fromEntries(
      (preview.results as { id: string; revision: string }[]).map((r) => [r.id, r.revision])
    );
    // m1's tags change in between: only m1 is refused.
    const snapshot = (await call("GET", `/library/movie/${m1}/tags`)).json();
    const tag = (
      await call("POST", `/library/movie/${m1}/tags/catalog`, {
        expectedRevision: snapshot.revision,
        label: "cas",
      })
    ).json().createdTagId as number;
    const fresh = (await call("GET", `/library/movie/${m1}/tags`)).json();
    expect(
      (
        await call("PUT", `/library/movie/${m1}/tags`, {
          expectedRevision: fresh.revision,
          tagIds: [tag],
        })
      ).statusCode
    ).toBe(200);
    const applied = await call("POST", "/library/mass-edit", {
      ...body,
      expectedRevisions: revisions,
    });
    expect(
      applied.json().results.map((r: { ok: boolean; code?: string }) => r.code ?? "ok")
    ).toEqual(["CONFLICT", "ok"]);
  });

  it("assigns a reviewed representation profile to many movies", async () => {
    const profile = await call("POST", "/representation-profiles", {
      name: "Mass 1080p",
      domain: "movie",
      slots: [{ key: "1080p", label: "HD", required: true }],
    });
    expect(profile.statusCode, profile.body).toBe(201);
    const list = (await call("GET", "/representation-profiles?domain=movie")).json().profiles as {
      id: string;
      updatedAt: string;
    }[];
    const reviewed = list.find((p) => p.id === profile.json().id)!;
    const m1 = await new MovieRepository(db()).create({ title: "Mass movie 1" });
    const m2 = await new MovieRepository(db()).create({ title: "Mass movie 2" });
    const unreviewed = await call("POST", "/library/mass-edit", {
      kind: "movie",
      ids: [m1],
      dryRun: true,
      representationProfile: { representationProfileId: reviewed.id },
    });
    expect(unreviewed.statusCode).toBe(400);
    const res = await reviewedEdit({
      kind: "movie",
      ids: [m1, m2],
      representationProfile: {
        representationProfileId: reviewed.id,
        expectedRepresentationProfileUpdatedAt: reviewed.updatedAt,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ succeeded: 2, failed: 0 });
    const rows = await db()
      .selectFrom("movies")
      .select("representation_profile_id")
      .where("identity_id", "in", [m1, m2])
      .execute();
    expect(rows.map((r) => r.representation_profile_id)).toEqual([reviewed.id, reviewed.id]);
    const stale = await call("POST", "/library/mass-edit", {
      kind: "movie",
      ids: [m1],
      dryRun: true,
      representationProfile: {
        representationProfileId: reviewed.id,
        expectedRepresentationProfileUpdatedAt: "2000-01-01T00:00:00.000Z",
      },
    });
    expect(stale.json().results[0]).toMatchObject({ ok: false, code: "CONFLICT" });
    expect(
      (
        await call("POST", "/library/mass-edit", {
          kind: "movie",
          ids: [m1],
          dryRun: true,
          seriesType: "anime",
        })
      ).statusCode
    ).toBe(400);
  });

  it("is admin-only and refuses the batch under deny-all", async () => {
    const s1 = await new SeriesRepository(db()).create({ title: "Mass denied" });
    const body = { kind: "series", ids: [s1], seriesType: "daily" };
    expect((await reviewedEdit(body, userCookie)).statusCode).toBe(403);
    const revision = (await call("POST", "/library/mass-edit", { ...body, dryRun: true })).json()
      .results[0].revision;
    await denyAll(true);
    try {
      expect(
        (
          await call("POST", "/library/mass-edit", {
            ...body,
            expectedRevisions: { [s1]: revision },
          })
        ).statusCode
      ).toBe(503);
      expect(
        (await call("PUT", "/library/unmonitor-deleted", { movies: true, episodes: true }))
          .statusCode
      ).toBe(503);
    } finally {
      await denyAll(false);
    }
    expect((await call("GET", `/library/series/${s1}/options`)).json()).toMatchObject({
      seriesType: "standard",
    });
  });
});
