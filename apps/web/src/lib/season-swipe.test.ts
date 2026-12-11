import { describe, expect, it } from "vitest";
import { adjacentSeason, swipeDirection } from "./season-swipe.js";

describe("FS110 swiping between seasons", () => {
  it("reads a clear sideways swipe and ignores scrolling", () => {
    expect(swipeDirection(-120, 10)).toBe("next");
    expect(swipeDirection(90, -20)).toBe("previous");
    expect(swipeDirection(-40, 0)).toBeNull();
    expect(swipeDirection(-100, 90)).toBeNull();
  });

  it("moves through the seasons in the shown order and stops at the ends", () => {
    const seasons = [0, 1, 2, 3];
    expect(adjacentSeason(seasons, 1, "next")).toBe(2);
    expect(adjacentSeason(seasons, 1, "previous")).toBe(0);
    expect(adjacentSeason(seasons, 3, "next")).toBeNull();
    expect(adjacentSeason(seasons, 0, "previous")).toBeNull();
    expect(adjacentSeason(seasons, null, "next")).toBe(0);
    expect(adjacentSeason([], 1, "next")).toBeNull();
  });
});
