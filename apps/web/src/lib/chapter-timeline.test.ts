import { describe, expect, it } from "vitest";
import { chapterSegments, clockDuration } from "./chapter-timeline.js";

describe("chapter timeline (VI055)", () => {
  it("places chapters by their start and length", () => {
    const segments = chapterSegments(
      [
        { title: "One", startSeconds: 0, endSeconds: null },
        { title: "Two", startSeconds: 600, endSeconds: 900 },
        { title: "Three", startSeconds: 900, endSeconds: null },
      ],
      1200
    );
    expect(segments.map((s) => [s.title, s.seconds, s.offset, s.width])).toEqual([
      ["One", 600, 0, 0.5],
      ["Two", 300, 0.5, 0.25],
      ["Three", 300, 0.75, 0.25],
    ]);
  });

  it("leaves out a chapter whose length is unknown and draws nothing without any length", () => {
    expect(chapterSegments([{ title: "Only", startSeconds: 0, endSeconds: null }], null)).toEqual([]);
    const segments = chapterSegments(
      [
        { title: "A", startSeconds: 0, endSeconds: null },
        { title: "B", startSeconds: 100, endSeconds: null },
      ],
      null
    );
    expect(segments.map((s) => s.title)).toEqual(["A"]);
    expect(segments[0]!.width).toBe(1);
  });

  it("keeps the original chapter number when chapters arrive out of order", () => {
    const segments = chapterSegments(
      [
        { title: "Late", startSeconds: 50, endSeconds: null },
        { title: "Early", startSeconds: 0, endSeconds: null },
      ],
      100
    );
    expect(segments.map((s) => [s.title, s.index])).toEqual([
      ["Early", 1],
      ["Late", 0],
    ]);
  });

  it("formats clock durations", () => {
    expect(clockDuration(249)).toBe("4:09");
    expect(clockDuration(3725)).toBe("1:02:05");
  });
});
