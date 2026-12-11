import { describe, expect, it } from "vitest";
import type { Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import type { ReleaseGroup } from "@mediarr/indexers";
import { DecisionEngine, type DecisionPolicy, type DecisionTarget } from "./decision.js";

const policy: DecisionPolicy = {
  profileId: "profile-uhd",
  allowedQualities: ["WEBDL-2160p"],
  cutoff: "WEBDL-2160p",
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
};

const groups: ReleaseGroup[] = [
  {
    key: "dune-uhd",
    title: "Dune.2021.2160p.WEB-DL",
    sizeBytes: 12 * 1024 ** 3,
    infohash: null,
    bestSeeders: 42,
    sources: [
      {
        indexerId: "indexer-1",
        indexerName: "Indexer",
        title: "Dune.2021.2160p.WEB-DL",
        sizeBytes: 12 * 1024 ** 3,
        publishDate: null,
        seeders: 42,
        leechers: 2,
        categories: [2000],
        flags: [],
        protocol: "torrent",
        downloadUrl: null,
        magnetUrl: "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
        infohash: null,
        guid: "release-1",
      },
    ],
  },
];

describe("DecisionEngine representation explanation context", () => {
  it("persists and returns the durable UHD slot context without affecting evaluation", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const engine = new DecisionEngine(ctx.handle.db);
      const target: DecisionTarget = {
        resourceRef: "movie:movie-1",
        domain: "movie",
        title: "Dune",
        year: 2021,
        explanationContext: {
          representationId: "rep-uhd",
          representationSlotKey: "2160p",
        },
      };

      const decision = await engine.decide(groups, target, policy, { correlationId: "corr-1" });

      expect(decision.explanationContext).toEqual({
        representationId: "rep-uhd",
        representationSlotKey: "2160p",
      });
      expect(decision.candidates[0]?.explanationContext).toEqual(decision.explanationContext);
      const stored = await ctx.handle.db
        .selectFrom("decision_snapshots")
        .select(["candidates", "profile_id", "config_fingerprint"])
        .where("id", "=", decision.snapshotId)
        .executeTakeFirstOrThrow();
      const persisted = JSON.parse(stored.candidates) as Array<{
        explanationContext: {
          representationId: string | null;
          representationSlotKey: string | null;
        };
      }>;
      expect(persisted[0]?.explanationContext).toEqual(decision.explanationContext);
      expect(await ctx.handle.db.selectFrom("quality_profiles").select("id").execute()).toEqual([]);
      expect(stored.profile_id).toBe(policy.profileId);
      expect(stored.config_fingerprint).toBe(decision.configFingerprint);
    } finally {
      await ctx.cleanup();
    }
  });

  it("keeps legacy single-representation candidate snapshots shape-compatible", () => {
    const engine = new DecisionEngine({} as Db);
    const candidates = engine.evaluate(
      groups,
      {
        resourceRef: "movie:movie-1",
        domain: "movie",
        title: "Dune",
        year: 2021,
      },
      policy
    );

    expect(candidates[0]?.explanationContext).toBeUndefined();
  });
});
