import { describe, expect, it } from "vitest";
import { relatedHits, relatedKinds } from "./resource-search.js";

describe("SN109 related media in search results", () => {
  it("keeps openable links of known kinds, at most three", () => {
    const hits = relatedHits([
      { ref: "book-work:1", title: "Dune", route: "/books/1" },
      { ref: "album:2", title: "Dune OST", route: "/music/albums/2" },
      { ref: "album:3", title: "Second", route: "/music/albums/3" },
      { ref: "movie:4", title: "Fourth", route: "/movie/4" },
    ]);
    expect(hits).toEqual([
      { kind: "book", title: "Dune", to: "/books/1" },
      { kind: "album", title: "Dune OST", to: "/music/albums/2" },
      { kind: "album", title: "Second", to: "/music/albums/3" },
    ]);
    expect(relatedKinds(hits)).toEqual(["book", "album"]);
  });

  it("drops unknown kinds, off-site and private routes and malformed entries", () => {
    expect(relatedHits([{ ref: "adult-scene:1", title: "x", route: "/adult/1" }])).toEqual([]);
    expect(relatedHits([{ ref: "movie:1", title: "x", route: "//evil.example" }])).toEqual([]);
    expect(relatedHits([{ ref: "movie:1", title: "x", route: null }])).toEqual([]);
    expect(relatedHits("nope")).toEqual([]);
  });
});
