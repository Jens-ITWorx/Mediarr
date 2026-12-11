import { expect, it } from "vitest";
import { scoreCandidate, type SubtitleCandidate } from "./scoring.js";
const candidate: SubtitleCandidate = {
  provider: "fixture",
  providerPriority: 0,
  language: "en",
  forced: false,
  hearingImpaired: false,
  releaseName: "Show.S01E02.1080p-GROUP",
  format: "srt",
  hashMatch: false,
  downloadRef: "ref",
};
const requirement = {
  language: "en",
  forced: "no",
  hearingImpaired: "also",
  minScore: 0,
  cutoffScore: 70,
} as const;
it("rejects explicit wrong-episode evidence and recognizes separated matching markers", () => {
  const context = {
    releaseTitle: "Show.S01E03.WEB-GROUP",
    releaseGroup: "GROUP",
    season: 1,
    episode: 3,
  };
  expect(scoreCandidate(candidate, requirement, context, {}).rejection).toBe(
    "release identifies a different season or episode"
  );
  const result = scoreCandidate(
    { ...candidate, releaseName: "Show.S01.E03.720p-GROUP" },
    requirement,
    context,
    {}
  );
  expect(result.explanation.map((part) => part.reason)).toEqual(
    expect.arrayContaining(["season/episode match", "release group match"])
  );
});
it("empty release names and group substrings never manufacture strong matching evidence", () => {
  expect(
    scoreCandidate(
      { ...candidate, releaseName: "" },
      requirement,
      { releaseTitle: "", releaseGroup: null },
      {}
    ).explanation.map((part) => part.reason)
  ).not.toContain("exact release name match");
  expect(
    scoreCandidate(
      { ...candidate, releaseName: "Other.S01E02.SUPERGROUP" },
      requirement,
      { releaseTitle: "Show.S01E02", releaseGroup: "GROUP" },
      {}
    ).explanation.map((part) => part.reason)
  ).not.toContain("release group match");
});
