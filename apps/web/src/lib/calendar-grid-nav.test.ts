import { describe, expect, it } from "vitest";
import { initialGridDay, moveInGrid } from "./calendar-grid-nav.js";

describe("calendar grid keyboard movement (MA096)", () => {
  it("moves by day and by week", () => {
    expect(moveInGrid(10, "ArrowRight", 42)).toBe(11);
    expect(moveInGrid(10, "ArrowLeft", 42)).toBe(9);
    expect(moveInGrid(10, "ArrowDown", 42)).toBe(17);
    expect(moveInGrid(10, "ArrowUp", 42)).toBe(3);
  });

  it("jumps to the start and end of the week", () => {
    expect(moveInGrid(10, "Home", 42)).toBe(7);
    expect(moveInGrid(10, "End", 42)).toBe(13);
    expect(moveInGrid(3, "End", 5, 7)).toBe(4);
  });

  it("stops at the grid edges and ignores other keys", () => {
    expect(moveInGrid(0, "ArrowLeft", 42)).toBeNull();
    expect(moveInGrid(41, "ArrowRight", 42)).toBeNull();
    expect(moveInGrid(2, "ArrowUp", 42)).toBeNull();
    expect(moveInGrid(38, "ArrowDown", 42)).toBeNull();
    expect(moveInGrid(7, "Home", 42)).toBeNull();
    expect(moveInGrid(5, "Enter", 42)).toBeNull();
    expect(moveInGrid(5, "ArrowRight", 0)).toBeNull();
  });

  it("picks the day that takes Tab", () => {
    const dates = ["2026-10-26", "2026-11-01", "2026-11-08"];
    expect(initialGridDay(dates, "2026-11-08", "2026-11-01", "2026-11")).toBe("2026-11-08");
    expect(initialGridDay(dates, "2026-12-01", "2026-11-01", "2026-11")).toBe("2026-11-01");
    expect(initialGridDay(dates, null, "2027-01-01", "2026-11")).toBe("2026-11-01");
    expect(initialGridDay(dates, null, "2027-01-01", null)).toBe("2026-10-26");
    expect(initialGridDay([], null, "2027-01-01", null)).toBeNull();
  });
});
