import { describe, expect, it } from "vitest";
import { formatChangeLines, isUnusedFormat, readScoreCounts, visibleFormats } from "./format-usage.js";

describe("unused custom formats (ST028)", () => {
  const counts = readScoreCounts({ a: 0, b: 2, c: -1, d: "0" });
  it("judges only formats the server counted", () => {
    expect(counts).toEqual({ a: 0, b: 2 });
    expect(isUnusedFormat(counts, "a")).toBe(true);
    expect(isUnusedFormat(counts, "b")).toBe(false);
    expect(isUnusedFormat(counts, "new-draft")).toBe(false);
  });
  it("filters to unused only on request", () => {
    const formats = [{ id: "a" }, { id: "b" }, { id: "x" }];
    expect(visibleFormats(formats, counts, false)).toHaveLength(3);
    expect(visibleFormats(formats, counts, true)).toEqual([{ id: "a" }]);
  });
});

describe("format version changes (ST030)", () => {
  it("lists formats then conditions with signs", () => {
    expect(
      formatChangeLines({
        formatsAdded: ["HDR"],
        formatsRemoved: ["Old"],
        conditions: [{ format: "x265", added: ["videoCodec: x265"], removed: ["title: hevc"] }],
      })
    ).toEqual([
      { sign: "+", text: "HDR" },
      { sign: "-", text: "Old" },
      { sign: "+", text: "x265 — videoCodec: x265" },
      { sign: "-", text: "x265 — title: hevc" },
    ]);
  });
});
