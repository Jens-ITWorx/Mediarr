import { describe, expect, it } from "vitest";
import { episodeRanges, isAbridgedClaim, isPackClaim, packContents } from "./pack-contents.js";

const coverage = {
  seasons: [
    {
      seasonNumber: 1,
      episodes: [1, 2, 3, 4].map((n) => ({ episodeNumber: n, monitored: true, hasFile: n !== 3 })),
    },
    {
      seasonNumber: 2,
      episodes: [1, 2].map((n) => ({ episodeNumber: n, monitored: true, hasFile: false })),
    },
  ],
};

describe("FS075 pack contents", () => {
  it("is not a pack for a single episode", () => {
    expect(isPackClaim({ seasons: [1], episodes: [2] })).toBe(false);
    expect(packContents({ seasons: [1], episodes: [2] }, coverage)).toBeNull();
  });
  it("expands a full-season claim to the episodes the library knows", () => {
    const result = packContents({ seasons: [1], episodes: [], isFullSeason: true }, coverage)!;
    expect(result.seasons[0]).toMatchObject({ basis: "full-season", have: 3, missing: [3], seasonKnown: true });
    expect(result.totalKnown).toBe(4);
    expect(result.totalHave).toBe(3);
  });
  it("uses the listed episode range and marks unknown episodes", () => {
    const result = packContents({ seasons: [1], episodes: [3, 4, 5] }, coverage)!;
    expect(result.seasons[0]!.basis).toBe("listed");
    expect(result.seasons[0]!.episodes).toEqual([
      { episodeNumber: 3, known: true, hasFile: false },
      { episodeNumber: 4, known: true, hasFile: true },
      { episodeNumber: 5, known: false, hasFile: false },
    ]);
    expect(result.seasons[0]!.missing).toEqual([3]);
  });
  it("covers every claimed season of a multi-season pack and an unknown season honestly", () => {
    const result = packContents({ seasons: [2, 3], isMultiSeason: true }, coverage)!;
    expect(result.seasons.map((season) => [season.seasonNumber, season.seasonKnown, season.missing])).toEqual([
      [2, true, [1, 2]],
      [3, false, []],
    ]);
  });
  it("uses the library's seasons for a complete-series claim without season numbers", () => {
    const result = packContents({ isCompleteSeries: true }, coverage)!;
    expect(result.seasons.map((season) => season.seasonNumber)).toEqual([1, 2]);
  });
  it("formats compact episode ranges", () => {
    expect(episodeRanges([5, 1, 2, 3])).toBe("E01–E03, E05");
    expect(episodeRanges([])).toBe("");
  });
});

describe("OM050 abridged claim", () => {
  it("matches only an explicit abridged word", () => {
    expect(isAbridgedClaim("Book.Title.Abridged.MP3")).toBe(true);
    expect(isAbridgedClaim("Book.Title.Unabridged.MP3")).toBe(false);
    expect(isAbridgedClaim("Book Title (Abridged, Unabridged mix)")).toBe(false);
    expect(isAbridgedClaim("Book.Title.MP3")).toBe(false);
  });
});
