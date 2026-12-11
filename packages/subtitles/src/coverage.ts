import { excludedByAudio, satisfiesRequirement, type LanguageProfile } from "./languages.js";
export interface SubtitleCoverageArtifact {
  language: string;
  forced: number;
  hearing_impaired: number;
  score: number | null;
  kind: "embedded" | "external";
  origin?: string;
}
/** Pure recorded coverage; caller selects ownership/profile and supplies current recorded artifacts. */
export function evaluateSubtitleCoverage(
  profile: LanguageProfile,
  audioLanguages: string[],
  artifacts: readonly SubtitleCoverageArtifact[]
) {
  return profile.requirements.map((stored) => {
    const requirement = {
      ...stored,
      minScore: stored.minScore === undefined ? 0 : stored.minScore,
      cutoffScore: stored.cutoffScore === undefined ? 70 : stored.cutoffScore,
    };
    if (excludedByAudio(requirement, audioLanguages, profile))
      return { requirement, state: "audio_excluded" as const, existingScore: null };
    const satisfying = artifacts.filter((artifact) =>
      satisfiesRequirement(
        requirement,
        {
          language: artifact.language,
          forced: artifact.forced === 1,
          hearingImpaired: artifact.hearing_impaired === 1,
        },
        profile.equivalences
      )
    );
    if (!satisfying.length) return { requirement, state: "missing" as const, existingScore: null };
    const existingScore = Math.max(...satisfying.map((artifact) => artifact.score ?? 0));
    return {
      requirement,
      state:
        existingScore < requirement.cutoffScore &&
        satisfying.every(
          (artifact) =>
            artifact.kind !== "embedded" &&
            !(artifact.origin === "original" && artifact.score === null)
        )
          ? ("below_cutoff" as const)
          : ("present" as const),
      existingScore,
    };
  });
}
