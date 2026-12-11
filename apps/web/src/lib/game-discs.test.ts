import { describe, expect, it } from "vitest";
import { discSets, type DiscEdition } from "./game-discs.js";

const disc = (n: number, extra: Partial<DiscEdition> = {}): DiscEdition => ({
  region: "Europe",
  revision: null,
  discNumber: n,
  path: `/roms/psx/Game (Europe) (Disc ${n}).chd`,
  availability: "observed",
  ...extra,
});

describe("discSets (OM094)", () => {
  it("finds a disc that is absent between others or gone from disk", () => {
    expect(discSets([disc(1), disc(3)])).toEqual([{ label: "Europe", total: 3, missing: [2] }]);
    expect(discSets([disc(1), disc(2, { availability: "missing" })])).toEqual([
      { label: "Europe", total: 2, missing: [2] },
    ]);
  });

  it("reads a declared total from the path and ignores single-disc games", () => {
    expect(discSets([disc(1, { path: "/roms/Game (Disc 1 of 3).chd" })])).toEqual([
      { label: "Europe", total: 3, missing: [2, 3] },
    ]);
    expect(discSets([disc(1), disc(2)])).toEqual([{ label: "Europe", total: 2, missing: [] }]);
    expect(discSets([{ ...disc(1), discNumber: null }])).toEqual([]);
    expect(discSets([disc(1, { path: null })])).toEqual([]);
  });
});
