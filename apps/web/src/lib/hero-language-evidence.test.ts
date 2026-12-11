import { describe, expect, it } from "vitest";
import type { VideoLanguageEvidencePage } from "@mediarr/contracts";
import { heroLanguageLabel, heroLanguageNextCursor, heroLanguageWindow, readHeroLanguageEvidence } from "./hero-language-evidence.js";
const id = "11111111-1111-4111-8111-111111111111";
const page = (): VideoLanguageEvidencePage => ({ kind: "movie", id, slot: null, cursor: null, nextCursor: null, complete: true, scannedTargets: 2, versionProfile: { id: "versions", name: null },
  groups: [{ id: "a".repeat(64), slot: "default", qualityProfile: { id: "quality", name: null }, subtitlePolicy: { state: "configured", profile: { id: "subs", name: "French only" } },
    counts: { targets: 2, presentMediaTargets: 1, missingMediaTargets: 1, audioUnknownTargets: 1, analysisUnknownTargets: 1, staleAnalysisTargets: 1 },
    audio: [{ language: "nl", rawTags: ["dut"], recordedTargets: 1 }],
    requirements: [{ language: "fr", forced: "no", hearingImpaired: "also", presentTargets: 0, missingTargets: 0, unknownTargets: 2, audioExcludedTargets: 0, belowCutoffTargets: 0 }] }] });
describe("recorded hero language evidence", () => {
  it("binds each response to the resource, kind and requested cursor", () => {
    expect(readHeroLanguageEvidence(page(), "movie", id, null).groups[0]!.requirements[0]!.language).toBe("fr");
    for (const [kind, resource, cursor] of [["series", id, null], ["movie", "foreign", null], ["movie", id, "foreign"]] as const)
      expect(() => readHeroLanguageEvidence(page(), kind, resource, cursor)).toThrow();
    expect(() => readHeroLanguageEvidence({ ...page(), slot: "foreign" }, "movie", id, null)).toThrow();
  });
  it("requires actual Belgium language tags and preserves generic Dutch without dialect inference", () => {
    const value = page(); value.groups[0]!.audio[0]!.language = "nl-be";
    expect(() => readHeroLanguageEvidence(value, "movie", id, null)).toThrow();
    value.groups[0]!.audio[0]!.rawTags = ["nl_BE"];
    expect(readHeroLanguageEvidence(value, "movie", id, null).groups[0]!.audio[0]!.language).toBe("nl-be");
    expect(heroLanguageLabel("dut")).toBe(heroLanguageLabel("nl"));
    expect(heroLanguageLabel("nl-be")).not.toBe(heroLanguageLabel("nl"));
  });
  it("fails closed for contradictory target partitions, duplicate policies and oversized pages", () => {
    const value = page(); value.groups[0]!.requirements.push({ ...value.groups[0]!.requirements[0]! });
    expect(() => readHeroLanguageEvidence(value, "movie", id, null)).toThrow();
    expect(() => readHeroLanguageEvidence({ ...page(), scannedTargets: 201 }, "movie", id, null)).toThrow();
    const missing = page(); missing.groups[0]!.counts.missingMediaTargets = 0;
    expect(() => readHeroLanguageEvidence(missing, "movie", id, null)).toThrow();
  });
  it("follows fresh refetch cursors, rejects cycles and rejects changed policy for the same group", () => {
    const first = { ...page(), complete: false, nextCursor: "new" }, last = { ...page(), cursor: "new" };
    expect(heroLanguageNextCursor(first, [first])).toBe("new");
    expect(heroLanguageNextCursor(last, [first, last])).toBeUndefined();
    const cycle = { ...last, nextCursor: "new", complete: false };
    expect(() => heroLanguageNextCursor(cycle, [first, cycle])).toThrow();
    const changed = { ...last, groups: structuredClone(last.groups) }; changed.groups[0]!.requirements[0]!.language = "en";
    expect(() => heroLanguageNextCursor(changed, [first, changed])).toThrow();
  });
  it("aggregates only displayed file/slot targets without inventing title counts or language requirements", () => {
    const first = { ...page(), complete: false, nextCursor: "next" }, last = { ...page(), cursor: "next" };
    const result = heroLanguageWindow([first, last]);
    expect(result.scanned).toBe(4); expect(result.groups[0]!.counts.missingMediaTargets).toBe(2);
    expect(result.groups[0]!.requirements.map(row => row.language)).toEqual(["fr"]);
    expect(result.groups[0]!.counts.staleAnalysisTargets).toBe(2);
    expect(result).not.toHaveProperty("episodeCount"); expect(result).not.toHaveProperty("total");
    expect(heroLanguageWindow([last]).windowed).toBe(true);
    expect(page().groups[0]!.counts.targets).toBe(2);
  });
});
