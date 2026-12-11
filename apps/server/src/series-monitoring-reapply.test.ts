import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  SeriesRepository,
  RepresentationProfileRepository,
  setSeriesSlotMonitoring,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { monitoredUnderMode } from "./services/seriesMonitoringReapply.js";

let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-monitor-reapply-"));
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

async function seed() {
  const db = dbCtx.handle.db;
  const repo = new SeriesRepository(db);
  const seriesId = await repo.create({ title: `Reapply-${randomUUID().slice(0, 6)}` });
  for (const season of [0, 1, 2]) await repo.addSeason(seriesId, season, season > 0);
  const ids: Record<string, string> = {};
  for (const [season, episode, airDate] of [
    [0, 1, "2019-01-01"],
    [1, 1, "2020-01-01"],
    [1, 2, "2020-01-08"],
    [2, 1, "2099-01-01"],
  ] as const)
    ids[`${season}x${episode}`] = await repo.addEpisode(seriesId, {
      seasonNumber: season,
      episodeNumber: episode,
      airDate,
      monitored: true,
    });
  // S01E01 has a present file.
  const fileId = randomUUID();
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id: fileId,
      path: path.join(tmp, `${fileId}.mkv`),
      size_bytes: 1,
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
  await db
    .insertInto("episode_file_mappings")
    .values({ episode_identity_id: ids["1x1"]!, file_asset_id: fileId })
    .execute();
  return { seriesId, ids };
}

const review = (id: string, mode: string) =>
  app.inject({
    method: "GET",
    url: `/api/v1/series/${id}/monitoring-review?mode=${mode}`,
    headers: { cookie },
  });
const apply = (id: string, body: unknown) =>
  app.inject({
    method: "POST",
    url: `/api/v1/series/${id}/monitoring-apply`,
    headers: { cookie },
    payload: body as never,
  });
const flags = async (seriesId: string) =>
  Object.fromEntries(
    (
      await dbCtx.handle.db
        .selectFrom("episodes")
        .select(["season_number", "episode_number", "monitored"])
        .where("series_identity_id", "=", seriesId)
        .execute()
    ).map((r) => [`${r.season_number}x${r.episode_number}`, r.monitored])
  );

describe("series monitoring reapplication", () => {
  it("refuses a reviewed apply after native OFF/ON ABA and bumps persona revisions on reapply", async () => {
    const { seriesId } = await seed(),
      db = dbCtx.handle.db;
    const profile = await new RepresentationProfileRepository(db).create({
      name: "Native CAS slot",
      domain: "series",
      slots: [
        {
          key: "hd",
          label: "HD",
          rootFolderId: null,
          qualityProfileId: null,
          clientTag: null,
          required: true,
        },
      ],
    });
    await db
      .updateTable("series")
      .set({ representation_profile_id: profile })
      .where("identity_id", "=", seriesId)
      .execute();
    await setSeriesSlotMonitoring(db, seriesId, "hd", true, 0);
    const before = (await review(seriesId, "lastSeason")).json();
    const repo = new SeriesRepository(db);
    await repo.setSeasonMonitored(seriesId, 1, false);
    await repo.setSeasonMonitored(seriesId, 1, true);
    expect(
      (
        await apply(seriesId, {
          version: 1,
          mode: "lastSeason",
          expectedRevision: before.revision,
          reviewToken: before.reviewToken,
        })
      ).statusCode
    ).toBe(409);
    const current = (await review(seriesId, "lastSeason")).json();
    expect(
      (
        await apply(seriesId, {
          version: 1,
          mode: "lastSeason",
          expectedRevision: current.revision,
          reviewToken: current.reviewToken,
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await db
          .selectFrom("series_slot_monitor_intents")
          .select("revision")
          .where("series_identity_id", "=", seriesId)
          .where("slot_key", "=", "hd")
          .executeTakeFirstOrThrow()
      ).revision
    ).toBe(4);
    await setSeriesSlotMonitoring(db, seriesId, "hd", true, 4, [
      { seasonNumber: 1, monitored: true },
    ]);
    expect((await flags(seriesId))["1x1"]).toBe(0);
    expect((await flags(seriesId))["1x2"]).toBe(0);
  });
  it("previews and applies the last-season mode, leaving specials untouched", async () => {
    const { seriesId } = await seed();
    const reviewed = await review(seriesId, "lastSeason");
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const body = reviewed.json();
    expect(body).toMatchObject({
      episodes: 3,
      toMonitor: 0,
      toUnmonitor: 2,
      unmonitoredWithFiles: 1,
    });
    expect(body.sampleUnmonitor.map((e: { code: string }) => e.code)).toEqual(["S01E01", "S01E02"]);
    expect(body.seasonChanges).toEqual([{ season: 1, monitored: false }]);
    const result = await apply(seriesId, {
      version: 1,
      mode: "lastSeason",
      expectedRevision: body.revision,
      reviewToken: body.reviewToken,
    });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ monitored: 0, unmonitored: 2, seasonsChanged: 1 });
    expect(await flags(seriesId)).toEqual({ "0x1": 1, "1x1": 0, "1x2": 0, "2x1": 1 });
  });

  it("keeps every regular season monitored under future, so later episodes inherit it", async () => {
    const { seriesId } = await seed();
    const body = (await review(seriesId, "future")).json();
    // Season 1 has only aired episodes, but TMDB may add more later: its flag stays monitored.
    expect(body.seasonChanges).toEqual([]);
    expect(body).toMatchObject({ toMonitor: 0, toUnmonitor: 2 });
  });

  it("refuses an outdated or forged review", async () => {
    const { seriesId, ids } = await seed();
    const body = (await review(seriesId, "missing")).json();
    expect(body.toUnmonitor).toBe(1); // S01E01 has a file
    await dbCtx.handle.db
      .updateTable("episodes")
      .set({ monitored: 0 })
      .where("identity_id", "=", ids["2x1"]!)
      .execute();
    const stale = await apply(seriesId, {
      version: 1,
      mode: "missing",
      expectedRevision: body.revision,
      reviewToken: body.reviewToken,
    });
    expect(stale.statusCode).toBe(409);
    const fresh = (await review(seriesId, "missing")).json();
    const forged = await apply(seriesId, {
      version: 1,
      mode: "missing",
      expectedRevision: fresh.revision,
      reviewToken: "0".repeat(64),
    });
    expect(forged.statusCode).toBe(409);
  });

  it("assigns each mode's flag by its rule", () => {
    const seasons = { first: 1, last: 3 };
    const today = "2026-10-23";
    const ep = (season: number, airDate: string | null, hasFile = false) => ({
      season,
      airDate,
      hasFile,
    });
    expect(monitoredUnderMode("future", ep(1, "2026-10-23"), seasons, today)).toBe(true);
    expect(monitoredUnderMode("future", ep(1, "2026-10-22"), seasons, today)).toBe(false);
    expect(monitoredUnderMode("future", ep(1, null), seasons, today)).toBe(false);
    expect(monitoredUnderMode("missing", ep(1, null, true), seasons, today)).toBe(false);
    expect(monitoredUnderMode("firstSeason", ep(1, null), seasons, today)).toBe(true);
    expect(monitoredUnderMode("firstSeason", ep(2, null), seasons, today)).toBe(false);
    expect(monitoredUnderMode("none", ep(3, null), seasons, today)).toBe(false);
  });
});
