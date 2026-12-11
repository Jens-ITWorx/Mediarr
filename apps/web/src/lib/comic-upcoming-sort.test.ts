import { describe, expect, it } from "vitest";
import { compareNextAppearance, nextAppearanceDate } from "./comic-upcoming-sort.js";

describe("OM071 comics appearing soon", () => {
  it("puts announced series first, soonest first, then the rest by title", () => {
    const rows = [
      { title: "Zeta", nextStoreDate: null },
      { title: "Beta", nextStoreDate: "2026-11-20" },
      { title: "Alpha" },
      { title: "Gamma", nextStoreDate: "2026-11-12" },
      { title: "Delta", nextStoreDate: "not a date" },
    ];
    expect([...rows].sort(compareNextAppearance).map((row) => row.title)).toEqual([
      "Gamma",
      "Beta",
      "Alpha",
      "Delta",
      "Zeta",
    ]);
  });
  it("exposes only a valid date", () => {
    expect(nextAppearanceDate({ nextStoreDate: "2026-11-12T00:00:00Z" })).toBe("2026-11-12");
    expect(nextAppearanceDate({ nextStoreDate: "" })).toBeNull();
    expect(nextAppearanceDate({})).toBeNull();
  });
});
