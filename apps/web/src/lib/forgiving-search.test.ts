import { describe, expect, it } from "vitest";
import { editDistance, foldText, forgivingMatch, narrowByYear, parseReleaseName, splitYearAndSeason } from "./forgiving-search.js";

describe("SN035 forgiving search", () => {
  it("folds accents and punctuation", () => {
    expect(foldText("Amélie — Pokémon!")).toBe("amelie pokemon");
  });

  it("counts a transposition as one edit", () => {
    expect(editDistance("downlaods", "downloads")).toBe(1);
    expect(editDistance("abc", "xyzabc", 2)).toBe(3);
  });

  it("keeps the previous two bands for insertions followed by transpositions", () => {
    expect(editDistance("abcdefgh", "xabcdegfh", 2)).toBe(2);
    expect(editDistance("xabcdegfh", "abcdefgh", 2)).toBe(2);
    expect(editDistance("ab", "", 2)).toBe(2);
    expect(editDistance("a".repeat(8192), "a".repeat(8191) + "b", 1)).toBe(1);
  });

  it("finds typos and missing accents, but not short nonsense", () => {
    expect(forgivingMatch("Downloads", "dowloads")).toBe(true);
    expect(forgivingMatch("Le fabuleux destin d'Amélie Poulain", "amelie")).toBe(true);
    expect(forgivingMatch("Pokémon", "pokemon")).toBe(true);
    expect(forgivingMatch("Downloads", "dowlo")).toBe(true);
    expect(forgivingMatch("Indexers", "xyz")).toBe(false);
    expect(forgivingMatch("Calendar", "cat")).toBe(false);
    expect(forgivingMatch(["Subtitles", "bazarr"], "bazar")).toBe(true);
  });
});

describe("SN054 release names", () => {
  it("reads title and year from a film release", () => {
    expect(parseReleaseName("Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX")).toEqual({
      title: "Dune Part Two",
      year: 2024,
      series: false,
    });
  });

  it("recognises an episode as a series", () => {
    expect(parseReleaseName("Severance.S02E03.1080p.WEB.h264-ETHEL")).toEqual({
      title: "Severance",
      year: null,
      series: true,
    });
  });

  it("keeps a year that is part of the title before the release year", () => {
    expect(parseReleaseName("Blade.Runner.2049.2017.1080p.BluRay.x264")).toMatchObject({
      title: "Blade Runner 2049",
      year: 2017,
    });
  });

  it("ignores ordinary text", () => {
    expect(parseReleaseName("dune 2021")).toBeNull();
    expect(parseReleaseName("downloads")).toBeNull();
    expect(parseReleaseName("some.dotted.words")).toBeNull();
  });
});

describe("year and season in a typed search (SN050)", () => {
  it("splits a trailing year or season from the title", () => {
    expect(splitYearAndSeason("dune 2021")).toEqual({ title: "dune", year: 2021, season: null });
    expect(splitYearAndSeason("Dune (2021)")).toEqual({ title: "Dune", year: 2021, season: null });
    expect(splitYearAndSeason("breaking bad s02")).toEqual({ title: "breaking bad", year: null, season: 2 });
    expect(splitYearAndSeason("the bear seizoen 3")).toEqual({ title: "the bear", year: null, season: 3 });
    expect(splitYearAndSeason("the office 2005 season 4")).toEqual({ title: "the office", year: 2005, season: 4 });
  });
  it("keeps a lone year or plain title as the title", () => {
    expect(splitYearAndSeason("1917")).toEqual({ title: "1917", year: null, season: null });
    expect(splitYearAndSeason("alien")).toEqual({ title: "alien", year: null, season: null });
  });
  it("narrows hits to the typed year only when some carry it", () => {
    const hits = [{ id: "a", year: 1984 }, { id: "b", year: 2021 }, { id: "c", year: null }];
    expect(narrowByYear(hits, 2021).map((h) => h.id)).toEqual(["b"]);
    expect(narrowByYear(hits, 2049).map((h) => h.id)).toEqual(["a", "b", "c"]);
    expect(narrowByYear(hits, null)).toHaveLength(3);
  });
});
