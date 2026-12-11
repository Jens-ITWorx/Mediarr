import { describe, expect, it } from "vitest";
import { libraryMilestone, markMilestoneSeen, milestoneSeen } from "./library-milestone.js";

const now = Date.parse("2026-11-10T20:00:00.000Z");
const rows = Array.from({ length: 8 }, (_, index) => ({
  id: `m${index}`,
  title: `Film ${index}`,
  addedAt: new Date(now - index * 86_400_000).toISOString(),
}));

describe("VI112 library milestones", () => {
  it("names the title that reached the round number while it is still recent", () => {
    // 1002 films, newest first: the 1000th is the third newest
    expect(libraryMilestone(1002, rows, now)).toMatchObject({ count: 1000, id: "m2", title: "Film 2" });
    expect(libraryMilestone(1000, rows, now)).toMatchObject({ count: 1000, id: "m0" });
  });

  it("shows nothing below the first milestone, out of the loaded rows, or when stale", () => {
    expect(libraryMilestone(99, rows, now)).toBeNull();
    expect(libraryMilestone(1009, rows, now)).toBeNull();
    expect(libraryMilestone(1001, rows, now + 30 * 86_400_000)).toBeNull();
    expect(libraryMilestone("1000", rows, now)).toBeNull();
  });

  it("remembers a dismissed milestone", () => {
    const data = new Map<string, string>();
    const store = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) };
    expect(milestoneSeen("movie:1000", store)).toBe(false);
    markMilestoneSeen("movie:1000", store);
    expect(milestoneSeen("movie:1000", store)).toBe(true);
  });
});
