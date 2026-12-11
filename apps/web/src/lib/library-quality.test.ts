import { describe, expect, it } from "vitest";
import { qualityMeasures, sharePercent } from "./library-quality.js";

describe("SN009 quality card", () => {
  it("draws a share only with a denominator", () => {
    expect(sharePercent(1, 4)).toBe(25);
    expect(sharePercent(3, 0)).toBeNull();
    expect(sharePercent(9, 4)).toBe(100);
  });

  it("links each measure to the list that shows those titles", () => {
    const measures = qualityMeasures({
      kind: "series",
      withFile: 200,
      belowCutoff: 50,
      belowCutoffCapped: true,
      withoutDutchSubtitles: 20,
      withoutArtwork: 2,
      titles: 10,
    });
    expect(measures.map((m) => [m.key, m.percent, m.href])).toEqual([
      ["cutoff", 25, "/wanted?state=cutoff&domain=series"],
      ["dutch", 10, "/subtitles"],
      ["artwork", 20, "/series?filter=noartwork"],
    ]);
    expect(measures[0]!.capped).toBe(true);
  });
});
