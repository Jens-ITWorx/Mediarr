import { describe, expect, it } from "vitest";
import { expectedFullDate, monthPart, storageSegments } from "./storage-segments.js";

describe("VI067 storage segments", () => {
  it("splits a pool into domains, other used space and free space", () => {
    const segments = storageSegments({
      totalBytes: 1000,
      freeBytes: 200,
      usage: [{ domain: "movie", bytes: 500 }, { domain: "series", bytes: 200 }, { domain: "music", bytes: 0 }],
    });
    expect(segments.map((s) => [s.key, Math.round(s.percent)])).toEqual([
      ["domain:movie", 50],
      ["domain:series", 20],
      ["other", 10],
      ["free", 20],
    ]);
  });
  it("scales tracked files down when the pool reports less used space", () => {
    const segments = storageSegments({ totalBytes: 100, freeBytes: 50, usage: [{ domain: "movie", bytes: 100 }] });
    expect(segments.map((s) => s.percent)).toEqual([50, 50]);
    expect(segments[0]!.bytes).toBe(100);
  });
  it("fails closed without a total, free space or usage", () => {
    expect(storageSegments({ totalBytes: null, freeBytes: 1, usage: [] })).toEqual([]);
    expect(storageSegments({ totalBytes: 10, freeBytes: null, usage: [] })).toEqual([]);
    expect(storageSegments({ totalBytes: 10, freeBytes: 5 })).toEqual([]);
    expect(storageSegments({ totalBytes: 0, freeBytes: 0, usage: [] })).toEqual([]);
  });
});

describe("VI068 expected full date", () => {
  const now = new Date(2026, 10, 9, 9);
  it("adds the forecast days to today", () => {
    const date = expectedFullDate(36, now)!;
    expect([date.getFullYear(), date.getMonth(), date.getDate()]).toEqual([2026, 11, 15]);
    expect(monthPart(date)).toBe("mid");
    expect(monthPart(new Date(2026, 11, 3))).toBe("early");
    expect(monthPart(new Date(2026, 11, 28))).toBe("late");
  });
  it("has no date for an unknown or absurd forecast", () => {
    for (const value of [null, undefined, -1, 1.5, 99999, "36"]) expect(expectedFullDate(value, now)).toBeNull();
  });
});
