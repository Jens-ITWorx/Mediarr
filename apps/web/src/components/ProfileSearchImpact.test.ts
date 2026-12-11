import { describe, expect, it } from "vitest";
import { searchRelevantDraft } from "./ProfileSearchImpact.js";
import type { ProfileSemanticValues } from "../lib/profile-semantic-diff.js";
const base: ProfileSemanticValues = { name: "HD", allowed: ["WEBDL-1080p", "Bluray-1080p"], qualityGroups: null, cutoff: "WEBDL-1080p", upgradesAllowed: true, minFormatScore: 0, cutoffFormatScore: null, formatScores: {}, sizeLimits: {} };
describe("automatic profile impact draft", () => {
  it("includes every cutoff and score change without treating a rename as upgrade evidence", () => {
    expect(searchRelevantDraft(base, { ...base, name: "Renamed" })).toBeNull();
    expect(searchRelevantDraft(base, { ...base, minFormatScore: 5 })).toEqual({ minFormatScore: 5 });
    expect(searchRelevantDraft(base, { ...base, cutoffFormatScore: 100, formatScores: { format: 75 } })).toEqual({ cutoffFormatScore: 100, formatScores: { format: 75 } });
    expect(searchRelevantDraft(base, { ...base, cutoff: "Bluray-1080p" })).toEqual({ cutoff: "Bluray-1080p" });
  });
  it("keeps quality membership, equivalence members and zero-score maps semantically stable", () => {
    expect(searchRelevantDraft(base, { ...base, allowed: [...base.allowed].reverse(), formatScores: { unused: 0 } })).toBeNull();
    const grouped = { ...base, qualityGroups: [["WEBDL-1080p", "Bluray-1080p"]] };
    expect(searchRelevantDraft(grouped, { ...grouped, qualityGroups: [["Bluray-1080p", "WEBDL-1080p"]] })).toBeNull();
    expect(searchRelevantDraft(grouped, { ...grouped, qualityGroups: [["Bluray-1080p"], ["WEBDL-1080p"]] })).toEqual({ qualityGroups: [["Bluray-1080p"], ["WEBDL-1080p"]] });
  });
});
