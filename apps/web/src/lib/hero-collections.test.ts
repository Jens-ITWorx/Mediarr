import { describe, expect, it } from "vitest";
import { heroCollections } from "./hero-collections.js";

describe("FS113 hero collections", () => {
  it("keeps well-formed memberships", () => {
    expect(heroCollections([{ id: "c1", title: " Ocean's Collection ", position: 2, total: 3 }])).toEqual([
      { id: "c1", title: "Ocean's Collection", position: 2, total: 3 },
    ]);
  });
  it("drops anything it cannot draw correctly", () => {
    expect(heroCollections(undefined)).toEqual([]);
    expect(
      heroCollections([
        { id: "", title: "x", position: 1, total: 1 },
        { id: "c", title: "x", position: 4, total: 3 },
        { id: "c", title: "x", position: 0, total: 3 },
        { id: "c", title: "", position: 1, total: 3 },
        null,
      ])
    ).toEqual([]);
  });
});
