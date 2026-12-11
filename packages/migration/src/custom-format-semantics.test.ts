import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  ConfigStudio,
  evaluateFormat,
  normalizeArrCustomFormat,
  normalizeAonarrCustomFormat,
  parseRelease,
} from "@mediarr/release-engine";
import { applyPlan } from "./apply.js";
import { customFormatSemanticKey } from "./mapping.js";
import type { MigrationPlan, PlanItem } from "./types.js";

const title = (value: string, required = false) => ({
  name: value,
  implementation: "ReleaseTitleSpecification",
  required,
  fields: { value },
});
const matches = (
  spec: NonNullable<ReturnType<typeof normalizeArrCustomFormat>["spec"]>,
  raw: string,
  size: number | null = 1000
) => evaluateFormat(spec, parseRelease(raw), raw, size).matched;

describe("verified donor boolean rules", () => {
  it("does not equate legacy input-limit behavior with version2 validation", () => {
    const legacy = { conditions: [{ type: "title", patterns: ["BAD"] }] };
    const mapped = normalizeArrCustomFormat({ specifications: [title("BAD")] });
    expect(customFormatSemanticKey(legacy)).not.toBe(customFormatSemanticKey(mapped.spec));
  });
  it("ORs optional peers, ANDs types, and required peers do not require optional matches", () => {
    const optional = normalizeArrCustomFormat({
      specifications: [title("FIRST"), title("SECOND")],
    });
    expect(optional.unsupported).toEqual([]);
    expect(["FIRST", "SECOND", "NONE"].map((t) => matches(optional.spec!, t))).toEqual([
      true,
      true,
      false,
    ]);
    const required = normalizeArrCustomFormat({
      specifications: [
        title("FIRST", true),
        title("SECOND", true),
        title("OPTIONAL"),
        { name: "group", implementation: "ReleaseGroupSpecification", fields: { value: "GROUP" } },
      ],
    });
    expect(required.unsupported).toEqual([]);
    expect(
      [
        "FIRST.SECOND.1080p.WEB-DL-GROUP",
        "FIRST.OPTIONAL.1080p.WEB-DL-GROUP",
        "FIRST.SECOND.1080p.WEB-DL-OTHER",
      ].map((t) => matches(required.spec!, t))
    ).toEqual([true, false, false]);
  });
  it("never returns a partial format and requires donor context for source enums", () => {
    expect(
      normalizeArrCustomFormat({
        specifications: [
          title("SAFE"),
          { name: "unknown", implementation: "Unknown", fields: { value: 1 } },
        ],
      }).spec
    ).toBeNull();
    const source = { name: "source", implementation: "SourceSpecification", fields: { value: 6 } };
    expect(normalizeArrCustomFormat({ specifications: [source] }).spec).toBeNull();
    const radarr = normalizeArrCustomFormat({ sourceApp: "radarr", specifications: [source] });
    const sonarr = normalizeArrCustomFormat({ sourceApp: "sonarr", specifications: [source] });
    expect(matches(radarr.spec!, "Film.1080p.HDTV-GROUP")).toBe(true);
    expect(matches(sonarr.spec!, "Film.1080p.BluRay-GROUP")).toBe(true);
    expect(
      normalizeArrCustomFormat({ specifications: [title("(?<=unsupported)regex")] }).spec
    ).toBeNull();
  });
  it("keeps proven Aonarr typed conditions and decimal MB bounds without weakening unsupported flags", () => {
    const result = normalizeAonarrCustomFormat([
      { type: "title", patterns: ["Film"] },
      { type: "size", minMb: 1.5, maxMb: 2.5 },
    ]);
    expect(result.unsupported).toEqual([]);
    expect(matches(result.spec!, "Film", 1_499_999)).toBe(false);
    expect(matches(result.spec!, "Film", 1_500_000)).toBe(true);
    expect(matches(result.spec!, "Film", 2_500_001)).toBe(false);
    expect(
      normalizeAonarrCustomFormat([{ type: "releaseFlags", flags: ["proper", "unverified"] }]).spec
    ).toBeNull();
    const negated = normalizeAonarrCustomFormat([{ type: "size", minMb: 1, negate: true }]);
    expect(evaluateFormat(negated.spec!, parseRelease("Film"), "Film", null)).toMatchObject({
      matched: false,
      valid: true,
      tree: { status: "unknown-evidence" },
      conditions: [{ status: "unknown-evidence", passed: false }],
    });
  });
});

const formatItem = (name: string): PlanItem => ({
  kind: "custom-format",
  name,
  action: "create",
  provenance: "fixture",
  payload: {
    name,
    spec: { conditions: [{ type: "title", patterns: ["BAD"] }] },
    mediaDomains: ["movie"],
  },
});
const profileItem = (name: string, scores: Record<string, number>): PlanItem => ({
  kind: "quality-profile",
  name,
  action: "create",
  provenance: "fixture",
  payload: {
    name,
    allowed: ["SD"],
    qualityGroups: null,
    cutoff: "SD",
    minFormatScore: 0,
    cutoffFormatScore: null,
    upgradesAllowed: true,
    formatScores: scores,
  },
});
const plan = (items: PlanItem[]): MigrationPlan => ({
  source: { app: "aonarr", version: "fixture", location: "fixture" },
  items,
  unsupported: [],
  conflicts: [],
});
for (const dialect of await testDialects())
  describe(`atomic format import [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });
    it("imports formats before profiles, binds negative scores and invalidates stale Studio drafts", async () => {
      const db = ctx.handle.db;
      const result = await applyPlan(
        db,
        plan([profileItem("Profile", { Penalty: -100 }), formatItem("Penalty")])
      );
      expect(result.failed).toEqual([]);
      const format = await db.selectFrom("custom_formats").selectAll().executeTakeFirstOrThrow();
      const profile = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
      expect(JSON.parse(profile.format_scores)).toEqual({ [format.id]: -100 });
      expect(format.media_domains).toBe('["movie"]');
      expect(await new ConfigStudio(db).history()).toHaveLength(1);
      await expect(new ConfigStudio(db).apply([], { source: "manual" }, 0)).rejects.toThrow(
        "changed"
      );
    });
    it("rolls back all formats and dependent profiles when a scored definition is absent", async () => {
      const db = ctx.handle.db;
      const result = await applyPlan(
        db,
        plan([formatItem("Penalty"), profileItem("Profile", { Missing: -100 })])
      );
      expect(result.failed).toHaveLength(2);
      expect(await db.selectFrom("custom_formats").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("quality_profiles").selectAll().execute()).toEqual([]);
      expect(await new ConfigStudio(db).history()).toEqual([]);
    });
    it("rejects a changed existing format at apply time without creating its dependent profile", async () => {
      const db = ctx.handle.db;
      await new ConfigStudio(db).apply(
        [{ name: "Penalty", spec: { conditions: [{ type: "title", patterns: ["MANUAL"] }] } }],
        { source: "manual" }
      );
      const result = await applyPlan(
        db,
        plan([formatItem("Penalty"), profileItem("Profile", { Penalty: -100 })])
      );
      expect(result.failed).toHaveLength(2);
      expect(await db.selectFrom("quality_profiles").selectAll().execute()).toEqual([]);
      expect(
        (await db.selectFrom("custom_formats").selectAll().executeTakeFirstOrThrow()).spec
      ).toContain("MANUAL");
    });
  });
