import { describe, expect, it } from "vitest";
import {
  countPainted,
  emptyGrid,
  gridFromWindows,
  paintRange,
  windowsFromGrid,
} from "./bandwidth-week-grid.js";

const limits = { downloadKiBps: 2048, uploadKiBps: 256 };

describe("ST060 bandwidth week grid", () => {
  it("groups identical weekday evenings into one window", () => {
    let grid = emptyGrid();
    grid = paintRange(grid, { day: 1, hour: 19 }, { day: 5, hour: 22 }, true);
    expect(countPainted(grid)).toBe(20);
    expect(windowsFromGrid(grid, limits)).toEqual([
      { start: "19:00", end: "23:00", ...limits, days: [1, 2, 3, 4, 5] },
    ]);
  });

  it("omits days when a run applies every day and ends at midnight as 00:00", () => {
    const grid = paintRange(emptyGrid(), { day: 1, hour: 20 }, { day: 0, hour: 23 }, true);
    expect(windowsFromGrid(grid, limits)).toEqual([{ start: "20:00", end: "00:00", ...limits }]);
  });

  it("splits a full day at noon because a window needs a duration", () => {
    const grid = paintRange(emptyGrid(), { day: 6, hour: 0 }, { day: 6, hour: 23 }, true);
    expect(windowsFromGrid(grid, limits)).toEqual([
      { start: "00:00", end: "12:00", ...limits, days: [6] },
      { start: "12:00", end: "00:00", ...limits, days: [6] },
    ]);
  });

  it("round-trips windows through the grid", () => {
    const windows = [
      { start: "19:00", end: "23:00", ...limits, days: [1, 2, 3, 4, 5] },
      { start: "08:00", end: "10:00", ...limits, days: [6] },
    ];
    const read = gridFromWindows(windows);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.limits).toEqual(limits);
    expect(windowsFromGrid(read.grid, limits)).toEqual([windows[1], windows[0]]);
  });

  it("spreads an overnight window into the next day", () => {
    const read = gridFromWindows([{ start: "23:00", end: "02:00", ...limits, days: [6] }]);
    expect(read.ok && read.grid[6]![23] && read.grid[0]![0] && read.grid[0]![1]).toBe(true);
    expect(read.ok && read.grid[0]![2]).toBe(false);
  });

  it("refuses schedules the grid cannot show exactly", () => {
    expect(gridFromWindows([{ start: "08:30", end: "10:00", ...limits }])).toEqual({
      ok: false,
      reason: "not-whole-hours",
    });
    expect(
      gridFromWindows([
        { start: "08:00", end: "10:00", ...limits },
        { start: "12:00", end: "13:00", downloadKiBps: 1, uploadKiBps: null },
      ])
    ).toEqual({ ok: false, reason: "mixed-limits" });
    expect(gridFromWindows([{ start: "08:00", end: "10:00", downloadKiBps: null, uploadKiBps: null }])).toEqual({
      ok: false,
      reason: "no-limit",
    });
    expect(gridFromWindows([])).toEqual({ ok: true, grid: emptyGrid(), limits: null });
  });
});
