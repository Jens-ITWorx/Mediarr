import { describe, expect, it } from "vitest";
import { navFlyoutPosition, navGroupProblems, nextNavIndex, rovingNavTarget } from "./nav-keys.js";

describe("collapsed sidebar flyout (SN024)", () => {
  it("opens beside the group and stays inside the window", () => {
    expect(navFlyoutPosition({ top: 100, right: 64 }, 3, 900)).toEqual({ top: 100, left: 68 });
    expect(navFlyoutPosition({ top: 800, right: 64 }, 4, 900)).toEqual({ top: 900 - 8 - (40 + 4 * 36), left: 68 });
    expect(navFlyoutPosition({ top: 50, right: 64 }, 40, 600).top).toBe(8);
  });
});

describe("sidebar keyboard (SN026)", () => {
  it("moves with the arrows, wraps, and jumps with Home and End", () => {
    expect(nextNavIndex(0, 5, "ArrowDown")).toBe(1);
    expect(nextNavIndex(4, 5, "ArrowDown")).toBe(0);
    expect(nextNavIndex(0, 5, "ArrowUp")).toBe(4);
    expect(nextNavIndex(2, 5, "Home")).toBe(0);
    expect(nextNavIndex(2, 5, "End")).toBe(4);
    expect(nextNavIndex(-1, 5, "ArrowDown")).toBe(0);
    expect(nextNavIndex(2, 5, "a")).toBeNull();
    expect(nextNavIndex(0, 0, "ArrowDown")).toBeNull();
  });

  it("puts the single Tab stop on the current page, else the first item", () => {
    expect(rovingNavTarget(["/", "/movies", "/series"], "/movies")).toBe("/movies");
    expect(rovingNavTarget(["/", "/movies"], "/security")).toBe("/");
    expect(rovingNavTarget(["/", "/movies"], null)).toBe("/");
    expect(rovingNavTarget([], null)).toBeNull();
  });
});

describe("collapsed group problems (SN027)", () => {
  it("counts the shell's signals under System only", () => {
    expect(navGroupProblems("System", { health: true, backup: true })).toBe(2);
    expect(navGroupProblems("System", { health: false, backup: true })).toBe(1);
    expect(navGroupProblems("System", { health: false, backup: false })).toBe(0);
    expect(navGroupProblems("Library", { health: true, backup: true })).toBe(0);
  });
});