import { describe, expect, it } from "vitest";
import { decadeChipLabel, musicAlbumParams, parseMusicLibrarySearch } from "./musicLibrarySearch.js";

describe("music album URL state", () => {
  it("preserves both size orders and pagination through shared URLs", () => {
    for (const order of ["asc", "desc"]) {
      const search = parseMusicLibrarySearch({ tab: "albums", sort: "size", order, page: "2" });
      expect(search).toEqual({ tab: "albums", sort: "size", order, page: 2 });
      expect(Object.fromEntries(musicAlbumParams(search))).toEqual({ limit: "100", offset: "100", sort: "size", order });
    }
    expect(parseMusicLibrarySearch({ sort: "invalid", order: "asc" })).toEqual({});
    expect(parseMusicLibrarySearch({ sort: "size", order: "invalid" })).toEqual({ sort: "size", order: "desc" });
  });
  it("round-trips a shared filtered album page into bounded API parameters", () => {
    const search = parseMusicLibrarySearch({
      tab: "albums",
      q: "  AC/DC & 100%  ",
      monitored: "unmonitored",
      page: "3",
    });
    const params = musicAlbumParams(search);
    expect(search).toEqual({ tab: "albums", q: "AC/DC & 100%", monitored: "unmonitored", page: 3 });
    expect(Object.fromEntries(params)).toEqual({
      limit: "100",
      offset: "200",
      q: "AC/DC & 100%",
      monitored: "false",
    });
  });
  it("rejects unsafe, fractional and invalid URL offsets without losing valid filters", () => {
    for (const page of [
      -1,
      0,
      1,
      1.5,
      "1.5",
      "no",
      "1e3",
      Infinity,
      Number.MAX_SAFE_INTEGER,
      {},
      null,
    ]) {
      const search = parseMusicLibrarySearch({ page, monitored: "monitored" });
      expect(search.page).toBeUndefined();
      expect(musicAlbumParams(search).get("offset")).toBe("0");
      expect(search.monitored).toBe("monitored");
    }
  });
  it("normalizes defaults and bounds search while preserving literal wildcard text", () => {
    expect(
      parseMusicLibrarySearch({ tab: "artists", monitored: "all", q: "  ", page: "1" })
    ).toEqual({});
    expect(parseMusicLibrarySearch({ q: "%_" })).toEqual({ q: "%_" });
    expect(parseMusicLibrarySearch({ q: "x".repeat(250) }).q).toHaveLength(200);
  });
  it("carries the incomplete-albums filter to the album query (OM004)", () => {
    const search = parseMusicLibrarySearch({ tab: "albums", complete: "incomplete" });
    expect(search.complete).toBe("incomplete");
    expect(musicAlbumParams(search).get("complete")).toBe("incomplete");
    expect(parseMusicLibrarySearch({ complete: "yes" }).complete).toBeUndefined();
  });
  it("OM022 keeps a valid decade chip in the URL and the API parameters", () => {
    const search = parseMusicLibrarySearch({ tab: "albums", decade: "1990" });
    expect(search.decade).toBe(1990);
    expect(musicAlbumParams(search).get("decade")).toBe("1990");
    expect(parseMusicLibrarySearch({ decade: "1995" }).decade).toBeUndefined();
    expect(parseMusicLibrarySearch({ decade: "abcd" }).decade).toBeUndefined();
    expect(decadeChipLabel(1970)).toBe("70s");
    expect(decadeChipLabel(2000)).toBe("00s");
    expect(decadeChipLabel(2020)).toBe("20s");
  });
});
