import { describe, expect, it } from "vitest";
import { paletteHitState, unavailableResourceDomains } from "./resource-search.js";

describe("partial search results per source (SN044)", () => {
  it("names only known domains that did not answer", () => {
    expect(unavailableResourceDomains(["book", "book", "adult", 3])).toEqual(["book"]);
    expect(unavailableResourceDomains(undefined)).toEqual([]);
    expect(unavailableResourceDomains("book")).toEqual([]);
  });
});

describe("library hit state in the palette (SN040)", () => {
  it("shows the exact states the server sends", () => {
    expect(paletteHitState({ kind: "available" })).toEqual({ kind: "available" });
    expect(paletteHitState({ kind: "wanted" })).toEqual({ kind: "wanted" });
    expect(paletteHitState({ kind: "unmonitored" })).toEqual({ kind: "unmonitored" });
    expect(paletteHitState({ kind: "downloading", progress: 0.434 })).toEqual({ kind: "downloading", percent: 43 });
    expect(paletteHitState({ kind: "downloading", progress: null })).toEqual({ kind: "downloading", percent: null });
  });
  it("shows nothing for an absent or malformed state", () => {
    expect(paletteHitState(undefined)).toBeNull();
    expect(paletteHitState({ kind: "great" })).toBeNull();
    expect(paletteHitState("available")).toBeNull();
    expect(paletteHitState({ kind: "downloading", progress: 7 })).toEqual({ kind: "downloading", percent: null });
  });
});
