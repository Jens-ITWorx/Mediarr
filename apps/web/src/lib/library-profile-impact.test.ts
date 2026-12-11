import { describe, expect, it } from "vitest";
import { requireMassEditEvidence } from "./library-batch-evidence.js";
import { summarizeMassEdit, summarizeProfileImpact, type MassEditItemResult } from "./library-mass-edit.js";

const flags = (missing = false, upgrade = false, unknown = false) => ({ missing, upgrade, unknown });
const row = (id: string, before = flags(), after = flags(true)): MassEditItemResult => ({
  id, ok: true, revision: "a".repeat(64), representationProfile: "changed", impact: { before, after },
});
const change = { representationProfile: { representationProfileId: "reviewed-profile" } };
const blocked: MassEditItemResult = { id: "blocked", ok: false, code: "CONFLICT", message: "Prepared slots must be preserved" };
const receipt = (results = [row("a"), blocked]) => ({ kind: "movie", dryRun: true, requested: results.length,
  succeeded: results.filter(item => item.ok).length, failed: results.filter(item => !item.ok).length, denied: 0,
  results, profileImpact: summarizeProfileImpact(results) });

describe("reviewed bulk profile impact", () => {
  it("keeps overlapping series evidence and blocked titles distinct", () => {
    const results = [row("series", flags(), flags(true, true)), row("unknown", flags(false, false, true), flags(true)), blocked];
    expect(summarizeProfileImpact(results)).toEqual({ evaluatedTitles: 2, blockedTitles: 1, unknownTitles: 1,
      missingAfterTitles: 2, upgradeAfterTitles: 1, newlyMissingTitles: 1, newlyUpgradeTitles: 1 });
    expect(summarizeMassEdit(results, true).profileImpact).toEqual(summarizeProfileImpact(results));
  });
  it("never calls an unknown baseline a proven new upgrade", () => {
    expect(summarizeProfileImpact([row("a", flags(false, false, true), flags(false, true))])).toMatchObject({
      unknownTitles: 1, upgradeAfterTitles: 1, newlyUpgradeTitles: 0,
    });
    expect(summarizeProfileImpact([row("a", flags(true, true), flags(true, true))])).toMatchObject({ newlyMissingTitles: 0, newlyUpgradeTitles: 0 });
  });
  it("retains an all-blocked review and does not offer those titles for apply", () => {
    const summary = summarizeMassEdit([blocked], true);
    expect(summary.profileImpact).toMatchObject({ evaluatedTitles: 0, blockedTitles: 1 });
    expect(summary.revisions).toEqual({});
    expect(requireMassEditEvidence(receipt([blocked]), ["blocked"], "movie", true, change)).toEqual([blocked]);
  });
  it("combines completed bounded batches without treating a batch cap as a global title count", () => {
    const results = Array.from({ length: 101 }, (_, index) => row(String(index)));
    expect(summarizeMassEdit(results, true).profileImpact).toMatchObject({ evaluatedTitles: 101, missingAfterTitles: 101 });
  });
  it("binds profile counts to complete per-item evidence before a preview can authorize apply", () => {
    expect(requireMassEditEvidence(receipt(), ["a", "blocked"], "movie", true, change)).toHaveLength(2);
    for (const corrupt of [
      (value: ReturnType<typeof receipt>) => Reflect.deleteProperty(value, "profileImpact"),
      (value: ReturnType<typeof receipt>) => { value.profileImpact.newlyMissingTitles = 0; },
      (value: ReturnType<typeof receipt>) => { value.profileImpact.blockedTitles = 0; },
      (value: ReturnType<typeof receipt>) => Reflect.deleteProperty(value.results[0]!, "impact"),
      (value: ReturnType<typeof receipt>) => { Object.assign(value.results[0]!, { impact: { before: flags(), after: {} } }); },
    ]) {
      const value = structuredClone(receipt()); corrupt(value);
      expect(() => requireMassEditEvidence(value, ["a", "blocked"], "movie", true, change)).toThrow();
    }
  });
  it("leaves tag-only receipts independent from profile impact", () => {
    const value = { kind: "movie", dryRun: true, requested: 1, succeeded: 1, failed: 0, denied: 0,
      results: [{ id: "a", ok: true, revision: "a".repeat(64), tags: "changed" }] };
    expect(requireMassEditEvidence(value, ["a"], "movie", true, { tags: { add: [3], remove: [] } })).toHaveLength(1);
    expect(summarizeMassEdit(value.results as MassEditItemResult[]).profileImpact).toBeUndefined();
  });
});
