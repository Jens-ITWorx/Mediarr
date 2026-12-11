import { describe, expect, it } from "vitest";
import {
  compareAddedAt,
  musicAlbumParams,
  musicSortChoice,
  musicSortPatch,
  parseMusicLibrarySearch,
} from "./musicLibrarySearch.js";

describe("OM014/OM016 music sort and compilations URL state", () => {
  it("round-trips the added sort and the compilations tab into API parameters", () => {
    const search = parseMusicLibrarySearch({ tab: "compilations", sort: "added", order: "asc" });
    expect(search).toEqual({ tab: "compilations", sort: "added", order: "asc" });
    expect(Object.fromEntries(musicAlbumParams(search))).toEqual({
      limit: "100",
      offset: "0",
      sort: "added",
      order: "asc",
      compilations: "only",
    });
    expect(musicSortChoice(search)).toBe("added-asc");
    expect(musicSortChoice({})).toBe("default");
    expect(musicSortPatch("size-desc")).toEqual({ sort: "size", order: "desc" });
    expect(musicSortPatch("default")).toEqual({ sort: undefined, order: undefined });
    expect(musicSortPatch("added-sideways")).toEqual({ sort: undefined, order: undefined });
  });
  it("orders by added date with unknown dates last", () => {
    const rows = ["2025-01-01T00:00:00Z", undefined, "2026-01-01T00:00:00Z", "garbage"];
    expect([...rows].sort((a, b) => compareAddedAt(a, b, "desc")).slice(0, 2)).toEqual([
      "2026-01-01T00:00:00Z",
      "2025-01-01T00:00:00Z",
    ]);
    expect([...rows].sort((a, b) => compareAddedAt(a, b, "asc")).slice(0, 2)).toEqual([
      "2025-01-01T00:00:00Z",
      "2026-01-01T00:00:00Z",
    ]);
  });
});
