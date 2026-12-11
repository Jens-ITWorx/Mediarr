import { describe, expect, it } from "vitest";
import {
  libraryLanguages,
  matchesLanguage,
  missesDesiredFormat,
  workLanguageLabel,
} from "./book-library-filters.js";

const fulfilled = { state: "fulfilled" as const, monitored: true };
const wanted = { state: "wanted" as const, monitored: true };

describe("book library filters", () => {
  it("finds works that have one format but still want another", () => {
    expect(missesDesiredFormat({ formats: [fulfilled, wanted] })).toBe(true);
    expect(missesDesiredFormat({ formats: [wanted] })).toBe(false);
    expect(missesDesiredFormat({ formats: [fulfilled] })).toBe(false);
    expect(missesDesiredFormat({ formats: [fulfilled, { ...wanted, monitored: false }] })).toBe(false);
  });

  it("labels and filters edition languages", () => {
    const works = [
      { formats: [], languages: ["nl", "en"] },
      { formats: [], languages: ["en"] },
      { formats: [] },
    ];
    expect(workLanguageLabel(works[0]!)).toBe("NL · EN");
    expect(workLanguageLabel(works[2]!)).toBe("");
    expect(libraryLanguages(works)).toEqual(["en", "nl"]);
    expect(works.filter((w) => matchesLanguage(w, "nl"))).toHaveLength(1);
    expect(works.filter((w) => matchesLanguage(w, "all"))).toHaveLength(3);
  });
});
