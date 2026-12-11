import { describe, expect, it } from "vitest";
import {
  insertPhrases,
  presetReleaseRestrictionDraft,
  RESTRICTION_ALTERNATIVE_LIMIT,
  RESTRICTION_PRESETS,
  splitPhraseList,
  validateReleaseRestrictionDraft,
  type ReleaseRestrictionDraft,
} from "./release-restrictions.js";

const phrase = (value: string) => ({ type: "phrase" as const, value, flags: "" as const });

describe("ST037 phrase lists", () => {
  it("splits a pasted list on commas, semicolons and line breaks, without blanks or repeats", () => {
    expect(splitPhraseList(" CAM, hdcam ;TS\n\nts,, Telesync\r\n")).toEqual([
      "CAM",
      "hdcam",
      "TS",
      "Telesync",
    ]);
    expect(splitPhraseList("   ")).toEqual([]);
  });

  it("puts the phrases in place of the edited one and keeps the rest in order", () => {
    const result = insertPhrases([phrase("x264"), phrase(""), phrase("dubbed")], 1, ["CAM", "TS"]);
    expect(result.alternatives.map((alternative) => alternative.value)).toEqual([
      "x264",
      "CAM",
      "TS",
      "dubbed",
    ]);
    expect(result.dropped).toBe(0);
  });

  it("does not add a phrase twice and keeps an empty slot for the next phrase", () => {
    const result = insertPhrases([phrase("cam"), phrase("ts")], 1, ["TS", "HDTS", ""]);
    expect(result.alternatives.map((alternative) => alternative.value)).toEqual(["cam", "TS", "HDTS", ""]);
  });

  it("never exceeds the rule limit and reports what did not fit", () => {
    const full: ReleaseRestrictionDraft["alternatives"] = Array.from(
      { length: RESTRICTION_ALTERNATIVE_LIMIT - 1 },
      (_, index) => phrase(`term${index}`)
    );
    const result = insertPhrases([...full, phrase("")], RESTRICTION_ALTERNATIVE_LIMIT - 1, ["a", "b", "c"]);
    expect(result.alternatives).toHaveLength(RESTRICTION_ALTERNATIVE_LIMIT);
    expect(result.dropped).toBe(2);
  });

  it("never leaves a rule without any alternative", () => {
    expect(insertPhrases([phrase("")], 0, []).alternatives).toEqual([phrase("")]);
  });
});

describe("ST039 reject presets", () => {
  it("opens every preset as a disabled reject draft that passes shape validation", () => {
    for (const preset of RESTRICTION_PRESETS) {
      const draft = presetReleaseRestrictionDraft(preset.id, "Preset", null);
      expect(draft.enabled).toBe(false);
      expect(draft.mode).toBe("reject");
      expect(draft.alternatives.every((alternative) => alternative.type === "regex" && alternative.flags === "i")).toBe(true);
      expect(validateReleaseRestrictionDraft(draft).valid).toBe(true);
    }
  });

  it("matches the release tags as whole words, not inside ordinary titles", () => {
    const camTs = RESTRICTION_PRESETS.find((preset) => preset.id === "camTs")!;
    const matches = (title: string) =>
      camTs.patterns.some((pattern) => new RegExp(pattern, "i").test(title));
    expect(matches("Movie.2024.HDCAM.x264-GRP")).toBe(true);
    expect(matches("Movie.2024.TS.XviD-GRP")).toBe(true);
    expect(matches("Movie 2024 TELESYNC 720p")).toBe(true);
    expect(matches("Shorts.2024.1080p.WEB-DL")).toBe(false);
    expect(matches("Camera.Obscura.2024.1080p.BluRay")).toBe(false);
    const hc = RESTRICTION_PRESETS.find((preset) => preset.id === "hardcodedSubs")!;
    expect(hc.patterns.some((pattern) => new RegExp(pattern, "i").test("Film.2023.720p.HC.WEBRip"))).toBe(true);
    expect(hc.patterns.some((pattern) => new RegExp(pattern, "i").test("Hachiko.2009.1080p"))).toBe(false);
  });

  it("keeps the context profile of the current view", () => {
    const profileId = "29d4b238-8282-4f70-b5c4-f8f6ea2e5a4d";
    const draft = presetReleaseRestrictionDraft("upscaled", "Upscaled", profileId);
    expect(draft.scopeType).toBe("profile");
    expect(draft.scopeId).toBe(profileId);
  });
});
