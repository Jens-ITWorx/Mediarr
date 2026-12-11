import { describe, expect, it } from "vitest";
import { parseNaturalLibraryQuery, subtitleFilterLabel } from "./library-natural-query.js";
import { libraryListParams, parseVideoLibraryFilters } from "./video-library-filters.js";

describe("FE115 plain-language library filters", () => {
  it("turns the reference sentence into existing filters", () => {
    const result = parseNaturalLibraryQuery("Films uit 2024 in 4K zonder Nederlandse ondertitels");
    expect(result.domain).toBe("movie");
    expect(result.search).toEqual({ year: 2024, filter: "quality-2160p", subtitle: "-nl" });
    expect(result.ignored).toEqual([]);
  });
  it("understands English, decades, watch state and known genres", () => {
    const result = parseNaturalLibraryQuery("unwatched animation movies from the 90s with english subtitles", ["Animation", "Drama"]);
    expect(result.search).toMatchObject({ decade: 1990, filter: "unwatched", genre: "Animation", subtitle: "en" });
    expect(result.domain).toBe("movie");
  });
  it("assumes Dutch for subtitles without a language and says so", () => {
    const result = parseNaturalLibraryQuery("4K met ondertitels");
    expect(result.search.subtitle).toBe("nl");
    expect(result.understood).toContainEqual({ kind: "subtitle", value: "nl", assumedLanguage: true });
  });
  it("reports conflicts and unknown words instead of guessing", () => {
    const result = parseNaturalLibraryQuery("gezien 4K blauwe");
    expect(result.search.filter).toBe("watched");
    expect(result.conflicts).toEqual(["quality-2160p"]);
    expect(result.ignored).toEqual(["blauwe"]);
    const series = parseNaturalLibraryQuery("series in 4K");
    expect(series.domain).toBe("series");
    expect(series.search.filter).toBeUndefined();
    expect(series.conflicts).toEqual(["quality-2160p"]);
    expect(parseNaturalLibraryQuery("").understood).toEqual([]);
  });
  it("keeps year and subtitle in the shared URL/list parameters", () => {
    expect(parseVideoLibraryFilters({ year: "2024", subtitle: "-nl" })).toEqual({ year: 2024, subtitle: "-nl" });
    expect(parseVideoLibraryFilters({ year: "24", subtitle: "nl-x" })).toEqual({});
    expect(libraryListParams({ year: 2024, subtitle: "-nl" }).toString()).toBe("year=2024&subtitle=-nl");
    expect(subtitleFilterLabel("-nl")).toMatch(/./);
  });
});
