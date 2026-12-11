import { describe, expect, it } from "vitest";
import {
  evaluateReleaseRestrictions,
  validateReleaseRestrictionSpec,
  type ReleaseRestrictionSnapshot,
} from "./release-restrictions.js";

function rule(
  id: string,
  mode: "reject" | "require" | "prefer",
  alternatives: unknown[],
  overrides: Record<string, unknown> = {}
): ReleaseRestrictionSnapshot {
  return {
    id,
    name: id,
    version: 3,
    configurationDigest: `digest-${id}`,
    spec: {
      name: id,
      enabled: true,
      mode,
      scope: { type: "global", id: null },
      alternatives,
      preferenceScore: mode === "prefer" ? 25 : 0,
      ...overrides,
    },
  };
}
const phrase = (value: string) => ({ type: "phrase", value });
const regex = (value: string, flags = "") => ({ type: "regex", value, flags });

describe("release restrictions", () => {
  it("uses OR within a Require and AND across different applicable Requires", () => {
    const rules = [
      rule("source", "require", [phrase("WEB-DL"), phrase("Bluray")]),
      rule("language", "require", [phrase("DUTCH")]),
    ];
    const accepted = evaluateReleaseRestrictions("Film.2025.1080p.web-dl.Dutch", rules);
    expect(accepted.rejections).toEqual([]);
    expect(accepted.evidence.map((e) => e.status)).toEqual(["matched", "matched"]);
    expect(accepted.evidence[0]?.alternatives.map((a) => a.matched)).toEqual([true, false]);
    const missing = evaluateReleaseRestrictions("Film.2025.1080p.Bluray", rules);
    expect(missing.rejections).toEqual([
      'Release restriction "language": required text is missing',
    ]);
    expect(missing.evidence[1]).toMatchObject({
      ruleId: "language",
      version: 3,
      status: "missing",
    });
  });

  it("keeps a Reject rejection despite a matching high Prefer score", () => {
    const result = evaluateReleaseRestrictions("Film.2025.1080p.CAM.Group", [
      rule("avoid cams", "reject", [phrase("CAM")]),
      rule("favoured group", "prefer", [phrase("Group")], { preferenceScore: 1000 }),
    ]);
    expect(result.rejections).toEqual(['Release restriction "avoid cams": rejected text matched']);
    expect(result.preferenceScore).toBe(1000);
    expect(result.evidence.map((e) => e.status)).toEqual(["matched", "matched"]);
  });

  it("uses literal case-insensitive phrases without treating punctuation as regex", () => {
    const r = rule("literal", "require", [phrase("[NL]")]);
    expect(evaluateReleaseRestrictions("Film.[nl]", [r]).rejections).toEqual([]);
    expect(evaluateReleaseRestrictions("Film.NL", [r]).evidence[0]?.status).toBe("missing");
  });

  it("distinguishes a bounded regex miss from an invalid persisted expression", () => {
    expect(
      evaluateReleaseRestrictions("Film.Group", [rule("HD", "require", [regex("2160p")])])
        .evidence[0]?.status
    ).toBe("missing");
    const invalid = evaluateReleaseRestrictions("Film.Group", [
      rule("broken", "reject", [regex("(?=Group)Group")]),
    ]);
    expect(invalid.evidence[0]).toMatchObject({ status: "invalid", ruleName: "broken" });
    expect(invalid.rejections[0]).toContain('Release restriction "broken": invalid');
    expect(
      evaluateReleaseRestrictions("Film.GROUP", [rule("regex", "require", [regex("group$", "i")])])
        .rejections
    ).toEqual([]);
  });

  it("fails closed on oversized input even when a phrase alternative already matches", () => {
    const result = evaluateReleaseRestrictions(`Group${"x".repeat(16 * 1024)}`, [
      rule("bounded", "require", [phrase("Group"), regex("Group")]),
    ]);
    expect(result.evidence[0]?.status).toBe("invalid");
    expect(result.rejections).toHaveLength(1);
    expect(result.preferenceScore).toBe(0);
  });

  it("rejects malformed persisted rules instead of dropping them", () => {
    for (const overrides of [
      { mode: "mystery" },
      { scope: { type: "indexer", id: "1" } },
      { alternatives: [] },
      { alternatives: [phrase("")] },
      { preferenceScore: 2 },
    ]) {
      const result = evaluateReleaseRestrictions("Film", [
        rule("malformed", "require", [phrase("Film")], overrides),
      ]);
      expect(result.evidence[0]?.status).toBe("invalid");
      expect(result.rejections).toHaveLength(1);
    }
    const malformed = { ...rule("broken JSON", "reject", [phrase("Film")]), spec: null };
    expect(evaluateReleaseRestrictions("Film", [malformed]).rejections).toHaveLength(1);
  });

  it("ignores explicitly disabled malformed rules", () => {
    const disabled = rule("disabled", "reject", [], { enabled: false, mode: "unknown" });
    expect(evaluateReleaseRestrictions("Film", [disabled])).toEqual({
      evidence: [],
      preferenceScore: 0,
      rejections: [],
    });
  });

  it("scores only matched Prefer rules and gives nonmatches explicit evidence", () => {
    const result = evaluateReleaseRestrictions("Film.A", [
      rule("group A", "prefer", [phrase(".A")], { preferenceScore: 40 }),
      rule("group B", "prefer", [phrase(".B")], { preferenceScore: 70 }),
    ]);
    expect(result.preferenceScore).toBe(40);
    expect(result.evidence.map((e) => [e.status, e.preferenceScore])).toEqual([
      ["matched", 40],
      ["missing", 0],
    ]);
  });

  it("validates bounded configuration and rejects unsupported regex flags", () => {
    const spec = rule("trimmed", "require", [phrase("  Dutch  ")]).spec;
    expect(validateReleaseRestrictionSpec(spec).alternatives[0]?.value).toBe("Dutch");
    for (const alternatives of [
      [regex("[", "")],
      [regex("Film", "g")],
      Array.from({ length: 33 }, () => phrase("Film")),
      [phrase("x".repeat(201))],
    ]) {
      expect(() => validateReleaseRestrictionSpec({ ...(spec as object), alternatives })).toThrow();
    }
  });

  it("preserves an invalid context fence as named rejection evidence", () => {
    const result = evaluateReleaseRestrictions("Film", [
      {
        id: "restriction-context",
        name: "Current restriction scope",
        version: null,
        spec: null,
        configurationDigest: "scope-digest",
        invalidReason: "parent context is unavailable",
      },
    ]);
    expect(result.evidence[0]).toMatchObject({
      ruleName: "Current restriction scope",
      status: "invalid",
    });
    expect(result.rejections[0]).toContain("parent context is unavailable");
  });
});
