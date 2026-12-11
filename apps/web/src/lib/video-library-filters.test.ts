import { describe, expect, it } from "vitest";
import { isCanonicalPublicVideoListParams, parseListSearch } from "./library-list-search.js";
import { hasVideoLibraryFilters, libraryListParams, readVideoFacetPage, readVideoLibraryFacets } from "./video-library-filters.js";
const page = () => ({ family: "genre", items: [{ value: "Drama", label: "Drama", count: 1581 }], total: 2, offset: 0, limit: 1, nextOffset: 1 });
describe("video-library URL and evidence boundaries", () => {
  it("round-trips AND filters together with ordinary and alternate-mode state", () => {
    const search = parseListSearch({ q: " Alien ", filter: "missing", sort: "size", order: "desc", genre: " Drama ", decade: "1990", rootFolderId: "root-old", representationProfileId: "setup", upgrade: "1", recentUpgraded: "1", upgradeDays: "30" });
    expect(search).toMatchObject({ genre: "Drama", decade: 1990, rootFolderId: "root-old", representationProfileId: "setup", upgrade: true, recentUpgraded: true, upgradeDays: 30 });
    expect(libraryListParams(search).toString()).toBe("q=Alien&filter=missing&sort=size&order=desc&genre=Drama&decade=1990&rootFolderId=root-old&representationProfileId=setup");
    expect(hasVideoLibraryFilters(search)).toBe(true);
    expect(parseListSearch({ ...search, upgrade: undefined, recentUpgraded: undefined })).toMatchObject({ genre: "Drama", rootFolderId: "root-old", representationProfileId: "setup", filter: "missing", sort: "size" });
  });
  it("does not turn malformed URL selectors into active filters", () => {
    expect(parseListSearch({ genre: ["Drama"], decade: "1991", rootFolderId: "", representationProfileId: "x".repeat(201) })).toEqual({});
    expect(hasVideoLibraryFilters({})).toBe(false);
  });
  it("preserves opaque legacy root and profile IDs exactly, including edge whitespace", () => {
    const parsed = parseListSearch({ genre: " Drama ", rootFolderId: " root ", representationProfileId: "\tprofile\t" });
    expect(parsed).toEqual({ genre: "Drama", rootFolderId: " root ", representationProfileId: "\tprofile\t" });
    const params = libraryListParams(parsed); params.set("publicOnly", "1");
    expect(isCanonicalPublicVideoListParams(params.toString())).toBe(true);
    expect(readVideoFacetPage({ family: "profile", items: [{ value: " profile ", label: "Legacy profile", count: 2 }], total: 1, offset: 0, limit: 100, nextOffset: null }, "profile", 0).items[0]?.value).toBe(" profile ");
  });
  it("retains valid long Unicode queries in the exact public cache schema", () => {
    const params = libraryListParams({ q: "漢".repeat(200), genre: "語".repeat(120), rootFolderId: "根".repeat(200), representationProfileId: "版".repeat(200) });
    params.set("publicOnly", "1"); params.set("includeFacets", "1");
    expect(params.toString().length).toBeGreaterThan(1800);
    expect(isCanonicalPublicVideoListParams(params.toString())).toBe(true);
  });
  it("preserves honest full-set counts and explicit option continuation", () => {
    expect(readVideoFacetPage(page(), "genre", 0)).toEqual(page());
    expect(readVideoFacetPage({ ...page(), offset: 1, items: [{ value: "Comedy", label: "Comedy", count: 40 }], nextOffset: null }, "genre", 1).items[0]?.count).toBe(40);
  });
  it.each([
    { ...page(), family: "root" },
    { ...page(), nextOffset: null },
    { ...page(), nextOffset: 0 },
    { ...page(), items: [] },
    { ...page(), items: [{ value: "Drama", label: "Drama", count: -1 }] },
    { ...page(), items: [{ value: " Drama ", label: "Drama", count: 1 }] },
    { ...page(), limit: 2, items: [{ value: "Drama", label: "Drama", count: 1 }, { value: "Drama", label: "Drama", count: 1 }], nextOffset: null },
  ])("rejects malformed, duplicate or silently truncated evidence %#", input => { expect(() => readVideoFacetPage(input, "genre", 0)).toThrow(); });
  it("does not invent missing family metadata or accept unselectable decades", () => {
    expect(() => readVideoLibraryFacets({ genre: page() })).toThrow();
    expect(() => readVideoFacetPage({ ...page(), family: "decade", items: [{ value: "1991", label: "1991", count: 1 }] }, "decade", 0)).toThrow();
  });
});
