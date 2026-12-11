import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { RawRelease, ReleaseGroup } from "@mediarr/indexers";
import { DecisionEngine, type DecisionPolicy, type DecisionTarget } from "./decision.js";
import type { ReleaseRevision } from "./revision.js";

let dbCtx: TestDbContext;
beforeEach(async () => {
  dbCtx = await createSqliteTestDb();
});
afterEach(async () => {
  await dbCtx.cleanup();
});

const BASE_REVISION: ReleaseRevision = {
  proper: false,
  repack: false,
  real: false,
  version: 1,
};

const TARGET: DecisionTarget = {
  resourceRef: "movie:matrix",
  domain: "movie",
  title: "The Matrix",
  year: 1999,
};

function group(suffix: string): ReleaseGroup {
  const title = `The.Matrix.1999.${suffix}`;
  const source: RawRelease = {
    indexerId: "fixture",
    indexerName: "Fixture",
    protocol: "torrent",
    title,
    guid: title,
    downloadUrl: "https://fixture.invalid/release",
    magnetUrl: null,
    infohash: "ab".repeat(20),
    sizeBytes: 1024,
    publishDate: null,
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
      torrentDelayMinutes: 0,
      usenetDelayMinutes: 0,
      bypassAboveFormatScore: null,
    },
    formats: [],
    ...overrides,
  };
}

function belowCutoffTarget(currentRevisions?: (ReleaseRevision | null)[]): DecisionTarget {
  return {
    ...TARGET,
    currentQuality: "WEBDL-720p",
    currentFormatScore: 0,
    ...(currentRevisions === undefined ? {} : { currentRevisions }),
  };
}

describe("revision-aware equal-quality upgrades", () => {
  it.each([
    {
      name: "REPACK to the same REPACK",
      release: "720p.WEB-DL.REPACK.x264-GRP",
      installed: { ...BASE_REVISION, repack: true },
    },
    {
      name: "PROPER to the same PROPER",
      release: "PROPER.720p.WEB-DL.x264-GRP",
      installed: { ...BASE_REVISION, proper: true },
    },
    {
      name: "REAL to the same REAL",
      release: "REAL.720p.WEB-DL.x264-GRP",
      installed: { ...BASE_REVISION, real: true },
    },
    {
      name: "v2 to v1",
      release: "720p.WEB-DL.x264-GRP.v1",
      installed: { ...BASE_REVISION, version: 2 },
    },
  ])("does not treat $name as a strict improvement", ({ release, installed }) => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const candidate = engine.evaluate(
      [group(release)],
      belowCutoffTarget([installed]),
      policy()
    )[0]!;

    expect(candidate.accepted).toBe(false);
    expect(candidate.rejections).toContain(
      "same quality without format-score or revision improvement"
    );
  });

  it.each([
    { name: "PROPER", release: "PROPER.720p.WEB-DL.x264-GRP", installed: { ...BASE_REVISION } },
    { name: "REPACK", release: "720p.WEB-DL.REPACK.x264-GRP", installed: { ...BASE_REVISION } },
    { name: "REAL", release: "REAL.720p.WEB-DL.x264-GRP", installed: { ...BASE_REVISION } },
    { name: "v2", release: "720p.WEB-DL.x264-GRP.v2", installed: { ...BASE_REVISION } },
  ])("allows a strict $name revision improvement below cutoff", ({ release, installed }) => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const candidate = engine.evaluate(
      [group(release)],
      belowCutoffTarget([installed]),
      policy()
    )[0]!;

    expect(candidate.quality).toBe("WEBDL-720p");
    expect(candidate.accepted).toBe(true);
  });

  it.each([
    { name: "missing revision evidence", revisions: undefined },
    { name: "one unknown installed revision", revisions: [null] },
    { name: "one unknown among installed files", revisions: [BASE_REVISION, null] },
    { name: "an empty installed revision set", revisions: [] },
  ])("blocks revision-only upgrades with $name", ({ revisions }) => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const candidate = engine.evaluate(
      [group("PROPER.720p.WEB-DL.x264-GRP")],
      belowCutoffTarget(revisions),
      policy()
    )[0]!;

    expect(candidate.accepted).toBe(false);
    expect(candidate.rejections).toContain(
      "same quality without format-score or revision improvement"
    );
  });

  it("keeps the quality cutoff as a stop even when revision provenance proves an improvement", () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const candidate = engine.evaluate(
      [group("PROPER.720p.WEB-DL.x264-GRP")],
      {
        ...belowCutoffTarget([BASE_REVISION]),
        currentQuality: "WEBDL-720p",
      },
      policy({ cutoff: "WEBDL-720p" })
    )[0]!;

    expect(candidate.accepted).toBe(false);
    expect(candidate.rejections).toContain("cutoff WEBDL-720p already met");
  });

  it("does not use a candidate format score when the installed format score is unknown", () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const candidate = engine.evaluate(
      [group("720p.WEB-DL.x265-GRP")],
      {
        ...TARGET,
        currentQuality: "WEBDL-720p",
        currentRevisions: [BASE_REVISION],
      },
      policy({
        formats: [
          {
            id: "x265",
            name: "x265",
            spec: { conditions: [{ type: "videoCodec", codecs: ["x265"] }] },
          },
        ],
        formatScores: { x265: 50 },
      })
    )[0]!;

    expect(candidate.formatScore).toBe(50);
    expect(candidate.accepted).toBe(false);
    expect(candidate.rejections).toContain(
      "same quality without format-score or revision improvement"
    );
  });

  it("does not trade a known installed revision downgrade for a higher format score", () => {
    const candidate = new DecisionEngine(dbCtx.handle.db).evaluate(
      [group("720p.WEB-DL.x265-GRP.v1")],
      {
        ...belowCutoffTarget([{ ...BASE_REVISION, version: 2 }]),
        currentFormatScore: 0,
      },
      policy({
        formats: [
          {
            id: "x265",
            name: "x265",
            spec: { conditions: [{ type: "videoCodec", codecs: ["x265"] }] },
          },
        ],
        formatScores: { x265: 50 },
      })
    )[0]!;
    expect(candidate.formatScore).toBe(50);
    expect(candidate.accepted).toBe(false);
  });
});

