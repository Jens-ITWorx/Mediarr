import { describe, expect, it } from "vitest";
import { chapterProblems } from "./chapter-check.js";

const ch = (title: string, start: number, end: number | null) => ({ title, startSeconds: start, endSeconds: end });

describe("chapterProblems (OM045)", () => {
  it("finds skipped numbers, silent gaps, a missing tail and repeated titles", () => {
    const problems = chapterProblems(
      [
        ch("Chapter 1", 0, 600),
        ch("Chapter 2", 600, 1200),
        ch("Chapter 4", 1500, 2100),
        ch("Chapter 4", 2100, 2700),
      ],
      3600
    );
    expect(problems).toEqual([
      { kind: "numberGap", after: 2, missing: 1 },
      { kind: "timeGap", index: 2, seconds: 300 },
      { kind: "tail", seconds: 900 },
      { kind: "duplicateTitle", title: "Chapter 4", count: 2 },
    ]);
  });

  it("stays quiet for a complete list and for unnumbered titles", () => {
    expect(
      chapterProblems([ch("Hoofdstuk 1", 0, 600), ch("Hoofdstuk 2", 605, 1200), ch("Hoofdstuk 3", 1200, 1790)], 1800)
    ).toEqual([]);
    expect(chapterProblems([ch("Opening", 0, 60), ch("The storm", 60, 900), ch("Epilogue", 900, null)], 905)).toEqual([]);
    expect(chapterProblems([], null)).toEqual([]);
  });
});
