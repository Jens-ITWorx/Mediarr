import { describe, expect, it } from "vitest";
import { diffProfileSemantics, type ProfileSemanticValues } from "./profile-semantic-diff.js";
import { formatBytes, formatNumber } from "./format.js";

function profile(overrides: Partial<ProfileSemanticValues> = {}): ProfileSemanticValues {
  return {
    name: "Standard",
    allowed: ["WEBDL-1080p", "Bluray-1080p"],
    qualityGroups: [["WEBDL-1080p", "Bluray-1080p"]],
    cutoff: "WEBDL-1080p",
    upgradesAllowed: true,
    minFormatScore: 0,
    cutoffFormatScore: null,
    formatScores: {},
    sizeLimits: {},
    ...overrides,
  };
}

describe("diffProfileSemantics", () => {
  it("includes exact audio goals and byte bounds in the reviewed change", () => {
    const audioPolicy = {
      version: 1 as const,
      target: { version: 1 as const, tier: "lossy" as const, codec: "aac" as const },
      sizeBytes: { max: 12345 },
    };
    const bound = `${formatBytes(12345)} (${formatNumber(12345)})`;
    expect(diffProfileSemantics(profile(), profile({ audioPolicy }))).toEqual([
      `Audiobook audio policy: None -> lossy / aac; minimum size=any, maximum=${bound}`,
    ]);
    expect(diffProfileSemantics(profile({ audioPolicy }), profile())).toEqual([
      `Audiobook audio policy: lossy / aac; minimum size=any, maximum=${bound} -> None`,
    ]);
    expect(
      diffProfileSemantics(
        profile({ audioPolicy }),
        profile({ audioPolicy: structuredClone(audioPolicy) })
      )
    ).toEqual([]);
    expect(diffProfileSemantics(profile({ audioPolicy }), profile({ audioPolicy: { ...audioPolicy, sizeBytes: { max: 12346 } } }))).toHaveLength(1);
  });
  it.each([
    ["name", { name: "Archive" }, "Name: Standard → Archive"],
    [
      "allowed quality order",
      { allowed: ["Bluray-1080p", "WEBDL-1080p"] },
      "Allowed qualities: [WEBDL-1080p, Bluray-1080p] → [Bluray-1080p, WEBDL-1080p]",
    ],
    [
      "quality ranking groups",
      { qualityGroups: [["WEBDL-1080p"], ["Bluray-1080p"]] },
      "Quality ranking groups: [Bluray-1080p = WEBDL-1080p] → [WEBDL-1080p, Bluray-1080p]",
    ],
    ["quality cutoff", { cutoff: "Bluray-1080p" }, "Stop upgrading at: WEBDL-1080p → Bluray-1080p"],
    ["upgrade permission", { upgradesAllowed: false }, "Upgrades: on → off"],
    ["minimum custom-format score", { minFormatScore: 25 }, "Minimum CF score: 0 → 25"],
    [
      "custom-format upgrade cutoff",
      { cutoffFormatScore: 100 },
      "Upgrade CF score cutoff: None → 100",
    ],
    [
      "custom-format score values",
      { formatScores: { "format-1": 75 } },
      "Custom format scores: [format-1: 0 → 75]",
    ],
    [
      "size-limit unit and values",
      { sizeLimits: { "WEBDL-1080p": { unit: "MiB/min", min: 2, max: 40 } } },
      "Size limits: [] → [WEBDL-1080p (MiB/min: min=2, preferred=—, max=40)]",
    ],
  ] as Array<[string, Partial<ProfileSemanticValues>, string]>)(
    "reports a %s change",
    (_field, change, expected) => {
      expect(diffProfileSemantics(profile(), profile(change))).toEqual([expected]);
    }
  );

  it("shows old and new custom-format scores by format name", () => {
    expect(
      diffProfileSemantics(
        profile({ formatScores: { "format-1": 25, "format-2": 50 } }),
        profile({ formatScores: { "format-1": 75, "format-2": 50 } }),
        { "format-1": "HDR", "format-2": "Audio" }
      )
    ).toEqual(["Custom format scores: [HDR: 25 → 75]"]);
  });

  it("treats profile metadata and record key order as no semantic change", () => {
    const before = {
      ...profile({
        formatScores: { "format-2": 50, "format-1": 25 },
        sizeLimits: {
          "Bluray-1080p": { unit: "MiB/min", preferred: 20 },
          "WEBDL-1080p": { minGb: 1, maxGb: 5 },
        },
      }),
      id: "old-profile-id",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const after = {
      ...profile({
        formatScores: { "format-1": 25, "format-2": 50 },
        sizeLimits: {
          "WEBDL-1080p": { unit: "GiB", minGb: 1, maxGb: 5 },
          "Bluray-1080p": { unit: "MiB/min", preferred: 20 },
        },
      }),
      id: "new-profile-id",
      updatedAt: "2026-09-26T00:00:00.000Z",
    };

    expect(diffProfileSemantics(before, after)).toEqual([]);
  });

  it("treats reordered members of the same quality group and zero scores as equivalent", () => {
    expect(
      diffProfileSemantics(
        profile({ qualityGroups: [["WEBDL-1080p", "Bluray-1080p"]], formatScores: {} }),
        profile({
          qualityGroups: [["Bluray-1080p", "WEBDL-1080p"]],
          formatScores: { "format-1": 0 },
        })
      )
    ).toEqual([]);
  });

  it("reports a custom-format score removal and a null upgrade cutoff explicitly", () => {
    expect(
      diffProfileSemantics(
        profile({ cutoffFormatScore: 100, formatScores: { "format-1": 75 } }),
        profile(),
        { "format-1": "HDR" }
      )
    ).toEqual(["Upgrade CF score cutoff: 100 → None", "Custom format scores: [HDR: 75 → 0]"]);
  });
});
