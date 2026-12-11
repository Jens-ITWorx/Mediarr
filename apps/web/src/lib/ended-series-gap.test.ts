import { describe, expect, it } from "vitest";
import { endedSeriesGap } from "./ended-series-gap.js";

describe("ended series with missing episodes (FE062)", () => {
  it("counts the gap only for an ended series with coherent counts", () => {
    expect(endedSeriesGap({ ended: true, episodeCount: 10, episodeFileCount: 7 })).toBe(3);
    expect(endedSeriesGap({ ended: true, episodeCount: 10, episodeFileCount: 10 })).toBeNull();
    expect(endedSeriesGap({ ended: false, episodeCount: 10, episodeFileCount: 2 })).toBeNull();
    expect(endedSeriesGap({ episodeCount: 10, episodeFileCount: 2 })).toBeNull();
    expect(endedSeriesGap({ ended: true, episodeCount: 0, episodeFileCount: 0 })).toBeNull();
    expect(endedSeriesGap({ ended: true, episodeCount: 5, episodeFileCount: 9 })).toBeNull();
    expect(endedSeriesGap({ ended: true, episodeCount: Number.NaN, episodeFileCount: 1 })).toBeNull();
  });
});
