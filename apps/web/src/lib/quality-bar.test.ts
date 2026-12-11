import { describe, expect, it } from "vitest";
import { qualitySegments } from "./quality-bar.js";

describe("qualitySegments (VI042)", () => {
  it("orders tiers from 4K down, drops empty ones and fills the bar", () => {
    const segments = qualitySegments({ sd: 10, "1080p": 30, "2160p": 10, "720p": 0 });
    expect(segments.map((s) => [s.tier, s.count, s.filter])).toEqual([
      ["2160p", 10, "quality-2160p"],
      ["1080p", 30, "quality-1080p"],
      ["sd", 10, "quality-sd"],
    ]);
    expect(segments.reduce((sum, s) => sum + s.share, 0)).toBeCloseTo(100);
  });

  it("shows nothing without recorded qualities", () => {
    expect(qualitySegments(undefined)).toEqual([]);
    expect(qualitySegments({ "2160p": 0, "1080p": 0 })).toEqual([]);
  });
});
