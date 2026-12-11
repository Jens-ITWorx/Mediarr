import { describe, expect, it } from "vitest";
import { recentReleaseMatches, recentReleaseNames } from "./recent-release-preview.js";

const spec = (patterns: string[], type = "title") => ({ version: 1, conditions: [{ type, patterns }] });

describe("format patterns against recent releases (VI071)", () => {
  it("marks every hit of every title pattern", () => {
    const [match] = recentReleaseMatches(spec(["2160p", "HDR"]), ["Film.2024.2160p.WEB.HDR.x265"]);
    expect(match!.matched).toBe(true);
    expect(match!.segments.filter((s) => s.match).map((s) => s.text)).toEqual(["2160p", "HDR"]);
    expect(match!.segments.map((s) => s.text).join("")).toBe("Film.2024.2160p.WEB.HDR.x265");
  });

  it("merges overlapping hits and reports a miss", () => {
    const [hit, miss] = recentReleaseMatches(spec(["WEB", "WEB-DL"]), ["Show.S01E01.WEB-DL", "Show.S01E02.BluRay"]);
    expect(hit!.segments.filter((s) => s.match).map((s) => s.text)).toEqual(["WEB-DL"]);
    expect(miss!.matched).toBe(false);
  });

  it("ignores invalid patterns and release-group conditions", () => {
    const [match] = recentReleaseMatches(spec(["(unclosed"]), ["Name"]);
    expect(match!.matched).toBe(false);
    expect(recentReleaseMatches(spec(["GRP"], "releaseGroup"), ["X-GRP"])[0]!.matched).toBe(false);
  });

  it("takes distinct names, newest first", () => {
    expect(recentReleaseNames([{ title: "A" }, { title: " " }, { title: "A" }, { title: "B" }, { title: "C" }], 2)).toEqual(["A", "B"]);
  });
});
