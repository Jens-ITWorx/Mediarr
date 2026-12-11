import { describe, expect, it } from "vitest";
import { chapterPayload, parseChapterTime } from "./audiobook-chapters.js";

describe("audiobook chapter timeline input", () => {
  it("preserves fractional seconds and distinguishes clock fields from absolute seconds", () => {
    expect(parseChapterTime("1:02:03.125")).toBe(3723.125);
    expect(parseChapterTime("90")).toBe(90);
    for (const invalid of ["1:60", "1:99:00", "-1", "", "1e5", "1:2:3:4"])
      expect(parseChapterTime(invalid)).toBeNull();
  });
  it("rejects overlapping or outside-duration chapters before submitting", () => {
    expect(() =>
      chapterPayload([
        { title: "A", start: "0", end: "60" },
        { title: "B", start: "59", end: "" },
      ])
    ).toThrow(/overlap/);
    expect(() => chapterPayload([{ title: "A", start: "0", end: "101" }], 100)).toThrow(/duration/);
    expect(() => chapterPayload([{ title: "A", start: "60", end: "60" }])).toThrow(/after/);
  });
  it("reindexes a replacement set and allows an unknown final end", () => {
    expect(
      chapterPayload([
        { title: " Opening ", start: "0", end: "1:00" },
        { title: "Chapter 2", start: "1:00", end: "" },
      ])
    ).toEqual([
      { idx: 0, title: "Opening", startSeconds: 0, endSeconds: 60 },
      { idx: 1, title: "Chapter 2", startSeconds: 60, endSeconds: null },
    ]);
  });
});
