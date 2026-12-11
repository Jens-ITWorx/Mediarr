import { describe, expect, it } from "vitest";
import { compareWinners, profileDraftFields, rankChanges, winnerReasons, type ReleasePreviewResponse } from "./release-preview.js";

const candidate = (title: string, accepted: boolean, formatScore = 0) => ({
  decision: accepted ? ("ACCEPT" as const) : ("REJECT" as const),
  candidate: {
    title,
    quality: title.includes("2160") ? "Remux-2160p" : "WEBDL-1080p",
    formatScore,
    matchedFormats: formatScore ? [{ id: "f", name: "HDR", score: formatScore }, { id: "z", name: "Zero", score: 0 }] : [],
    rejections: accepted ? [] : ["quality not allowed"],
    accepted,
    pending: false,
    sizeBytes: null,
  },
});
const response = (evaluations: ReturnType<typeof candidate>[]): ReleasePreviewResponse => ({
  profile: { id: "p", name: "P" },
  evaluations,
});

describe("ST015 release preview", () => {
  it("compares the saved winner with the draft winner", () => {
    const saved = response([candidate("A.2160p", false), candidate("B.1080p", true)]);
    const draft = response([candidate("A.2160p", true, 50), candidate("B.1080p", true)]);
    expect(compareWinners(saved, draft)).toMatchObject({ changed: true, saved: { title: "B.1080p" }, draft: { title: "A.2160p" } });
    expect(compareWinners(saved, saved).changed).toBe(false);
    expect(compareWinners(response([candidate("A", false)]), undefined)).toEqual({ saved: null, draft: null, changed: false });
  });
  it("lists the ranks per title and the non-zero formats behind a winner", () => {
    const saved = response([candidate("A.2160p", false), candidate("B.1080p", true)]);
    const draft = response([candidate("A.2160p", true, 50), candidate("B.1080p", true)]);
    expect(rankChanges(saved, draft)).toEqual([
      { title: "A.2160p", savedRank: null, draftRank: 1 },
      { title: "B.1080p", savedRank: 1, draftRank: 2 },
    ]);
    expect(winnerReasons(draft.evaluations[0]!.candidate)).toEqual({ quality: "Remux-2160p", score: 50, formats: ["HDR +50"] });
  });
  it("sends only the profile's own fields as the draft", () => {
    expect(
      profileDraftFields({
        allowed: ["WEBDL-1080p"],
        cutoff: "WEBDL-1080p",
        upgradesAllowed: true,
        minFormatScore: 0,
        cutoffFormatScore: null,
        formatScores: {},
        sizeLimits: {},
        ...({ name: "ignored", id: "x" } as object),
      })
    ).toEqual({
      allowed: ["WEBDL-1080p"],
      cutoff: "WEBDL-1080p",
      upgradesAllowed: true,
      minFormatScore: 0,
      cutoffFormatScore: null,
      formatScores: {},
      sizeLimits: {},
    });
  });
});
