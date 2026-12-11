import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import type { ReleaseRestrictionSpec } from "@mediarr/contracts";
import type { ReleaseGroup } from "@mediarr/indexers";
import { DecisionEngine, type DecisionPolicy, type DecisionTarget } from "./decision.js";
import { ReleaseRestrictionRepository } from "./release-restriction-repository.js";

const target: DecisionTarget = {
  resourceRef: "movie:fixture",
  domain: "movie",
  title: "Dune",
  year: 2021,
};
const policy = (): DecisionPolicy => ({
  profileId: "fixture",
  allowedQualities: ["WEBDL-720p", "WEBDL-1080p", "WEBDL-2160p"],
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
});
const group = (suffix: string, seeders = 10): ReleaseGroup => {
  const title = `Dune.2021.${suffix}`;
  return {
    key: title,
    title,
    sizeBytes: 1024 ** 3,
    infohash: null,
    bestSeeders: seeders,
    sources: [
      {
        indexerId: "fixture",
        indexerName: "Fixture",
        title,
        guid: title,
        downloadUrl: null,
        magnetUrl: "magnet:fixture",
        infohash: null,
        sizeBytes: 1024 ** 3,
        publishDate: "2025-01-01T00:00:00Z",
        seeders,
        leechers: 0,
        categories: [2000],
        flags: [],
        protocol: "torrent",
      },
    ],
  };
};
const spec = (mode: ReleaseRestrictionSpec["mode"], term: string): ReleaseRestrictionSpec => ({
  name: `Rule ${term}`,
  enabled: true,
  mode,
  scope: { type: "global", id: null },
  alternatives: [{ type: "phrase", value: term }],
  preferenceScore: mode === "prefer" ? 1000 : 0,
});

