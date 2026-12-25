import { describe, expect, it } from "vitest";
import { libraryDeletionCacheKeys } from "./library-deletion-cache.js";

describe("library deletion cache keys", () => {
  it("refreshes the key the book page actually reads and the book lists", () => {
    expect(libraryDeletionCacheKeys("book", "w1")).toEqual([["books", "work", "w1"], ["books"]]);
  });

  it("refreshes the artist page and the music lists after an album removal", () => {
    expect(libraryDeletionCacheKeys("album", "a1", ["artist", "artist-9"])).toEqual([["artist", "artist-9"], ["music"], ["artist"]]);
  });

  it("refreshes movie detail and every movie list, without duplicates", () => {
    expect(libraryDeletionCacheKeys("movie", "m1", ["movie", "m1"])).toEqual([["movie", "m1"], ["movies"]]);
  });

  it("covers every deletable kind with at least one list prefix", () => {
    for (const kind of ["movie", "series", "creator-media", "comic-issue", "album", "book", "audiobook-edition", "game"] as const)
      expect(libraryDeletionCacheKeys(kind, "x").length).toBeGreaterThan(0);
  });
});
