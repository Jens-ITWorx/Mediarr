import { describe, expect, it } from "vitest";
import { STATUS_MARK } from "./CalendarPage.js";

describe("calendar status marks", () => {
  it("give every status a distinct glyph, so colour is never the only cue", () => {
    const glyphs = Object.values(STATUS_MARK).map((mark) => mark.glyph);
    expect(new Set(glyphs).size).toBe(glyphs.length);
    expect(Object.keys(STATUS_MARK).sort()).toEqual([
      "downloaded",
      "missing",
      "unaired",
      "unmonitored",
    ]);
  });
});
