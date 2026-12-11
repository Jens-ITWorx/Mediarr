import { describe, expect, it } from "vitest";
import { profileTranslationLines } from "./arr-profile-translation.js";

describe("ST118 *arr profile translation", () => {
  it("lists what carried over and what did not transfer one to one", () => {
    const lines = profileTranslationLines({
      allowed: ["SD", "WEBDL-1080p", "Bluray-1080p"],
      qualityGroups: [["WEBDL-1080p", "Bluray-1080p"], ["SD"]],
      cutoff: "Bluray-1080p",
      upgradesAllowed: true,
      minFormatScore: 10,
      cutoffFormatScore: 200,
      formatScores: { "Dutch audio": 50 },
      sizeNotes: ["converted"],
      translation: { aliased: [{ from: "SDTV", to: "SD" }], zeroScoresIgnored: 3, donorOrderRetained: false },
    });
    expect(lines.filter((line) => line.kind === "kept").map((line) => line.key)).toEqual([
      "st118.allowed",
      "st118.groups",
      "st118.cutoff",
      "st118.upgradesOn",
      "st118.scores",
    ]);
    expect(lines.filter((line) => line.kind === "changed").map((line) => line.key)).toEqual([
      "st118.aliased",
      "st118.zeroScores",
      "st118.order",
      "st118.sizes",
    ]);
    expect(lines.find((line) => line.key === "st118.groups")?.params).toEqual({ count: 1, groups: "WEBDL-1080p = Bluray-1080p" });
  });
  it("says nothing without a payload and claims no ordering loss for older plans", () => {
    expect(profileTranslationLines(undefined)).toEqual([]);
    expect(profileTranslationLines({ allowed: ["SD"] }).map((line) => line.key)).toEqual(["st118.allowed"]);
  });
});
