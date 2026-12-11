import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import {
  detectComeback,
  looksAbandoned,
  missingSince,
  nearlyComplete,
  pickProfile,
} from "./services/libraryInsights.js";
import { runSeriesTrialFollow, trialMet } from "./services/seriesTrialFollow.js";
import { watchOrderPriorities } from "./services/watchOrder.js";
import { notificationGroupFor } from "./services/notificationGroups.js";

describe("library insight decisions", () => {
  it("FE008: a followed running series is abandoned after half a year with new episodes", () => {
    const now = new Date("2026-11-10T00:00:00Z");
    const base = { monitored: true, status: "continuing", lastPlayedAt: "2026-03-01T00:00:00Z", arrivedSince: 2 };
    expect(looksAbandoned(base, now)).toBe(true);
    expect(looksAbandoned({ ...base, arrivedSince: 0 }, now)).toBe(false);
    expect(looksAbandoned({ ...base, status: "ended" }, now)).toBe(false);
    expect(looksAbandoned({ ...base, monitored: false }, now)).toBe(false);
    expect(looksAbandoned({ ...base, lastPlayedAt: "2026-10-01T00:00:00Z" }, now)).toBe(false);
    expect(looksAbandoned({ ...base, lastPlayedAt: null }, now)).toBe(false);
  });

  it("FE018: a new season after a long break is a comeback until it is followed", () => {
    const seasons = [
      { season: 1, firstAir: "2015-01-01", lastAir: "2015-03-01", monitored: true },
      { season: 2, firstAir: "2016-01-01", lastAir: "2016-03-01", monitored: true },
      { season: 3, firstAir: "2026-12-01", lastAir: "2027-01-01", monitored: false },
    ];
    expect(detectComeback(seasons, true, "2026-11-10")).toMatchObject({ season: 3 });
    expect(detectComeback(seasons.map((s) => ({ ...s, monitored: true })), true, "2026-11-10")).toBeNull();
    // the series itself unfollowed counts as not followed
    expect(detectComeback(seasons.map((s) => ({ ...s, monitored: true })), false, "2026-11-10")).not.toBeNull();
    // an ordinary yearly season is not a comeback
    expect(
      detectComeback(
        [seasons[0]!, { season: 2, firstAir: "2015-09-01", lastAir: "2015-10-01", monitored: false }],
        true,
        "2015-09-10"
      )
    ).toBeNull();
    // a comeback that started long ago is no longer news
    expect(detectComeback(seasons, true, "2027-09-01")).toBeNull();
    // announced without a date
    expect(
      detectComeback([...seasons.slice(0, 2), { season: 3, firstAir: null, lastAir: null, monitored: false }], true, "2026-11-10")
    ).toMatchObject({ season: 3, firstAir: null });
  });

  it("FE044 / FE058 / FE019 helpers", () => {
    expect(nearlyComplete(2, 3)).toBe(true);
    expect(nearlyComplete(1, 3)).toBe(true);
    expect(nearlyComplete(1, 4)).toBe(false);
    expect(nearlyComplete(0, 2)).toBe(false);
    expect(nearlyComplete(3, 3)).toBe(false);
    expect(missingSince("2020-01-01", "2024-05-01T10:00:00Z")).toBe("2024-05-01");
    expect(missingSince("2025-02-01", "2024-05-01T10:00:00Z")).toBe("2025-02-01");
    const rows = [
      { profileId: "hd", genres: ["Drama"], year: 2012 },
      { profileId: "hd", genres: ["Drama"], year: 2015 },
      { profileId: "uhd", genres: ["Drama"], year: 2018 },
      { profileId: "hd", genres: ["Drama"], year: 2019 },
      { profileId: "uhd", genres: ["Animation"], year: 2014 },
    ];
    expect(pickProfile(rows, { genres: ["Drama"], year: 2016 })).toEqual({ profileId: "hd", matches: 3, sample: 4 });
    expect(pickProfile(rows, { genres: ["Animation"], year: 2016 })).toBeNull();
    // a tie is no suggestion
    expect(pickProfile(rows.slice(1, 4).concat([{ profileId: "uhd", genres: ["Drama"], year: 2011 }]), { genres: [], year: 2015 })).toBeNull();
  });

  it("FE007: the trial switches after the threshold or a whole shorter season", () => {
    expect(trialMet({ season: 1, watched: 3, episodes: 10 }, 3)).toBe(true);
    expect(trialMet({ season: 1, watched: 2, episodes: 10 }, 3)).toBe(false);
    expect(trialMet({ season: 1, watched: 2, episodes: 2 }, 3)).toBe(true);
    expect(trialMet({ season: null, watched: 0, episodes: 0 }, 3)).toBe(false);
    expect(trialMet({ season: 1, watched: 0, episodes: 0 }, 3)).toBe(false);
  });

  it("FE011: the episodes right after the watch position get the highest search priority", () => {
    const episodes = [1, 2, 3, 4].map((episode) => ({ id: `e${episode}`, season: 1, episode }));
    const priorities = watchOrderPriorities([...episodes, { id: "s1", season: 0, episode: 1 }], new Set(["e1", "e2"]));
    expect(priorities.get("e3")).toBe(9);
    expect(priorities.get("e4")).toBe(8);
    expect(priorities.get("e1")).toBe(0);
    expect(priorities.get("s1")).toBe(0);
    // no evidence: the backlog starts at the beginning
    expect(watchOrderPriorities(episodes, new Set()).get("e1")).toBe(9);
  });
});

