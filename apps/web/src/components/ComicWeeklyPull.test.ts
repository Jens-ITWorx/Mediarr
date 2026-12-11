import { describe, expect, it } from "vitest";
import { weekStart } from "./ComicWeeklyPull.js";

describe("weekly pull weeks", () => {
  it("starts on the Monday of the week, also from a Sunday", () => {
    expect(weekStart(new Date(2026, 9, 23)).getDate()).toBe(19); // Friday → Monday 19 Oct
    expect(weekStart(new Date(2026, 9, 25)).getDate()).toBe(19); // Sunday → same week
    expect(weekStart(new Date(2026, 9, 19)).getDate()).toBe(19);
  });
});
