import { describe, expect, it } from "vitest";
import { comparisonFormatName, parseProfileComparison, profileComparisonRows, type ComparableProfile } from "./profile-comparison.js";

const profile = (id: string, patch: Partial<ComparableProfile> = {}): ComparableProfile => ({
  id, name: `Profile ${id}`, archivedAt: null, allowed: ["WEB-1080p", "Bluray-1080p"],
  qualityGroups: [["WEB-1080p", "Bluray-1080p"], ["Bluray-2160p"]], cutoff: "Bluray-1080p",
  upgradesAllowed: true, minFormatScore: 0, cutoffFormatScore: null, formatScores: {}, ...patch,
});
const snapshot = (profiles: unknown[] = [profile("a"), profile("b")]) => ({ profiles, formats: [{ id: "format-a", name: "Preferred audio" }] });

describe("saved profile comparison evidence", () => {
  it("projects real saved fields and preserves archive state without sharing mutable arrays", () => {
    const original = { profiles: [profile("a", { archivedAt: "2026-11-01T00:00:00Z", formatScores: { "format-a": -25 } })], formats: snapshot().formats };
    const result = parseProfileComparison(original);
    expect(result).toEqual(original);
    result!.profiles[0]!.allowed.push("SDTV");
    result!.profiles[0]!.qualityGroups![0]!.push("SDTV");
    result!.profiles[0]!.formatScores["format-a"] = 900;
    expect(original.profiles[0]!.allowed).not.toContain("SDTV");
    expect(original.profiles[0]!.qualityGroups![0]).not.toContain("SDTV");
    expect(original.profiles[0]!.formatScores["format-a"]).toBe(-25);
  });

  it("distinguishes a valid empty catalog from malformed evidence", () => {
    expect(parseProfileComparison({ profiles: [], formats: [] })).toEqual({ profiles: [], formats: [] });
    for (const invalid of [null, {}, { profiles: [] }, { profiles: null, formats: [] }, { profiles: [], formats: null }])
      expect(parseProfileComparison(invalid)).toBeNull();
  });

  it.each([
    { id: "" }, { name: " " }, { archivedAt: 0 }, { allowed: ["WEB-1080p", "WEB-1080p"] },
    { qualityGroups: [["WEB-1080p"], ["WEB-1080p"]] }, { qualityGroups: [[]] },
    { qualityGroups: "legacy" }, { minFormatScore: Number.NaN }, { cutoffFormatScore: Number.POSITIVE_INFINITY },
    { formatScores: { broken: "100" } }, { formatScores: null }, { upgradesAllowed: 1 },
  ])("rejects invalid saved evidence instead of showing a comparison: %j", patch => {
    expect(parseProfileComparison(snapshot([{ ...profile("a"), ...patch }]))).toBeNull();
  });

  it("rejects duplicate profile/custom-format IDs instead of choosing an arbitrary row", () => {
    expect(parseProfileComparison(snapshot([profile("a"), profile("a")]))).toBeNull();
    expect(parseProfileComparison({ ...snapshot(), formats: [{ id: "a", name: "First" }, { id: "a", name: "Second" }] })).toBeNull();
  });
});

describe("two or three profile rows", () => {
  it("requires two or three distinct identities", () => {
    for (const profiles of [[], [profile("a")], [profile("a"), profile("a")], [profile("a"), profile("b"), profile("c"), profile("d")]])
      expect(profileComparisonRows(profiles)).toEqual([]);
  });

  it("marks required field differences across all three profiles", () => {
    const rows = profileComparisonRows([profile("a"), profile("b", { cutoff: "WEB-1080p", minFormatScore: -50, formatScores: { "format-a": 200 } }),
      profile("c", { allowed: ["WEB-1080p"], cutoffFormatScore: 0, upgradesAllowed: false })]);
    for (const id of ["allowed", "cutoff", "minimum", "score-cutoff", "upgrades", "format:format-a"])
      expect(rows.find(row => row.id === id)?.differs).toBe(true);
    expect(rows.find(row => row.id === "format:format-a")?.values).toEqual([0, 200, 0]);
    expect(rows.find(row => row.id === "score-cutoff")?.values).toEqual([null, null, 0]);
    expect(rows.find(row => row.id === "ranking")?.differs).toBe(false);
  });

  it("ignores display-name changes, allowed-array order and equivalent-member order", () => {
    const before = profile("a");
    const after = profile("b", { allowed: [...before.allowed].reverse(), qualityGroups: [["Bluray-1080p", "WEB-1080p"], ["Bluray-2160p"]] });
    const source = structuredClone([before, after]);
    expect(profileComparisonRows([before, after]).every(row => !row.differs)).toBe(true);
    expect([before, after]).toEqual(source);
  });

  it("retains rank order and differentiates legacy ranking from custom groups", () => {
    const ranked = profile("a");
    const reordered = profile("b", { qualityGroups: [...ranked.qualityGroups!].reverse() });
    expect(profileComparisonRows([ranked, reordered]).find(row => row.id === "ranking")?.differs).toBe(true);
    expect(profileComparisonRows([ranked, profile("c", { qualityGroups: null })]).find(row => row.id === "ranking")?.values).toEqual(["Bluray-1080p = WEB-1080p → Bluray-2160p", null]);
  });

  it("treats absent and explicitly zero format scores equally, retaining negative and unknown IDs", () => {
    const rows = profileComparisonRows([profile("a", { formatScores: { known: 0, deleted: -100 } }), profile("b", { formatScores: { deleted: -100 } })]);
    expect(rows.find(row => row.id === "format:known")).toMatchObject({ values: [0, 0], differs: false });
    expect(rows.find(row => row.id === "format:deleted")).toMatchObject({ values: [-100, -100], differs: false });
    expect(profileComparisonRows([profile("a"), profile("b")], ["catalog-zero"]).find(row => row.id === "format:catalog-zero"))
      .toMatchObject({ values: [0, 0], differs: false });
  });

  it("does not read inherited object properties as format weights", () => {
    const scores = JSON.parse('{"__proto__":-100,"constructor":20}');
    const rows = profileComparisonRows([profile("a", { formatScores: scores }), profile("b")]);
    expect(rows.find(row => row.id === "format:__proto__")?.values).toEqual([-100, 0]);
    expect(rows.find(row => row.id === "format:constructor")?.values).toEqual([20, 0]);
  });

  it("disambiguates same-name formats and retains unknown IDs", () => {
    const formats = [{ id: "one", name: "Audio" }, { id: "two", name: "Audio" }, { id: "three", name: "HDR" }];
    expect(comparisonFormatName("one", formats)).toBe("Audio (one)");
    expect(comparisonFormatName("three", formats)).toBe("HDR");
    expect(comparisonFormatName("deleted-format", formats)).toBe("deleted-format");
  });
});
