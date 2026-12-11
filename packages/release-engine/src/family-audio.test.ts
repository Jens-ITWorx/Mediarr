import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import type { RawRelease, ReleaseGroup } from "@mediarr/indexers";
import { DecisionEngine, type DecisionPolicy, type DecisionTarget } from "./decision.js";
import { FAMILY_AUDIO_FORMAT_ID, FAMILY_AUDIO_SETTING, isFamilyTitle, parseFamilyAudioScore } from "./family-audio.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

function group(title: string): ReleaseGroup {
  const source: RawRelease = {
    indexerId: "i1", indexerName: "Idx", title, guid: randomUUID(), downloadUrl: "https://x/dl.torrent", magnetUrl: null,
    infohash: null, sizeBytes: 8 * 1024 ** 3, publishDate: new Date(Date.now() - 86_400_000).toISOString(),
    seeders: 50, leechers: 5, categories: [2000], flags: [], protocol: "torrent",
  };
  return { key: title, title, sizeBytes: source.sizeBytes, infohash: null, bestSeeders: 50, sources: [source] };
}
const policy: DecisionPolicy = {
  profileId: "p1", allowedQualities: ["WEBDL-1080p", "Bluray-1080p"], cutoff: "Bluray-1080p", upgradesAllowed: true,
  minFormatScore: 0, cutoffFormatScore: null, formatScores: {}, sizeLimits: {}, minimumSeeders: 0,
  delay: { preferredProtocol: "either", torrentDelayMinutes: 0, usenetDelayMinutes: 0, bypassAboveFormatScore: null }, formats: [],
};
const groups = () => [group("Frozen.2013.1080p.BluRay.x264-ENG"), group("Frozen.2013.DUTCH.1080p.BluRay.x264-NL")];

async function seed(movieId: string, genres: string[]) {
  const now = nowIso();
  await ctx.handle.db.insertInto("media_identities").values({ id: movieId, kind: "movie", created_at: now, updated_at: now }).execute();
  await ctx.handle.db.insertInto("metadata_fields").values({ identity_id: movieId, field: "genres", value: JSON.stringify(genres), source_provider: "tmdb",
    source_id: null, fetched_at: now, confidence: 1, locked: 0, locked_at: null, stale: 0 }).execute();
}

describe("FE022 family titles prefer Dutch audio (opt-in)", () => {
  it("parses the setting and genres conservatively", () => {
    expect(parseFamilyAudioScore(null)).toBeNull();
    expect(parseFamilyAudioScore("0")).toBeNull();
    expect(parseFamilyAudioScore("-5")).toBeNull();
    expect(parseFamilyAudioScore("250")).toBe(250);
    expect(isFamilyTitle(["Animation", "Comedy"])).toBe(true);
    expect(isFamilyTitle([" family "])).toBe(true);
    expect(isFamilyTitle(["Drama"])).toBe(false);
  });

  it("leaves the decision unchanged while the setting is off", async () => {
    const movieId = randomUUID();
    await seed(movieId, ["Animation", "Family"]);
    const target: DecisionTarget = { resourceRef: `movie:${movieId}`, domain: "movie", title: "Frozen", year: 2013 };
    const { candidates, effectivePolicy } = await new DecisionEngine(ctx.handle.db).evaluateCurrent(groups(), target, policy);
    expect(effectivePolicy.formats).toEqual([]);
    expect(effectivePolicy.formatScores).toEqual({});
    expect(candidates.every((candidate) => candidate.formatScore === 0)).toBe(true);
  });

  it("adds the Dutch-audio bonus only to family titles once switched on", async () => {
    await ctx.handle.db.insertInto("app_settings").values({ key: FAMILY_AUDIO_SETTING, value: "500", updated_at: nowIso() }).execute();
    const family = randomUUID(), drama = randomUUID();
    await seed(family, ["Animation"]);
    await seed(drama, ["Drama"]);
    const engine = new DecisionEngine(ctx.handle.db);
    const familyDecision = await engine.decide(groups(), { resourceRef: `movie:${family}`, domain: "movie", title: "Frozen", year: 2013 }, policy);
    expect(familyDecision.winner?.title).toContain("DUTCH");
    expect(familyDecision.winner?.formatScore).toBe(500);
    const dramaRun = await engine.evaluateCurrent(groups(), { resourceRef: `movie:${drama}`, domain: "movie", title: "Frozen", year: 2013 }, policy);
    expect(dramaRun.effectivePolicy.formats.some((format) => format.id === FAMILY_AUDIO_FORMAT_ID)).toBe(false);
    // non-video domains are never touched
    const book = await engine.evaluateCurrent([], { resourceRef: `book:${family}`, domain: "book", title: "Frozen" }, policy);
    expect(book.effectivePolicy.formats).toEqual([]);
  });
});
