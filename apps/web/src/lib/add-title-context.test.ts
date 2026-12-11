import { describe, expect, it } from "vitest";
import { isProvisionalTitle, namesakeContext } from "./add-title-context.js";

describe("FS059 provisional titles", () => {
  it("recognises working titles", () => {
    expect(isProvisionalTitle("Untitled Annabelle Film")).toBe(true);
    expect(isProvisionalTitle("Avengers 6 (TBA)")).toBe(true);
    expect(isProvisionalTitle("Project Hail")).toBe(true);
  });
  it("leaves real titles alone", () => {
    expect(isProvisionalTitle("Dune")).toBe(false);
    expect(isProvisionalTitle("The Untouchables")).toBe(false);
    expect(isProvisionalTitle("Project Hail Mary")).toBe(false);
  });
});

describe("FS053 namesake context", () => {
  const hit = (tmdbId: string, title: string, extra: Partial<{ year: number; date: string; language: string; originCountry: string[]; originalTitle: string }> = {}) => ({
    tmdbId,
    title,
    originalTitle: extra.originalTitle ?? null,
    year: extra.year ?? null,
    language: extra.language ?? null,
    date: extra.date ?? null,
    originCountry: extra.originCountry,
  });

  it("adds facts only to candidates that share a title", () => {
    const context = namesakeContext(
      [
        hit("1", "Dune", { year: 1984, date: "1984-12-14", language: "en" }),
        hit("2", "dune", { year: 2021, date: "2021-09-15", language: "en", originCountry: ["US"] }),
        hit("3", "Arrival", { year: 2016 }),
      ],
      "movie"
    );
    expect(context.get("1")).toBe("Film · 1984-12-14 · Language EN");
    expect(context.get("2")).toBe("Film · 2021-09-15 · Language EN · US");
    expect(context.has("3")).toBe(false);
  });
});
