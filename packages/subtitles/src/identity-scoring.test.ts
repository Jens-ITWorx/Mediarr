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
const episodeContext = {
  releaseTitle: "Show.S01E03.WEB",
  releaseGroup: null,
  season: 1,
  episode: 3,
};

it.each(["Show_S01E02_1080p", "Show.1x02.WEB", "Show_02X03_WEB"])(
  "rejects a conflicting episode in %s even with a provider hash match",
  (releaseName) => {
    const result = scoreCandidate({ ...candidate, releaseName, hashMatch: true }, requirement, episodeContext, {});
    expect(result).toMatchObject({
      eligible: false,
      score: 0,
      rejection: "release identifies a different season or episode",
    });
  }
);

it.each(["Show_S01_E03_1080p", "Show.1x03.WEB", "Show_S01E02E03_WEB"])(
  "credits the requested episode exactly once in %s",
  (releaseName) => {
    const result = scoreCandidate({ ...candidate, releaseName }, requirement, episodeContext, {});
    expect(result.eligible).toBe(true);
    expect(result.explanation.filter((part) => part.reason === "season/episode match")).toEqual([
      { reason: "season/episode match", points: 20 },
    ]);
  }
);

it("does not mistake image dimensions for episode evidence", () => {
  const result = scoreCandidate(
    { ...candidate, releaseName: "Show.720x480.1920x1080" },
    requirement,
    episodeContext,
    {}
  );
  expect(result.eligible).toBe(true);
  expect(result.explanation.map((part) => part.reason)).not.toContain("season/episode match");
});

it("does not award exact release points to unrelated non-Latin titles", () => {
  const result = scoreCandidate(
    { ...candidate, releaseName: "東京.2024.WEB" },
    { ...requirement, minScore: 60 },
    { releaseTitle: "雪国.2024.WEB", releaseGroup: null },
    {}
  );
  expect(result.eligible).toBe(false);
  expect(result.explanation.map((part) => part.reason)).not.toContain("exact release name match");
});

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