describe("propers and repacks preference (Radarr/Sonarr setting)", () => {
  const proper = "PROPER.720p.WEB-DL.x264-GRP";
  const plain = "720p.WEB-DL.x264-GRP";

  it("upgrades to a proper only under preferAndUpgrade, for the target's own domain", () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const evaluate = (revisionPreference?: DecisionPolicy["revisionPreference"]) =>
      engine.evaluate([group(proper)], belowCutoffTarget([BASE_REVISION]),
        policy(revisionPreference ? { revisionPreference } : {}))[0]!;
    expect(evaluate().accepted).toBe(true);
    expect(evaluate({ movie: "preferAndUpgrade" }).accepted).toBe(true);
    expect(evaluate({ series: "doNotPrefer" }).accepted).toBe(true);
    for (const value of ["doNotUpgrade", "doNotPrefer"] as const) {
      const candidate = evaluate({ movie: value });
      expect(candidate.accepted).toBe(false);
      expect(candidate.rejections).toContain("same quality without format-score or revision improvement");
    }
    // An unknown stored value never weakens the default.
    expect(evaluate({ movie: "sometimes" as never }).accepted).toBe(true);
  });

  it("ranks a proper above the plain release unless the revision is not preferred", () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const rank = (revisionPreference?: DecisionPolicy["revisionPreference"]) => {
      const [a, b] = engine.evaluate([group(proper), group(plain)], TARGET,
        policy(revisionPreference ? { revisionPreference } : {}));
      return [a!.scoreTuple, b!.scoreTuple];
    };
    const [preferred, base] = rank();
    expect(preferred).not.toEqual(base);
    expect(rank({ movie: "doNotUpgrade" })[0]).toEqual(preferred);
    const [ignored, plainTuple] = rank({ movie: "doNotPrefer" });
    expect(ignored).toEqual(plainTuple);
  });
});