describe("insight routes", () => {
  let app: FastifyInstance;
  let dbCtx: TestDbContext;
  let runtime: Runtime;
  let tmp: string;
  let cookie: string;
  let showId: string;
  let comebackId: string;
  const episodes: string[] = [];

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-insights-"));
    dbCtx = await createSqliteTestDb();
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
    runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
    app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const db = dbCtx.handle.db;
    const now = new Date().toISOString();
    const series = new SeriesRepository(db);
    const asset = (id: string, created = now) =>
      db
        .insertInto("file_assets")
        .values({
          id,
          path: `/Series/${id}.mkv`,
          size_bytes: 10,
          mtime: now,
          media_info: null,
          discovered_at: now,
          verified_at: now,
          missing_since: null,
          created_at: created,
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
      .insertInto("integrations")
      .values({
        id: "plex-1",
        kind: "plex",
        name: "Plex",
        settings: JSON.stringify({ url: "http://plex.local:32400" }),
        enabled: 1,
        last_health: null,
        last_health_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    showId = await series.create({ title: "Severance", year: 2022, status: "continuing", monitored: true });
    await series.addSeason(showId, 1, true);
    await series.addSeason(showId, 2, false);
    for (const [season, episode] of [[1, 1], [1, 2], [1, 3], [1, 4], [2, 1]] as const) {
      const id = await series.addEpisode(showId, {
        seasonNumber: season,
        episodeNumber: episode,
        monitored: season === 1,
        airDate: `202${season}-0${episode}-01`,
      });
      episodes.push(id);
      if (season === 1) {
        await asset(`sev-${episode}`);
        await db.insertInto("episode_file_mappings").values({ episode_identity_id: id, file_asset_id: `sev-${episode}` }).execute();
      }
    }
    for (const episode of [1, 2, 3])
      await db
        .insertInto("media_server_play_states")
        .values({
          integration_id: "plex-1",
          file_asset_id: `sev-${episode}`,
          played: 1,
          last_played_at: `2026-11-0${episode}T20:00:00.000Z`,
          observed_at: now,
          file_size_bytes: 10,
          file_mtime: now,
        })
        .execute();
    // a comeback: two old seasons owned, a new unfollowed season announced
    comebackId = await series.create({ title: "Comeback Show", year: 2010, status: "continuing", monitored: true });
    await series.addSeason(comebackId, 1, true);
    await series.addSeason(comebackId, 2, false);
    const old = await series.addEpisode(comebackId, { seasonNumber: 1, episodeNumber: 1, monitored: true, airDate: "2011-01-01" });
    await series.addEpisode(comebackId, { seasonNumber: 2, episodeNumber: 1, monitored: false, airDate: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10) });
    await asset("cb-1");
    await db.insertInto("episode_file_mappings").values({ episode_identity_id: old, file_asset_id: "cb-1" }).execute();
    await new MovieRepository(db).create({ title: "Lonely Movie", year: 2001, monitored: true });
  });

  afterAll(async () => {
    await app?.close();
    await runtime?.stop?.();
    await dbCtx?.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  const get = async (url: string) => {
    const response = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as Record<string, unknown> & Record<string, never>;
  };

  it("reports comebacks and the backlog on Start, without consumer continue-watching", async () => {
    const home = (await get("/api/v1/insights/home")) as unknown as {
      comebacks: { seriesId: string; season: number }[];
      backlog: { episodes: number; movies: number };
    };
    // continue watching belongs to the media server / Seerr (confirmed owner boundary)
    expect(home).not.toHaveProperty("continueWatching");
    expect(home).not.toHaveProperty("mediaServers");
    expect(home.comebacks).toEqual([expect.objectContaining({ seriesId: comebackId, season: 2 })]);
    expect(home.backlog.episodes).toBe(0);
    expect(home.backlog.movies).toBeGreaterThanOrEqual(0);
  });

  it("lists watch history for a title and refuses a non-admin read", async () => {
    const title = (await get(`/api/v1/insights/title/series/${showId}`)) as unknown as {
      watchHistory: { playedCount: number; entries: { label: string; current: boolean }[] };
      trial: { enabled: boolean; progress: { season: number; watched: number } };
    };
    expect(title).not.toHaveProperty("moreLikeThis");
    expect(title.watchHistory.playedCount).toBe(3);
    expect(title.watchHistory.entries[0]).toMatchObject({ label: "S01E03", current: true });
    expect(title.trial).toMatchObject({ enabled: false, progress: { season: 1, watched: 3 } });
    const anonymous = await app.inject({ method: "GET", url: `/api/v1/insights/title/series/${showId}` });
    expect(anonymous.statusCode).toBe(401);
  });

  it("FE007: a trial series follows everything once season 1 was watched", async () => {
    const put = await app.inject({
      method: "PUT",
      url: `/api/v1/series/${showId}/trial-follow`,
      headers: { cookie },
      payload: { enabled: true, threshold: 3 },
    });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json()).toMatchObject({ enabled: true, threshold: 3 });
    const db = dbCtx.handle.db;
    const events: string[] = [];
    const result = await runSeriesTrialFollow(db, {
      authorize: async () => {},
      appendEvent: async (type) => {
        events.push(type);
      },
    });
    expect(result).toMatchObject({ followed: 1, failed: 0 });
    expect(events).toEqual(["series.trial-followed"]);
    const season2 = await db
      .selectFrom("episodes")
      .select("monitored")
      .where("identity_id", "=", episodes[4]!)
      .executeTakeFirstOrThrow();
    expect(Number(season2.monitored)).toBe(1);
    const row = await db.selectFrom("series_trial_follows").selectAll().executeTakeFirstOrThrow();
    expect(row.state).toBe("followed");
  });

  it("FE066: an episode import groups under its series", async () => {
    expect(await notificationGroupFor(dbCtx.handle.db, `episode:${episodes[0]}`)).toEqual({
      ref: `series:${showId}`,
      title: "Severance",
      unit: "episode",
    });
    expect(await notificationGroupFor(dbCtx.handle.db, "movie:x")).toBeUndefined();
  });

  it("FE019: no suggestion without enough similar titles", async () => {
    const result = (await get("/api/v1/insights/profile-suggestion?domain=series&year=2022")) as unknown as {
      suggestion: unknown;
    };
    expect(result.suggestion).toBeNull();
  });
});
