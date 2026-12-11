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

const TARGET: DecisionTarget = {
  resourceRef: "movie:matrix",
  domain: "movie",
  title: "The Matrix",
  year: 1999,
};

function group(suffix: string, protocol: "torrent" | "usenet" = "torrent"): ReleaseGroup {
  const title = `The.Matrix.1999.${suffix}`;
  const source: RawRelease = {
    indexerId: "fixture",
    indexerName: "Fixture",
    protocol,
    title,
    guid: title,
    downloadUrl: "https://fixture.invalid/release",
    magnetUrl: null,
    infohash: "ab".repeat(20),
    sizeBytes: 1024,
    publishDate: new Date(Date.now() - 10 * 60_000).toISOString(),
    seeders: 5,
    leechers: 0,
    categories: [2000],
    flags: [],
  };
  return {
    key: title,
    title,
    sizeBytes: source.sizeBytes,
    infohash: source.infohash,
    bestSeeders: source.seeders,
    sources: [source],
  };
}

function policy(overrides: Partial<DecisionPolicy> = {}): DecisionPolicy {
  return {
    profileId: "revision-fixture",
    allowedQualities: ["WEBDL-720p", "WEBDL-1080p"],
    cutoff: "WEBDL-1080p",
    upgradesAllowed: true,
    minFormatScore: 0,
    cutoffFormatScore: null,
    formatScores: {},
    sizeLimits: {},
    minimumSeeders: 0,
    delay: {
      preferredProtocol: "either",
      torrentDelayMinutes: 222,
      usenetDelayMinutes: 222,
      bypassAboveFormatScore: null,
    },
    formats: [],
    ...overrides,
  };
}

const held = (suffix: string, delay: Partial<DecisionPolicy["delay"]>, protocol: "torrent" | "usenet" = "torrent") => {
  const base = policy();
  const engine = new DecisionEngine(dbCtx.handle.db);
  return engine.evaluate([group(suffix, protocol)], TARGET, { ...base, delay: { ...base.delay, ...delay } })[0]!.pending;
};

describe("delay bypass if highest quality", () => {
  it("holds every release while the rule is off", () => {
    expect(held("1080p.WEB-DL.x264-GRP", {})).toBe(true);
  });

  it("grabs the profile's highest allowed quality at once and keeps holding lower ones", () => {
    expect(held("1080p.WEB-DL.x264-GRP", { bypassIfHighestQuality: true })).toBe(false);
    expect(held("720p.WEB-DL.x264-GRP", { bypassIfHighestQuality: true })).toBe(true);
  });

  it("only bypasses on the preferred protocol", () => {
    expect(held("1080p.WEB-DL.x264-GRP", { bypassIfHighestQuality: true, preferredProtocol: "usenet" })).toBe(true);
    expect(held("1080p.WEB-DL.x264-GRP", { bypassIfHighestQuality: true, preferredProtocol: "usenet" }, "usenet")).toBe(false);
  });
});
