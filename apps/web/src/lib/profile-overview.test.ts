import { describe, expect, it } from "vitest";
import { customFormatSummary, preferredQualityTargets } from "./profile-overview.js";

describe("preferred quality targets", () => {
  it("uses quality groups and returns every allowed quality tied in the highest group", () => {
    const targets = preferredQualityTargets(
      ["WEBDL-1080p", "Bluray-1080p", "Remux-1080p"],
      [["WEBDL-1080p"], ["Bluray-1080p", "Remux-1080p"]],
      [
        { name: "WEBDL-1080p", order: 1 },
        { name: "Bluray-1080p", order: 2 },
        { name: "Remux-1080p", order: 3 },
      ]
    );

    expect(targets).toEqual(["Bluray-1080p", "Remux-1080p"]);
  });

  it("uses API quality order when groups are null", () => {
    const targets = preferredQualityTargets(["WEBDL-1080p", "Bluray-1080p"], null, [
      { name: "WEBDL-1080p", order: 4 },
      { name: "Bluray-1080p", order: 7 },
    ]);

    expect(targets).toEqual(["Bluray-1080p"]);
  });

  it("does not invent a target for empty or unknown allowed qualities", () => {
    const qualities = [{ name: "WEBDL-1080p", order: 4 }];

    expect(preferredQualityTargets([], null, qualities)).toEqual([]);
    expect(preferredQualityTargets(["Unknown-quality"], null, qualities)).toEqual([]);
    expect(preferredQualityTargets(["Unknown-quality"], [["Unknown-quality"]], qualities)).toEqual(
      []
    );
  });
});

describe("custom format summary", () => {
  it("summarizes nonzero scores and both score thresholds", () => {
    expect(
      customFormatSummary({
        formatScores: { hdr: 50, unwanted: -10, neutral: 0 },
        minFormatScore: 20,
        cutoffFormatScore: 75,
      })
    ).toEqual({
      scoredCount: 2,
      positiveCount: 1,
      negativeCount: 1,
      minimumScore: 20,
      cutoffScore: 75,
    });
  });

  it("reports no scores and preserves the absence of an upgrade cutoff", () => {
    expect(
      customFormatSummary({
        formatScores: {},
        minFormatScore: 0,
        cutoffFormatScore: null,
      })
    ).toEqual({
      scoredCount: 0,
      positiveCount: 0,
      negativeCount: 0,
      minimumScore: 0,
      cutoffScore: null,
    });
  });
});
