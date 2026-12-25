import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHAIN_HEIGHTS, chainSegments } from "./chain-figure.js";
import { STATIONS } from "./pipeline-stations.js";

describe("the chain figure", () => {
  it("gives every station one corner and joins them without a gap", () => {
    expect(CHAIN_HEIGHTS).toHaveLength(STATIONS.length);
    const segments = chainSegments();
    expect(segments).toHaveLength(STATIONS.length - 1);
    for (const [index, segment] of segments.slice(1).entries())
      expect([segment.x1, segment.y1]).toEqual([segments[index]!.x2, segments[index]!.y2]);
  });

  it("uses the same heights as the stylesheet", () => {
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    const heights = [...css.matchAll(/\.chain-figure > ol > li:nth-child\((\d)\) \{ --y: ([\d.]+); \}/g)];
    expect(heights.map((match) => Number(match[2]))).toEqual([...CHAIN_HEIGHTS]);
  });
});
