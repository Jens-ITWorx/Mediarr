import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import type { ReleaseGroup } from "@mediarr/indexers";
import { QUALITIES, type QualityGroups } from "./qualities.js";
import { DecisionEngine, type DecisionPolicy, type DecisionTarget } from "./decision.js";

const singles = (): QualityGroups => QUALITIES.map(name => [name]);
const target: DecisionTarget = { resourceRef: "movie:fixture", domain: "movie", title: "Dune", year: 2021 };
const base = (): DecisionPolicy => ({
  profileId: "fixture", allowedQualities: [...QUALITIES], cutoff: "Remux-2160p", upgradesAllowed: true,
  minFormatScore: 0, cutoffFormatScore: null, formatScores: { preferred: 100 }, sizeLimits: {}, minimumSeeders: 0,
  delay: { preferredProtocol: "either", torrentDelayMinutes: 0, usenetDelayMinutes: 0, bypassAboveFormatScore: null },
  formats: [{ id: "preferred", name: "preferred", spec: { conditions: [{ type: "title", patterns: ["PREFERRED"] }] } }],
});
const group = (suffix: string): ReleaseGroup => {
  const title = `Dune.2021.${suffix}`;
  return { key: title, title, sizeBytes: 1000, infohash: "ab".repeat(20), bestSeeders: 10, sources: [{
    indexerId: "fixture", indexerName: "Fixture", title, guid: title, downloadUrl: null,
    magnetUrl: null, infohash: "ab".repeat(20), sizeBytes: 1000, publishDate: null, seeders: 10,
    leechers: 0, categories: [2000], flags: [], protocol: "torrent",
  }] };
};

for (const dialect of await testDialects())
  describe(`rate ranking [${dialect.name}]`, () => {
    it("uses consistent coordinates across equivalent mixed-unit qualities and prefers the target rate before seeders", async () => {
      const ctx = await dialect.create();
      try {
        const groups = singles().filter((g) => !["WEBDL-1080p", "Bluray-1080p"].includes(g[0]!));
        groups.push(["WEBDL-1080p", "Bluray-1080p"]);
        const policy: DecisionPolicy = {
          ...base(),
          qualityGroups: groups,
          sizeLimits: { "WEBDL-1080p": { unit: "MiB/min", max: 30 } },
        };
        const runtimeTarget: DecisionTarget = {
          ...target,
          durationFacts: {
            movie: {
              minutes: 100,
              identityId: "fixture",
              sourceProvider: "manual",
              sourceId: null,
              fetchedAt: new Date().toISOString(),
            },
          },
        };
        const rate = { ...group("1080p.WEBDL-A"), sizeBytes: 2000 * 1024 ** 2, bestSeeders: 100 };
        const legacy = { ...group("1080p.BluRay-B"), sizeBytes: 2000 * 1024 ** 2, bestSeeders: 1 };
        const engine = new DecisionEngine(ctx.handle.db);
        const decision = await engine.decide([legacy, rate], runtimeTarget, policy);
        expect(decision.winner?.groupKey).toBe(rate.key);
        expect(
          new Set(decision.candidates.map((candidate) => candidate.scoreTuple.length)).size
        ).toBe(1);
        policy.sizeLimits["WEBDL-1080p"] = { unit: "MiB/min", preferred: 20, max: 30 };
        const offTarget = {
          ...group("1080p.WEBDL-C"),
          sizeBytes: 2500 * 1024 ** 2,
          bestSeeders: 1000,
        };
        expect(
          (await engine.decide([offTarget, rate], runtimeTarget, policy)).winner?.groupKey
        ).toBe(rate.key);
        const cfWinner = {
          ...group("1080p.WEBDL-PREFERRED"),
          sizeBytes: 2500 * 1024 ** 2,
          bestSeeders: 1,
        };
        expect(
          (await engine.decide([rate, cfWinner], runtimeTarget, policy)).winner?.groupKey
        ).toBe(cfWinner.key);
        const stored = await ctx.handle.db
          .selectFrom("decision_snapshots")
          .select("candidates")
          .where("id", "=", decision.snapshotId)
          .executeTakeFirstOrThrow();
        expect(
          JSON.parse(stored.candidates).find(
            (candidate: { groupKey: string }) => candidate.groupKey === rate.key
          ).evidence.sizePolicy
        ).toMatchObject({ minutes: 100, rate: 20 });
      } finally {
        await ctx.cleanup();
      }
    });
  });