for (const dialect of await testDialects())
  describe(`restriction decisions [${dialect.name}]`, () => {
    let ctx: TestDbContext, engine: DecisionEngine, repo: ReleaseRestrictionRepository;
    beforeEach(async () => {
      ctx = await dialect.create();
      engine = new DecisionEngine(ctx.handle.db);
      repo = new ReleaseRestrictionRepository(ctx.handle.db);
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("keeps the legacy fingerprint and candidate shape when no rule applies", async () => {
      const base = policy(),
        groups = [group("1080p.WEB-DL.Group")];
      const legacy = engine.evaluate(groups, target, base);
      const decision = await engine.decide(groups, target, base);
      expect(decision.candidates).toEqual(legacy);
      expect(decision.candidates[0]).not.toHaveProperty("restrictionEvidence");
      expect(decision.configFingerprint).toBe(
        createHash("sha256")
          .update(JSON.stringify({ policy: base }))
          .digest("hex")
          .slice(0, 16)
      );
      const disabled = await repo.create({ ...spec("require", "absent"), enabled: false });
      expect((await engine.decide(groups, target, base)).candidates).toEqual(legacy);
      await repo.remove(disabled.id, 1);
    });

    it("rejects a high-CF selected release and persists named rule evidence", async () => {
      const rejection = await repo.create(spec("reject", "BAD"));
      await repo.create(spec("require", "Group"));
      const base = {
        ...policy(),
        formatScores: { bonus: 5000 },
        formats: [
          {
            id: "bonus",
            name: "Bonus",
            spec: { conditions: [{ type: "title" as const, patterns: ["BAD"] }] },
          },
        ],
      };
      const groups = [group("1080p.WEB-DL.Group.BAD"), group("1080p.WEB-DL.Group")];
      const decision = await engine.decide(groups, target, base, {
        selectedGroupKey: groups[0]!.key,
      });
      expect(decision.winner).toBeNull();
      const bad = decision.candidates.find((c) => c.groupKey === groups[0]!.key)!;
      expect(bad.formatScore).toBe(5000);
      expect(bad.accepted).toBe(false);
      expect(bad.rejections).toContain('Release restriction "Rule BAD": rejected text matched');
      expect(bad.restrictionEvidence).toContainEqual(
        expect.objectContaining({
          ruleId: rejection.id,
          ruleName: "Rule BAD",
          version: 1,
          mode: "reject",
          status: "matched",
        })
      );
      const stored = await ctx.handle.db
        .selectFrom("decision_snapshots")
        .select("candidates")
        .where("id", "=", decision.snapshotId)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(stored.candidates)).toEqual(decision.candidates);
    });

    it("ranks Prefer after quality and CF, ahead of ordinary tie breakers", async () => {
      await repo.create(spec("prefer", "Fav"));
      const preferred = group("1080p.WEB-DL.Fav", 1),
        plain = group("1080p.WEB-DL.Other", 1000);
      expect((await engine.decide([plain, preferred], target, policy())).winner?.groupKey).toBe(
        preferred.key
      );
      const higher = group("2160p.WEB-DL.Other", 1);
      expect((await engine.decide([preferred, higher], target, policy())).winner?.groupKey).toBe(
        higher.key
      );
      const base = {
        ...policy(),
        formatScores: { bonus: 1 },
        formats: [
          {
            id: "bonus",
            name: "Bonus",
            spec: { conditions: [{ type: "title" as const, patterns: ["Other"] }] },
          },
        ],
      };
      expect((await engine.decide([preferred, plain], target, base)).winner?.groupKey).toBe(
        plain.key
      );
    });

    it("does not let preference bypass CF minimum, installed-quality upgrade or delay", async () => {
      await repo.create(spec("prefer", "Fav"));
      const candidate = group("1080p.WEB-DL.Fav");
      expect(
        (await engine.decide([candidate], target, { ...policy(), minFormatScore: 1 })).winner
      ).toBeNull();
      const same = await engine.decide(
        [candidate],
        { ...target, currentQuality: "WEBDL-1080p", currentFormatScore: 0 },
        policy()
      );
      expect(same.winner).toBeNull();
      expect(same.candidates[0]?.rejections).toContain(
        "same quality without format-score or revision improvement"
      );
      candidate.sources[0]!.publishDate = new Date().toISOString();
      const delayed = await engine.decide([candidate], target, {
        ...policy(),
        delay: {
          preferredProtocol: "either",
          torrentDelayMinutes: 60,
          usenetDelayMinutes: 0,
          bypassAboveFormatScore: 1,
        },
      });
      expect(delayed.winner).toBeNull();
      expect(delayed.candidates[0]).toMatchObject({
        pending: true,
        accepted: false,
        restrictionPreferenceScore: 1000,
      });
    });

    it("hydrates edits afresh even if a caller supplies a previously prepared policy", async () => {
      const rule = await repo.create(spec("require", "Group"));
      const groups = [group("1080p.WEB-DL.Group")];
      const first = await engine.evaluateCurrent(groups, target, policy());
      expect(first.candidates[0]?.accepted).toBe(true);
      const historical = await engine.decide(groups, target, first.effectivePolicy);
      await repo.update(rule.id, 1, spec("require", "Other"));
      const fresh = await engine.decide(groups, target, first.effectivePolicy, {
        selectedGroupKey: groups[0]!.key,
      });
      expect(fresh.winner).toBeNull();
      expect(fresh.candidates[0]?.restrictionEvidence?.[0]).toMatchObject({
        ruleId: rule.id,
        version: 2,
        status: "missing",
      });
      expect(fresh.configFingerprint).not.toBe(historical.configFingerprint);
      await repo.remove(rule.id, 2);
      const row = await ctx.handle.db
        .selectFrom("decision_snapshots")
        .select("candidates")
        .where("id", "=", historical.snapshotId)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(row.candidates)[0].restrictionEvidence[0]).toMatchObject({
        ruleId: rule.id,
        version: 1,
        status: "matched",
      });
      expect((await engine.decide(groups, target, policy())).candidates[0]).not.toHaveProperty(
        "restrictionEvidence"
      );
    });

    it("provides current read-only evaluations without creating historical snapshots", async () => {
      await repo.create(spec("require", "Dutch"));
      const result = await engine.evaluateCurrent([group("1080p.WEB-DL.Group")], target, policy());
      expect(result.candidates[0]?.accepted).toBe(false);
      expect(await ctx.handle.db.selectFrom("decision_snapshots").select("id").execute()).toEqual(
        []
      );
    });
  });
