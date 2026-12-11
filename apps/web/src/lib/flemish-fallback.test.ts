import { describe, expect, it } from "vitest";
import { hasFlemishFallback, withFlemishFallback, withFlemishPreference } from "./flemish-fallback.js";

describe("Flemish fallback in language profiles (ST077)", () => {
  it("adds both directions to an empty draft", () => {
    const rows = withFlemishFallback([]);
    expect(rows).toEqual([
      { language: "nl-be", alternatives: "nl, nl-nl" },
      { language: "nl", alternatives: "nl-be" },
      { language: "nl-nl", alternatives: "nl-be, nl" },
    ]);
    expect(hasFlemishFallback(rows)).toBe(true);
  });
  it("merges into existing rows and keeps other rows", () => {
    const rows = withFlemishFallback([{ language: "NL", alternatives: "af" }, { language: "pt", alternatives: "pt-br" }]);
    expect(rows[0]).toEqual({ language: "NL", alternatives: "af, nl-be" });
    expect(rows[1]).toEqual({ language: "pt", alternatives: "pt-br" });
    expect(hasFlemishFallback([{ language: "nl", alternatives: "nl-be" }])).toBe(false);
  });
});

describe("explicit Flemish preference (FE112)", () => {
  const dutch = { language: "nl-NL", forced: "only", hearingImpaired: "also", minScore: "91", cutoffScore: "108", extra: "preserved" };
  it("changes only the Dutch requirement language and adds existing fallback maps in a local draft", () => {
    const original = [dutch, { ...dutch, language: "en" }], rows = [{ language: "de", alternatives: "de-at" }];
    const result = withFlemishPreference(original, rows);
    expect(result.state).toBe("ready");
    if (result.state !== "ready") return;
    expect(result.requirements).toEqual([{ ...dutch, language: "nl-be" }, original[1]]);
    expect(result.equivalences).toContainEqual(rows[0]);
    expect(hasFlemishFallback(result.equivalences)).toBe(true);
    expect(original[0]?.language).toBe("nl-NL");
    expect(withFlemishPreference(result.requirements, result.equivalences)).toMatchObject({ state: "ready", changed: false });
  });
  it("refuses competing requirements and duplicate equivalence rows without silently merging scores or flags", () => {
    expect(withFlemishPreference([dutch, { ...dutch, language: "nl-be", minScore: "1" }], []).state).toBe("conflict");
    expect(withFlemishPreference([dutch], [{ language: "NL-BE", alternatives: "nl" }, { language: "nl-be", alternatives: "nl-nl" }]).state).toBe("equivalence-conflict");
    expect(withFlemishPreference([{ ...dutch, language: "en" }], []).state).toBe("no-dutch");
    expect(withFlemishPreference([dutch], Array.from({ length: 64 }, (_, index) => ({ language: `x${index}`, alternatives: "en" }))).state).toBe("limit");
    expect(withFlemishPreference([dutch, { ...dutch, language: "nl-be", forced: "no" }], []).state).toBe("ready");
  });
});
