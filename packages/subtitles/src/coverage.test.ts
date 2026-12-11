import { describe, expect, it } from "vitest";
import { evaluateSubtitleCoverage } from "./coverage.js";
import type { LanguageProfile } from "./languages.js";
const profile: LanguageProfile = {
  id: "fixture",
  name: "Fixture",
  requirements: [
    { language: "nl", forced: "no", hearingImpaired: "also", minScore: 0, cutoffScore: 70 },
  ],
  audioExclusions: [],
  equivalences: {},
};
describe("pure recorded subtitle coverage", () => {
  it("distinguishes missing, recorded present and below-cutoff without any I/O", () => {
    expect(evaluateSubtitleCoverage(profile, [], [])[0]?.state).toBe("missing");
    expect(
      evaluateSubtitleCoverage(
        profile,
        [],
        [{ language: "nl", forced: 0, hearing_impaired: 0, score: 20, kind: "external" }]
      )[0]
    ).toMatchObject({ state: "below_cutoff", existingScore: 20 });
    expect(
      evaluateSubtitleCoverage(
        profile,
        [],
        [{ language: "nl", forced: 0, hearing_impaired: 0, score: null, kind: "embedded" }]
      )[0]?.state
    ).toBe("present");
  });
  it("keeps unscored operator originals present while downloaded unscored artifacts remain upgradeable", () => {
    const original = {
      language: "nl",
      forced: 0,
      hearing_impaired: 0,
      score: null,
      kind: "external" as const,
      origin: "original",
    };
    expect(evaluateSubtitleCoverage(profile, [], [original])[0]?.state).toBe("present");
    expect(
      evaluateSubtitleCoverage(profile, [], [{ ...original, origin: "downloaded" }])[0]?.state
    ).toBe("below_cutoff");
  });
  it("preserves raw provider language ABI and explicit regional mappings", () => {
    const artifact = {
      language: "nl-be",
      forced: 0,
      hearing_impaired: 0,
      score: 100,
      kind: "external" as const,
    };
    expect(evaluateSubtitleCoverage(profile, [], [artifact])[0]?.state).toBe("missing");
    expect(
      evaluateSubtitleCoverage({ ...profile, equivalences: { nl: ["nl-be"] } }, [], [artifact])[0]
        ?.state
    ).toBe("present");
    expect(
      evaluateSubtitleCoverage(profile, [], [{ ...artifact, language: "dut" }])[0]?.state
    ).toBe("missing");
  });
  it("preserves audio exclusion and forced-only requirements", () => {
    expect(
      evaluateSubtitleCoverage({ ...profile, audioExclusions: ["nl"] }, ["nl"], [])[0]?.state
    ).toBe("audio_excluded");
    expect(
      evaluateSubtitleCoverage(
        {
          ...profile,
          audioExclusions: ["nl"],
          requirements: [{ ...profile.requirements[0]!, forced: "only" }],
        },
        ["nl"],
        []
      )[0]?.state
    ).toBe("missing");
  });
});
