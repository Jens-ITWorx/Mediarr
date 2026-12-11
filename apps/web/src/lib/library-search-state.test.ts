import { describe, expect, it } from "vitest";
import { librarySearchSummary } from "./library-search-state.js";


describe("FS055 / VI063 library search summary", () => {
  it("names a movie's present quality, or that it is missing", () => {
    expect(librarySearchSummary({ kind: "movie", monitored: true, hasFile: true, quality: "Bluray-2160p" })).toBe("2160p Blu-ray");
    expect(librarySearchSummary({ kind: "movie", monitored: false, hasFile: false, quality: null })).toBe("Missing · not followed");
    expect(librarySearchSummary({ kind: "movie", monitored: true, hasFile: true, quality: null })).toBe("Quality unknown");
  });
  it("counts a series' episodes", () => {
    expect(librarySearchSummary({ kind: "series", monitored: true, episodesWithFile: 12, episodesWanted: 20 })).toBe("12 of 20 episodes");
  });
  it("shows nothing for unknown or malformed state", () => {
    for (const value of [undefined, null, {}, { kind: "movie", monitored: "yes", hasFile: true }, { kind: "series", monitored: true, episodesWithFile: 5, episodesWanted: 2 }, { kind: "game", monitored: true }]) {
      expect(librarySearchSummary(value)).toBeNull();
    }
  });
});
