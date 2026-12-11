import { describe, expect, it } from "vitest";
import type { QualityProfileImpactResponse } from "@mediarr/contracts";
import type { ProfileSemanticValues } from "./profile-semantic-diff.js";
import { profileImpactDraftKey, profileImpactRequest, readProfileImpactResponse, searchRelevantDraft } from "./profile-search-impact.js";
const id = "11111111-1111-4111-8111-111111111111", version = "2026-11-07T00:00:00.000Z";
const current: ProfileSemanticValues = { name: "HD", allowed: ["WEBDL-1080p", "Bluray-1080p"], qualityGroups: null, cutoff: "WEBDL-1080p", upgradesAllowed: true, minFormatScore: 0, cutoffFormatScore: null, formatScores: {}, sizeLimits: {} };
const policy = () => ({ profileId: id, allowed: current.allowed, qualityGroups: current.qualityGroups, cutoff: current.cutoff, upgradesAllowed: current.upgradesAllowed, minFormatScore: current.minFormatScore, cutoffFormatScore: current.cutoffFormatScore, formatScores: current.formatScores });
const request = () => profileImpactRequest(id, version, { cutoffFormatScore: 100 });
const response = (): QualityProfileImpactResponse => ({ binding: { profileId: id, updatedAt: version, draft: request().draft }, impact: {
  area: "quality-profile", before: policy(), after: { ...policy(), cutoffFormatScore: 100 }, affectedEntities: { value: 1, confidence: "estimated" }, existingFiles: { value: 0, confidence: "known" },
  estimatedOps: { hardlinkPreservingMoves: 0, crossDeviceCopies: 0, collisions: 0, confidence: "estimated" }, estimatedDataMovementBytes: { value: 0, confidence: "estimated" }, rollback: { possible: true, note: "Recorded policy can be restored" },
  searches: { scope: "bounded-current-video-candidates", scanned: 1, scanLimit: 400, unknownBefore: 0, unknownAfter: 0, upgradeTargetsBefore: 2, upgradeTargetsAfter: 3, newlyEligible: 1, noLongerEligible: 0, complete: true, sampleNewlyEligible: [`movie:${id}#default`], sampleNoLongerEligible: [] },
} });
describe("bounded profile impact evidence", () => {
  it("binds request to a saved profile version and accepts all finite score fields", () => {
    expect(profileImpactRequest(id, version, { minFormatScore: 5, cutoffFormatScore: null, formatScores: { format: -50 } }).draft).toEqual({ minFormatScore: 5, cutoffFormatScore: null, formatScores: { format: -50 } });
    for (const draft of [{ minFormatScore: NaN }, { cutoffFormatScore: Infinity }, { formatScores: { format: NaN } }]) expect(() => profileImpactRequest(id, version, draft)).toThrow();
    expect(() => profileImpactRequest(id, "unknown", {})).toThrow();
  });
  it("separates scanned candidates from representation-slot targets, which can outnumber candidates", () => {
    const parsed = readProfileImpactResponse(response(), request(), current);
    expect(parsed.impact.searches.scanned).toBe(1); expect(parsed.impact.searches.upgradeTargetsAfter).toBe(3);
  });
  it("refuses foreign profile/version/draft evidence", () => {
    for (const binding of [{ ...response().binding, profileId: "22222222-2222-4222-8222-222222222222" }, { ...response().binding, updatedAt: "2026-11-08T00:00:00.000Z" }, { ...response().binding, draft: { cutoffFormatScore: 10 } }]) expect(() => readProfileImpactResponse({ ...response(), binding }, request(), current)).toThrow();
  });
  it("refuses changed baseline, ignored draft scores and unrelated policy changes", () => {
    const baseline = response(); baseline.impact.before.minFormatScore = 50;
    const ignored = response(); ignored.impact.after.cutoffFormatScore = null;
    const unrelated = response(); unrelated.impact.after.allowed = ["Bluray-1080p"];
    for (const value of [baseline, ignored, unrelated]) expect(() => readProfileImpactResponse(value, request(), current)).toThrow();
  });
  it("keeps unknown counts independent of complete scans and rejects impossible unknown or delta counts", () => {
    const unknown = response(); unknown.impact.searches.unknownBefore = 1; unknown.impact.searches.scanned = 2;
    expect(readProfileImpactResponse(unknown, request(), current).impact.searches).toMatchObject({ complete: true, unknownBefore: 1 });
    for (const patch of [{ scanned: 401 }, { unknownBefore: 2 }, { newlyEligible: 4 }, { noLongerEligible: 3 }]) expect(() => readProfileImpactResponse({ ...response(), impact: { ...response().impact, searches: { ...response().impact.searches, ...patch } } }, request(), current)).toThrow();
  });
  it("represents min-score-only changes without inventing extra upgrade targets", () => {
    const draft = searchRelevantDraft(current, { ...current, minFormatScore: 5 })!;
    const input = profileImpactRequest(id, version, draft), value = response();
    value.binding.draft = draft; value.impact.after = { ...policy(), minFormatScore: 5 }; value.impact.affectedEntities.value = 0;
    value.impact.searches = { ...value.impact.searches, upgradeTargetsAfter: 2, newlyEligible: 0, sampleNewlyEligible: [] };
    expect(readProfileImpactResponse(value, input, current).impact.searches.newlyEligible).toBe(0);
  });
  it("distinguishes invalid numeric draft states from a valid nullable cutoff and stabilizes map order", () => {
    expect(profileImpactDraftKey({ cutoffFormatScore: NaN })).not.toBe(profileImpactDraftKey({ cutoffFormatScore: null }));
    expect(profileImpactDraftKey({ formatScores: { a: 1, b: 2 } })).toBe(profileImpactDraftKey({ formatScores: { b: 2, a: 1 } }));
  });
});
