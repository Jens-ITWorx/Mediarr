import { describe, expect, it } from "vitest";
import { editionsInRegion, gameRegionGroups } from "./game-regions.js";

const editions = [
  { id: "1", region: "US", revision: "Rev 1", availability: "observed" },
  { id: "2", region: "EU", revision: null, availability: "missing" },
  { id: "3", region: "US", revision: "Rev 0", availability: "observed" },
  { id: "4", region: null, revision: null, availability: "observed" },
];

describe("game region groups (OM098)", () => {
  it("groups per region with revisions and missing counts, unknown last", () => {
    expect(gameRegionGroups(editions)).toEqual([
      { region: "EU", count: 1, missing: 1, revisions: [] },
      { region: "US", count: 2, missing: 0, revisions: ["Rev 0", "Rev 1"] },
      { region: null, count: 1, missing: 0, revisions: [] },
    ]);
  });
  it("filters by region, including the unknown group", () => {
    expect(editionsInRegion(editions, "US").map((e) => e.id)).toEqual(["1", "3"]);
    expect(editionsInRegion(editions, null).map((e) => e.id)).toEqual(["4"]);
    expect(editionsInRegion(editions, undefined)).toHaveLength(4);
  });
});
