import { describe, expect, it } from "vitest";
import {
  availableBookQualityProfiles,
  buildBookAddFormatTargets,
  hasValidBookFormatPolicyAssignments,
  isCurrentBookFormatTargetSnapshot,
  parseBookQualityProfiles,
} from "./book-format-policy.js";

const profile = {
  id: "profile-default",
  name: "Default Books",
  archivedAt: null,
  isDefault: true,
  updatedAt: "2026-10-04T10:00:00.000Z",
  restrictionCount: 0,
  allowed: ["Any"],
  qualityGroups: null,
  cutoff: "Any",
  upgradesAllowed: false,
  minFormatScore: 0,
  cutoffFormatScore: null,
  formatScores: { "cf-1": 5 },
  sizeLimits: {},
};

function response(profiles: unknown[] = [profile]) {
  return {
    qualities: [{ name: "Any", order: 0, resolution: null, source: "test" }],
    formats: [{ id: "cf-1", name: "Readable" }],
    profiles,
  };
}

describe("Book format quality-profile references", () => {
  it("accepts the shared policy response shape and omits archived choices", () => {
    const parsed = parseBookQualityProfiles(
      response([
        profile,
        { ...profile, id: "profile-old", name: "Archived", archivedAt: "2026-10-03" },
      ])
    );

    expect(parsed).not.toBeNull();
    expect(availableBookQualityProfiles(parsed!)).toEqual([
      { id: "profile-default", name: "Default Books", archivedAt: null, isDefault: true },
    ]);
  });

  it("rejects missing or malformed profile authority instead of treating it as default", () => {
    expect(parseBookQualityProfiles({ qualities: [], formats: [] })).toBeNull();
    expect(parseBookQualityProfiles(response([{ ...profile, id: "" }]))).toBeNull();
    expect(parseBookQualityProfiles(response([{ ...profile, archivedAt: false }]))).toBeNull();
    expect(
      parseBookQualityProfiles(response([{ ...profile, formatScores: { broken: "5" } }]))
    ).toBeNull();
  });

  it("builds explicit nullable profile assignments for each selected Add format", () => {
    expect(buildBookAddFormatTargets(["epub", "pdf"], ["pdf"], { pdf: "profile-pdf" })).toEqual([
      { format: "epub", requirement: "required", qualityProfileId: null },
      { format: "pdf", requirement: "optional", qualityProfileId: "profile-pdf" },
    ]);
    expect(buildBookAddFormatTargets(["epub"], ["pdf"], {})).toBeNull();
    expect(buildBookAddFormatTargets([], [], {}, true)).toEqual([]);
    expect(buildBookAddFormatTargets([], [], {})).toBeNull();
    expect(buildBookAddFormatTargets(["epub", "epub"], [], {})).toBeNull();
  });

  it("closes a full-format write when any reviewed row or profile assignment changed", () => {
    const expected = [
      {
        id: "target-epub",
        format: "epub",
        editionId: null,
        requirement: "required" as const,
        monitored: true,
        qualityProfileId: "profile-a",
      },
    ];

    expect(isCurrentBookFormatTargetSnapshot(expected, expected)).toBe(true);
    expect(
      isCurrentBookFormatTargetSnapshot(expected, [
        { ...expected[0]!, qualityProfileId: "profile-b" },
      ])
    ).toBe(false);
    expect(
      isCurrentBookFormatTargetSnapshot([...expected, { ...expected[0]!, id: "other" }], expected)
    ).toBe(false);
  });

  it("rejects a missing or malformed saved assignment in a Work detail projection", () => {
    const target = {
      id: "target-epub",
      format: "epub",
      editionId: null,
      requirement: "required",
      state: "wanted",
      monitored: true,
      qualityProfileId: null,
    };
    expect(hasValidBookFormatPolicyAssignments([target])).toBe(true);
    expect(hasValidBookFormatPolicyAssignments([{ ...target, qualityProfileId: "" }])).toBe(false);
    expect(hasValidBookFormatPolicyAssignments([{ ...target, qualityProfileId: undefined }])).toBe(
      false
    );
    expect(hasValidBookFormatPolicyAssignments([{ ...target, id: "" }])).toBe(false);
  });
});
