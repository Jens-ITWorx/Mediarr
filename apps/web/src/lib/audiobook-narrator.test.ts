import { describe, expect, it } from "vitest";
import { compareNarrators, matchesNarrator, totalListeningHours } from "./audiobook-narrator.js";

describe("audiobook narrator", () => {
  it("filters on any edition's narrator", () => {
    const editions = [{ narrators: ["Stephen Fry"] }, { narrators: ["Jim Dale", "Kate Reading"] }];
    expect(matchesNarrator(editions, "dale")).toBe(true);
    expect(matchesNarrator(editions, "  ")).toBe(true);
    expect(matchesNarrator(editions, "Kramer")).toBe(false);
    expect(matchesNarrator([{}], "fry")).toBe(false);
  });

  it("sorts by first narrator with unnamed ones last", () => {
    const rows = [{ narrators: [] }, { narrators: ["Stephen Fry"] }, { narrators: ["anna Bentinck"] }];
    expect([...rows].sort(compareNarrators).map((r) => r.narrators[0] ?? null)).toEqual([
      "anna Bentinck",
      "Stephen Fry",
      null,
    ]);
  });

  it("sums listening time per work in whole hours", () => {
    expect(totalListeningHours([{ totalDurationSeconds: 3600 * 10 }, { totalDurationSeconds: 1800 }, { totalDurationSeconds: null }, {}])).toBe(11);
    expect(totalListeningHours([{ totalDurationSeconds: 600 }])).toBe(1);
    expect(totalListeningHours([{}])).toBeNull();
  });
});
