import { describe, expect, it } from "vitest";
import { filterOptionLabel, nextPageAnchor, parseListSearch, uniqueById } from "./library-list.js";
import { isCanonicalPublicVideoListParams } from "./library-list-search.js";
import { libraryListParams } from "./video-library-filters.js";

/** P0D — the URL is the view state; unknown or malformed values must drop, never throw. */
describe("parseListSearch", () => {
  it("keeps only known, well-formed values and trims/limits the query", () => {
    expect(
      parseListSearch({ q: "  dalmatians ", filter: "missing", sort: "year", order: "desc" })
    ).toEqual({
      q: "dalmatians",
      filter: "missing",
      sort: "year",
      order: "desc",
    });
    expect(parseListSearch({ q: "x".repeat(300) }).q).toHaveLength(200);
  });

  it("keeps the watch-state and not-yet-out filters (FE002, FS001)", () => {
    for (const filter of ["unwatched", "partial", "watched", "notyet"])
      expect(parseListSearch({ filter }).filter).toBe(filter);
  });

  it("drops unknown filters/sorts/orders and empty queries", () => {
    expect(
      parseListSearch({ q: "   ", filter: "everything", sort: "rating", order: "sideways" })
    ).toEqual({});
    expect(parseListSearch({ q: 42, filter: null, sort: undefined })).toEqual({});
  });

  it("canonicalizes Movie/Series jump positions and excludes them from CSV list filters", () => {
    expect(parseListSearch({ jumpLetter: "b" })).toEqual({ jumpLetter: "B" });
    expect(parseListSearch({ jumpDecade: "1990" })).toEqual({ jumpDecade: "1990" });
    expect(parseListSearch({ jumpLetter: "B", jumpDecade: "1990" })).toEqual({});
    expect(parseListSearch({ jumpLetter: "BB", jumpDecade: "1895" })).toEqual({});
    expect(parseListSearch({ jumpLetter: undefined, jumpDecade: undefined })).toEqual({});
    const search = parseListSearch({ q: " Alien ", jumpLetter: "0-9" });
    expect(libraryListParams(search).toString()).toBe("q=Alien");
  });

  it("accepts only the strict public cache-key order including the jump index opt-in", () => {
    expect(isCanonicalPublicVideoListParams("jumpLetter=B&publicOnly=1&includeJumpIndex=1")).toBe(true);
    expect(isCanonicalPublicVideoListParams("publicOnly=1&jumpLetter=B&includeJumpIndex=1")).toBe(false);
    expect(isCanonicalPublicVideoListParams("jumpLetter=B&jumpDecade=1990&publicOnly=1&includeJumpIndex=1")).toBe(false);
    expect(isCanonicalPublicVideoListParams("jumpLetter=B&publicOnly=1&includeJumpIndex=0")).toBe(false);
  });
});

describe("filter option counts (VI118)", () => {
  it("adds the hit count when the server sent one", () => {
    expect(filterOptionLabel("Missing", 12)).toBe("Missing (12)");
    expect(filterOptionLabel("Missing", 0)).toBe("Missing (0)");
    expect(filterOptionLabel("All", undefined)).toBe("All");
    expect(filterOptionLabel("Missing", 1200, (n) => `${n / 1000}k`)).toBe("Missing (1.2k)");
  });
});


describe("FS072 separate recent-upgraded URL state", () => {
  it("preserves prospective mode and ordinary filter/sort/query while accepting only7/30 days", () => {
    expect(parseListSearch({ upgrade: 1, recentUpgraded: "1", upgradeDays: "30", q: " recorded ", filter: "missing", sort: "size", order: "desc" })).toEqual({ upgrade: true, recentUpgraded: true, upgradeDays: 30, q: "recorded", filter: "missing", sort: "size", order: "desc" });
    expect(parseListSearch({ recentUpgraded: true, upgradeDays: "7" })).toEqual({ recentUpgraded: true });
    expect(parseListSearch({ recentUpgraded: true, upgradeDays: 365 })).toEqual({ recentUpgraded: true });
    expect(parseListSearch({ upgradeDays: "30", recentUpgraded: "no" })).toEqual({});
  });
});

describe("MA052 stable paging", () => {
  const page = (offset: number, ids: string[]) => ({ items: ids.map((id) => ({ id })), total: 9, filteredTotal: 9, offset, limit: 3 });

  it("anchors only the page that follows the loaded ones", () => {
    const pages = [page(0, ["a", "b", "c"]), page(3, ["d", "e", "f"])];
    expect(nextPageAnchor(pages, 6)).toBe("f");
    expect(nextPageAnchor(pages, 0)).toBeNull();
    expect(nextPageAnchor([], 3)).toBeNull();
    expect(nextPageAnchor(undefined, 3)).toBeNull();
  });

  it("shows a card that moved between pages once", () => {
    expect(uniqueById([{ id: "a" }, { id: "b" }, { id: "a" }, { name: "x" }, { name: "x" }])).toEqual([
      { id: "a" },
      { id: "b" },
      { name: "x" },
      { name: "x" },
    ]);
  });
});
