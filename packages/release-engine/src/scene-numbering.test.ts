import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { RawRelease, ReleaseGroup } from "@mediarr/indexers";
import { DecisionEngine, type DecisionPolicy, type DecisionTarget } from "./decision.js";

let dbCtx: TestDbContext;
beforeEach(async () => {
  dbCtx = await createSqliteTestDb();
});
afterEach(async () => {
  await dbCtx.cleanup();
});

function group(
  title: string,
  overrides: Partial<ReleaseGroup & { seeders: number; publishDate: string }> = {}
): ReleaseGroup {
  const source: RawRelease = {
    indexerId: "i1",
    indexerName: "Idx",
    title,
    guid: randomUUID(),
    downloadUrl: "https://x/dl.torrent",
    magnetUrl: null,
    infohash: "ab".repeat(20),
    sizeBytes: overrides.sizeBytes ?? 8 * 1024 ** 3,
    publishDate: overrides.publishDate ?? new Date(Date.now() - 86_400_000).toISOString(),
    seeders: overrides.seeders ?? 50,
    leechers: 5,
    categories: [2000],
    flags: [],
    protocol: "torrent",
  };
  return {
    key: title,
    title,
    sizeBytes: source.sizeBytes,
    infohash: source.infohash,
    bestSeeders: source.seeders,
    sources: [source],
    ...overrides,
  };
}

function policy(overrides: Partial<DecisionPolicy> = {}): DecisionPolicy {
  return {
    profileId: "p1",
    allowedQualities: [
      "WEBDL-720p",
      "HDTV-1080p",
      "WEBRip-1080p",
      "WEBDL-1080p",
      "Bluray-1080p",
      "Remux-1080p",
      "WEBDL-2160p",
      "Bluray-2160p",
      "Remux-2160p",
    ],
    cutoff: "WEBDL-1080p",
    upgradesAllowed: true,
    minFormatScore: 0,
    cutoffFormatScore: null,
    formatScores: {},
    sizeLimits: {},
    minimumSeeders: 0,
    delay: {
      preferredProtocol: "either",
      torrentDelayMinutes: 0,
      usenetDelayMinutes: 0,
      bypassAboveFormatScore: null,
    },
    formats: [],
    ...overrides,
  };
}

/** Master TODO 272 — scene numbering (TheXEM) is accepted alongside TVDB numbering. */
const EPISODE: DecisionTarget = {
  resourceRef: "episode:e13",
  domain: "series",
  title: "Fixture Anime",
  season: 1,
  episode: 13,
  absoluteEpisode: 13,
};

it("requires the selected provider absolute episode and refuses DVD aired/date/scene bypasses", async () => {
  const engine = new DecisionEngine(dbCtx.handle.db);
  const absolute: DecisionTarget = { resourceRef: "episode:provider13", domain: "series", title: "Fixture Anime", episodeOrderMode: "absolute", episodeOrderRevision: "reviewed", absoluteEpisode: 13 };
  const wrong = await engine.evaluate([group("Fixture.Anime.014.1080p.WEB-DL-GRP")], absolute, policy());
  expect(wrong[0]!.rejections).toContain("release does not cover the selected provider absolute episode");
  const right = await engine.evaluate([group("Fixture.Anime.013.1080p.WEB-DL-GRP")], absolute, policy());
  expect(right[0]!.rejections).not.toContain("release does not cover the selected provider absolute episode");
  expect(right[0]!.accepted).toBe(true);
  const dvd = { ...EPISODE, episodeOrderMode: "dvd" as const, season: 1, episode: 2, airDate: "2026-01-01", sceneSeason: 1, sceneEpisode: 1, absoluteEpisode: 1 };
  const result = await engine.evaluate([group("Fixture.Anime.S01E01.2026.01.01.1080p.WEB-DL-GRP")], dvd, policy());
  expect(result[0]!.rejections).toContain("release does not cover S01E02");
});

describe("scene numbering", () => {
  it("accepts the scene season/episode only when the mapping says so", () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const scene = group("Fixture.Anime.S02E01.1080p.WEB-DL.x264-GRP");
    expect(engine.evaluate([scene], EPISODE, policy())[0]!.accepted).toBe(false);
    expect(
      engine.evaluate([scene], { ...EPISODE, sceneSeason: 2, sceneEpisode: 1 }, policy())[0]
    ).toMatchObject({ accepted: true });
    // the TVDB numbering keeps working with a mapping present
    const tvdb = group("Fixture.Anime.S01E13.1080p.WEB-DL.x264-GRP");
    expect(
      engine.evaluate([tvdb], { ...EPISODE, sceneSeason: 2, sceneEpisode: 1 }, policy())[0]!
        .accepted
    ).toBe(true);
    // a different scene episode is still rejected
    const other = group("Fixture.Anime.S02E02.1080p.WEB-DL.x264-GRP");
    expect(
      engine.evaluate([other], { ...EPISODE, sceneSeason: 2, sceneEpisode: 1 }, policy())[0]!
        .accepted
    ).toBe(false);
  });

  it("rejects a TVDB-numbered match that scene numbering assigns to another episode", () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    // target TVDB S02E01, but scene S02E01 is TVDB S01E13: "S02E01" may be either episode
    const target: DecisionTarget = {
      ...EPISODE,
      resourceRef: "episode:s2e1",
      season: 2,
      episode: 1,
      absoluteEpisode: 14,
      sceneSeason: 2,
      sceneEpisode: 2,
      sceneNumberingConflict: true,
    };
    const ambiguous = engine.evaluate([group("Fixture.Anime.S02E01.1080p.WEB-DL.x264-GRP")], target, policy())[0]!;
    expect(ambiguous.accepted).toBe(false);
    expect(ambiguous.rejections.join(" ")).toMatch(/ambiguous/);
    // its own scene number is unambiguous
    expect(
      engine.evaluate([group("Fixture.Anime.S02E02.1080p.WEB-DL.x264-GRP")], target, policy())[0]!.accepted
    ).toBe(true);
  });

  it("accepts a scene absolute number for absolute-only releases", () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const absolute = group("Fixture.Anime.14.1080p.WEB-DL.x264-GRP");
    expect(engine.evaluate([absolute], EPISODE, policy())[0]!.accepted).toBe(false);
    expect(
      engine.evaluate([absolute], { ...EPISODE, sceneAbsolute: 14 }, policy())[0]!.accepted
    ).toBe(true);
  });
});
