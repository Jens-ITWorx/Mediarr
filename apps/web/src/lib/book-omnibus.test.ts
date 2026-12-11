import { describe, expect, it } from "vitest";
import { formatPositions, omnibusRange, seriesCoverage } from "./book-omnibus.js";

describe("OM041 omnibus recognition", () => {
  it("reads ranges with a volume word, a hash or an omnibus word", () => {
    expect(omnibusRange("The Expanse Books 1-3")).toEqual({ from: 1, to: 3 });
    expect(omnibusRange("Het Rad des Tijds: delen 1 t/m 3")).toEqual({ from: 1, to: 3 });
    expect(omnibusRange("Discworld #4–6")).toEqual({ from: 4, to: 6 });
    expect(omnibusRange("The Hunger Games Trilogy (1-3)")).toEqual({ from: 1, to: 3 });
    expect(omnibusRange("Vol. 2 to 4")).toEqual({ from: 2, to: 4 });
  });
  it("does not guess from a bare range, a year span or a single volume", () => {
    expect(omnibusRange("1984")).toBeNull();
    expect(omnibusRange("Stories 1914-1918")).toBeNull();
    expect(omnibusRange("War 1939-1945")).toBeNull();
    expect(omnibusRange("Book 3")).toBeNull();
    expect(omnibusRange("Books 3-3")).toBeNull();
    expect(omnibusRange(null)).toBeNull();
  });
  it("counts omnibus parts as present and links single volumes to the omnibus", () => {
    const coverage = seriesCoverage([
      { identityId: "omni", title: "Saga Books 1-3", seriesPosition: 1 },
      { identityId: "two", title: "Saga Two", seriesPosition: 2 },
      { identityId: "five", title: "Saga Five", seriesPosition: 5 },
    ]);
    expect(coverage.positions).toEqual([1, 2, 3, 5]);
    expect(coverage.viaOmnibus).toEqual([1, 3]);
    expect(coverage.ranges.get("omni")).toEqual({ from: 1, to: 3 });
    expect(coverage.coveredBy.get("two")?.map((w) => w.identityId)).toEqual(["omni"]);
    expect(coverage.coveredBy.has("five")).toBe(false);
  });
  it("formats positions as compact ranges", () => {
    expect(formatPositions([1, 2, 3, 5, 7, 8])).toBe("1–3, 5, 7–8");
    expect(formatPositions([])).toBe("");
  });
});
