import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import type { ReleaseGroup } from "@mediarr/indexers";
import {
  DECISION_REPLAY_INPUT_LIMIT_BYTES,
  DecisionEngine,
  decisionScoreLabels,
  replaySafeGroups,
  type DecisionPolicy,
  type DecisionTarget,
} from "./decision.js";

const policy: DecisionPolicy = {
  profileId: "profile-any",
  allowedQualities: ["WEBDL-2160p", "WEBDL-1080p"],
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
const group = (key: string, title: string, publishDate: string | null = null): ReleaseGroup => ({
  key,
  title,
  sizeBytes: 8 * 1024 ** 3,
  infohash: null,
  bestSeeders: 10,
  sources: [
    {
      indexerId: "indexer-1",
      indexerName: "Indexer",
      title,
      sizeBytes: 8 * 1024 ** 3,
      publishDate,
      seeders: 10,
      leechers: 1,
      categories: [2000],
      flags: [],
      protocol: "torrent",
      downloadUrl: `https://indexer.invalid/api?t=get&id=${key}&apikey=secret-${key}`,
      magnetUrl: `magnet:?xt=urn:btih:${key.padEnd(40, "0").slice(0, 40)}`,
      infohash: null,
      guid: `https://indexer.invalid/details/${key}?apikey=secret-${key}`,
    },
  ],
});
const target: DecisionTarget = {
  resourceRef: "movie:movie-1",
  domain: "movie",
  title: "Dune",
  year: 2021,
  explanationContext: { representationId: "rep-uhd", representationSlotKey: "2160p" },
};
const groups = [group("uhd", "Dune.2021.2160p.WEB-DL"), group("hd", "Dune.2021.1080p.WEB-DL")];

describe("DecisionEngine auditability", () => {
  it("persists the exact effective policy, its full version and the second-choice rationale", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const decision = await new DecisionEngine(ctx.handle.db).decide(groups, target, policy, {
        correlationId: "corr-audit",
      });
      expect(decision.winner?.groupKey).toBe("uhd");
      expect(decision.ranking).toMatchObject({
        version: 1,
        selection: "automatic",
        winnerGroupKey: "uhd",
        acceptedCount: 2,
        secondChoice: { groupKey: "hd", decidedBy: "quality" },
        representation: { representationId: "rep-uhd", representationSlotKey: "2160p" },
      });
      const row = await ctx.handle.db
        .selectFrom("decision_snapshots")
        .selectAll()
        .where("id", "=", decision.snapshotId)
        .executeTakeFirstOrThrow();
      const stored = JSON.parse(row.policy!) as DecisionPolicy;
      expect(stored).toEqual(policy);
      expect(row.policy_version).toBe(
        createHash("sha256")
          .update(JSON.stringify({ policy: stored }))
          .digest("hex")
      );
      expect(row.config_fingerprint).toBe(row.policy_version!.slice(0, 16));
      expect(JSON.parse(row.ranking!)).toEqual(decision.ranking);
      expect(row.inputs!.startsWith('{"version":1,"matcher":false,')).toBe(true);
      const input = JSON.parse(row.inputs!);
      expect(input).toEqual({
        version: 1,
        matcher: false,
        selectedGroupKey: null,
        target,
        groups: replaySafeGroups(groups),
      });
      // Download/magnet URLs and GUIDs can embed indexer API keys; none are retained.
      expect(row.inputs).not.toMatch(/magnet:|apikey|https?:\/\//i);
      expect(input.groups[0].sources[0]).toMatchObject({
        guid: "",
        downloadUrl: null,
        magnetUrl: null,
        title: "Dune.2021.2160p.WEB-DL",
        seeders: 10,
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it("records a manual selection and an empty outcome truthfully", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const engine = new DecisionEngine(ctx.handle.db);
      const manual = await engine.decide(groups, target, policy, { selectedGroupKey: "hd" });
      expect(manual.ranking).toMatchObject({
        selection: "manual",
        winnerGroupKey: "hd",
        // The manual pick ranks below the runner-up, so no deciding position is claimed.
        secondChoice: { groupKey: "uhd", decidedBy: null },
      });
      const none = await engine.decide(groups, target, { ...policy, allowedQualities: [] });
      expect(none.ranking).toMatchObject({
        selection: "none",
        winnerGroupKey: null,
        acceptedCount: 0,
        secondChoice: null,
      });
      expect(none.ranking.rejectedCount).toBe(2);
    } finally {
      await ctx.cleanup();
    }
  });

  it("does not retain replay input over the byte budget instead of truncating it", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const huge = group("huge", "Dune.2021.2160p.WEB-DL");
      huge.sources = Array.from({ length: 4000 }, (_, index) => ({
        ...huge.sources[0]!,
        guid: `huge-${index}`,
        indexerName: "x".repeat(300),
      }));
      expect(Buffer.byteLength(JSON.stringify(huge))).toBeGreaterThan(
        DECISION_REPLAY_INPUT_LIMIT_BYTES
      );
      const decision = await new DecisionEngine(ctx.handle.db).decide([huge], target, policy);
      const row = await ctx.handle.db
        .selectFrom("decision_snapshots")
        .select(["inputs", "policy", "policy_version"])
        .where("id", "=", decision.snapshotId)
        .executeTakeFirstOrThrow();
      expect(row.inputs).toBeNull();
      expect(row.policy).not.toBeNull();
      expect(row.policy_version).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await ctx.cleanup();
    }
  });

  it("evaluates delay/pending as of an explicit historical instant", () => {
    const published = Date.parse("2026-10-22T10:00:00.000Z");
    const delayed = { ...policy, delay: { ...policy.delay, torrentDelayMinutes: 60 } };
    const fresh = [group("uhd", "Dune.2021.2160p.WEB-DL", new Date(published).toISOString())];
    const engine = new DecisionEngine(undefined as never);
    const early = engine.evaluate(fresh, target, delayed, undefined, published + 10 * 60_000);
    const late = engine.evaluate(fresh, target, delayed, undefined, published + 2 * 3_600_000);
    expect(early[0]).toMatchObject({ pending: true, accepted: false });
    expect(late[0]).toMatchObject({ pending: false, accepted: true });
  });

  it("labels optional score positions consistently with the tuple", () => {
    const [candidate] = new DecisionEngine(undefined as never).evaluate(groups, target, policy);
    expect(decisionScoreLabels(candidate!)).toHaveLength(candidate!.scoreTuple.length);
  });
});
