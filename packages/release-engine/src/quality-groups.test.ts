import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import type { ReleaseGroup } from "@mediarr/indexers";
import { QUALITIES, qualityRank, validateQualityGroups, type QualityGroups } from "./qualities.js";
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

describe("quality group validation", () => {
  it("retains legacy rank and clones validated partitions", () => {
    expect(validateQualityGroups(null)).toBeNull();
    const groups = singles();
    expect(validateQualityGroups(groups)).toEqual(groups);
    expect(validateQualityGroups(groups)).not.toBe(groups);
    for (const quality of [...QUALITIES, "Unknown"] as const) {
      expect(qualityRank(quality)).toBe(qualityRank(quality, null));
      expect(qualityRank(quality, singles())).toBe(qualityRank(quality));
    }
  });
  it.each([undefined, {}, [], [[]], [["Unknown"]], [["CAM"], ["CAM"]], singles().slice(1)])("rejects incomplete or malformed partitions %#", value => {
    expect(() => validateQualityGroups(value)).toThrow();
  });
});

for (const dialect of await testDialects()) describe(`quality groups [${dialect.name}]`, () => {
  let ctx: TestDbContext;
  beforeEach(async () => { ctx = await dialect.create(); });
  afterEach(async () => { await ctx.cleanup(); });

  it("keeps old inserts null and stores explicit groups without reordering allowed items", async () => {
    const db = ctx.handle.db;
    await db.insertInto("quality_profiles").values({ id: "fixture", name: "Fixture", items: JSON.stringify([...QUALITIES].reverse()), cutoff: "DVD",
      upgrades_allowed: 1, min_format_score: 0, cutoff_format_score: null, format_scores: "{}", size_limits: "{}", created_at: nowIso(), updated_at: nowIso() }).execute();
    expect((await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow()).quality_groups).toBeNull();
    await db.updateTable("quality_profiles").set({ quality_groups: JSON.stringify(singles()) }).where("id", "=", "fixture").execute();
    const row = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
    expect(validateQualityGroups(JSON.parse(row.quality_groups!))).toEqual(singles());
    expect(JSON.parse(row.items)).toEqual([...QUALITIES].reverse());
  });

  it("legacy null keeps evaluations identical while explicit reversed ranking changes the winner", async () => {
    const engine = new DecisionEngine(ctx.handle.db);
    const groups = [group("720p.WEBDL-A"), group("1080p.BluRay-B")];
    expect(engine.evaluate(groups, target, base())).toEqual(engine.evaluate(groups, target, { ...base(), qualityGroups: null }));
    const decision = await engine.decide(groups, target, { ...base(), qualityGroups: singles().reverse() });
    expect(decision.winner?.quality).toBe("WEBDL-720p");
  });

  it("uses CF score inside equivalent groups and reaches cutoff through any member", async () => {
    const groups = singles().filter(g => !["WEBDL-1080p", "Bluray-1080p"].includes(g[0]!));
    groups.push(["WEBDL-1080p", "Bluray-1080p"]);
    const policy = { ...base(), qualityGroups: groups, cutoff: "Bluray-1080p" as const };
    const engine = new DecisionEngine(ctx.handle.db);
    const candidates = [group("1080p.WEBDL-PREFERRED"), group("1080p.BluRay-OTHER")];
    expect((await engine.decide(candidates, target, policy)).winner?.quality).toBe("WEBDL-1080p");
    const stopped = engine.evaluate([candidates[1]!], { ...target, currentQuality: "WEBDL-1080p" }, policy)[0]!;
    expect(stopped.accepted).toBe(false);
    expect(stopped.rejections).toContain("cutoff Bluray-1080p already met");
  });

  it("rejects grouped downgrade even when the candidate improves format score", () => {
    const engine = new DecisionEngine(ctx.handle.db);
    const policy = { ...base(), qualityGroups: singles().reverse(), cutoff: "CAM" as const, cutoffFormatScore: 200 };
    const candidate = engine.evaluate([group("1080p.BluRay-PREFERRED")], { ...target, currentQuality: "WEBDL-720p", currentFormatScore: 0 }, policy)[0]!;
    expect(candidate.formatScore).toBe(100);
    expect(candidate.accepted).toBe(false);
    expect(candidate.rejections.some(reason => reason.includes("not an upgrade"))).toBe(true);
  });

  it("fails closed for malformed video groups but leaves nonvideo evaluations unchanged", () => {
    const engine = new DecisionEngine(ctx.handle.db);
    const malformed = { ...base(), qualityGroups: [["DVD"]] as QualityGroups };
    expect(() => engine.evaluate([], target, malformed)).toThrow();
    const matcher = { nonVideo: true, matchIdentity: () => ({ ok: true }) };
    const candidates = [group("1080p.BluRay-PREFERRED")];
    expect(engine.evaluate(candidates, target, { ...base(), qualityGroups: singles().reverse() }, matcher)).toEqual(engine.evaluate(candidates, target, base(), matcher));
  });
});
