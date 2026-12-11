import { describe, expect, it } from "vitest";
import { scoreBarGeometry, scoreBarScale, validScoreThreshold } from "./score-threshold-bar.js";

describe("VI002 score versus threshold bar", () => {
  const threshold = { minFormatScore: 100, cutoffFormatScore: 300 };

  it("spans every score, the threshold, the cutoff and zero", () => {
    expect(scoreBarScale([150, 250], threshold)).toEqual({ min: 0, max: 300 });
    expect(scoreBarScale([-200, 50], { minFormatScore: 0, cutoffFormatScore: null })).toEqual({ min: -200, max: 50 });
  });

  it("places score, threshold and cutoff on the shared scale", () => {
    const scale = scoreBarScale([0, 150, 300], threshold);
    expect(scoreBarGeometry(150, threshold, scale)).toEqual({
      scorePercent: 50,
      thresholdPercent: 33.3,
      cutoffPercent: 100,
      meets: true,
    });
    expect(scoreBarGeometry(50, threshold, scale)?.meets).toBe(false);
    expect(scoreBarGeometry(100, threshold, scale)?.meets).toBe(true);
  });

  it("draws nothing without a known threshold", () => {
    expect(scoreBarScale([1, 2], null)).toBeNull();
    expect(scoreBarGeometry(1, null, null)).toBeNull();
  });

  it("widens a degenerate scale instead of dividing by zero", () => {
    const scale = scoreBarScale([0], { minFormatScore: 0, cutoffFormatScore: null });
    expect(scale).toEqual({ min: -1, max: 1 });
    expect(scoreBarGeometry(0, { minFormatScore: 0, cutoffFormatScore: null }, scale)?.scorePercent).toBe(50);
  });
});

describe("VI002 threshold validation", () => {
  it("keeps only a well-formed server answer", () => {
    expect(validScoreThreshold({ minFormatScore: 10, cutoffFormatScore: null })).toEqual({ minFormatScore: 10, cutoffFormatScore: null });
    expect(validScoreThreshold({ minFormatScore: "10", cutoffFormatScore: null })).toBeUndefined();
    expect(validScoreThreshold({ minFormatScore: 10 })).toBeUndefined();
    expect(validScoreThreshold(null)).toBeUndefined();
  });
});
