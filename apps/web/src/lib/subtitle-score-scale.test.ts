import { describe, expect, it } from "vitest";
import { subtitleScoreScale } from "./subtitle-score-scale.js";

describe("subtitle score scale (ST076)", () => {
  it("marks which kinds of match clear the minimum", () => {
    const rows = subtitleScoreScale("60");
    expect(rows.map((row) => row.points)).toEqual([110, 70, 55, 15]);
    expect(rows.map((row) => row.passes)).toEqual([true, true, false, false]);
  });

  it("treats an empty or invalid minimum as zero", () => {
    expect(subtitleScoreScale("").every((row) => row.passes)).toBe(true);
    expect(subtitleScoreScale("abc").every((row) => row.passes)).toBe(true);
  });
});
