import { describe, expect, it } from "vitest";
import { moveFormat, readFormatPreference, samePreference, toggleFormat } from "./periodical-format-preference.js";

describe("OM110 periodical format preference", () => {
  it("keeps the stored order and drops unknown or repeated formats", () => {
    expect(readFormatPreference(["epub", "pdf", "epub", "mobi"])).toEqual(["epub", "pdf"]);
  });
  it("moves formats within bounds", () => {
    expect(moveFormat(["pdf", "epub", "cbz"], 1, -1)).toEqual(["epub", "pdf", "cbz"]);
    expect(moveFormat(["pdf", "epub"], 0, -1)).toEqual(["pdf", "epub"]);
    expect(moveFormat(["pdf", "epub"], 1, 1)).toEqual(["pdf", "epub"]);
  });
  it("adds at the end, removes, but never empties the list", () => {
    expect(toggleFormat(["pdf"], "epub", true)).toEqual(["pdf", "epub"]);
    expect(toggleFormat(["pdf", "epub"], "pdf", false)).toEqual(["epub"]);
    expect(toggleFormat(["pdf"], "pdf", false)).toEqual(["pdf"]);
    expect(samePreference(["pdf", "epub"], ["epub", "pdf"])).toBe(false);
  });
});
