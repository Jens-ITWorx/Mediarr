import { describe, expect, it } from "vitest";
import { bulkAddBody, classifyBulkMatch, parseBulkList } from "./bulk-paste.js";

describe("pasting a list to add in bulk (FE114)", () => {
  it("turns lines, bullets, years and links into lookups without duplicates", () => {
    const entries = parseBulkList("1. Dune (2021)\n- Arrival 2016\nhttps://www.imdb.com/title/tt1160419/\n\nDune (2021)\ntmdb:438631\nX");
    expect(entries.map((e) => [e.query, e.year, e.byId])).toEqual([
      ["Dune", 2021, false],
      ["Arrival", 2016, false],
      ["tt1160419", null, true],
      ["tmdb:438631", null, true],
    ]);
    expect(parseBulkList("1917")).toEqual([{ line: "1917", query: "1917", year: null, byId: false }]);
  });
  it("is bounded", () => {
    expect(parseBulkList(Array.from({ length: 80 }, (_, i) => `Title ${i}`).join("\n"))).toHaveLength(50);
  });
  it("pre-selects only confident matches and keeps the rest for review", () => {
    const dune = { tmdbId: "438631", title: "Dune", year: 2021, libraryId: null };
    const dune84 = { tmdbId: "841", title: "Dune", year: 1984, libraryId: null };
    expect(classifyBulkMatch({ line: "", query: "Dune", year: 2021, byId: false }, [dune, dune84], false).state).toBe("confident");
    expect(classifyBulkMatch({ line: "", query: "Dune", year: null, byId: false }, [dune, dune84], false).state).toBe("unsure");
    expect(classifyBulkMatch({ line: "", query: "tt1160419", year: null, byId: true }, [dune], true).state).toBe("confident");
    expect(classifyBulkMatch({ line: "", query: "Dune", year: 2021, byId: false }, [{ ...dune, libraryId: "x" }], false).state).toBe("inLibrary");
    expect(classifyBulkMatch({ line: "", query: "Nothing", year: null, byId: false }, [], false).state).toBe("notFound");
  });
  it("builds the normal add body", () => {
    expect(bulkAddBody("series", { tmdbId: "1", title: "Severance", year: 2022, libraryId: null })).toEqual({ title: "Severance", year: 2022, tmdbId: "1", monitored: true, monitorMode: "all" });
    expect(bulkAddBody("movie", { tmdbId: "2", title: "X", year: null, libraryId: null })).toEqual({ title: "X", tmdbId: "2", monitored: true });
  });
});
