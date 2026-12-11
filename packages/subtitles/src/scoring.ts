import { flagSatisfies, languageMatches, type SubtitleRequirement } from "./languages.js";

export interface SubtitleCandidate {
  provider: string;
  providerPriority: number;
  language: string;
  forced: boolean;
  hearingImpaired: boolean;
  releaseName: string;
  format: string | null;
  /** provider asserts a file-hash match with the media */
  hashMatch: boolean;
  downloadRef: string;
}

export interface MediaContext {
  releaseTitle: string; // the media file's release name
  releaseGroup: string | null;
  season?: number;
  episode?: number;
}

export interface ScoredCandidate {
  candidate: SubtitleCandidate;
  score: number;
  /** every component visible — the explainability requirement */
  explanation: { reason: string; points: number }[];
  eligible: boolean;
  rejection: string | null;
}

/**
 * Candidate scoring with a full explanation trail. Flag correctness is a GATE (wrong forced/HI
 * is a rejection, not a penalty); everything else contributes points.
 */
export function scoreCandidate(
  candidate: SubtitleCandidate,
  requirement: SubtitleRequirement,
  context: MediaContext,
  equivalences: Record<string, string[]>
): ScoredCandidate {
  const explanation: { reason: string; points: number }[] = [];
  // Earlier Studio/Arr profiles omitted these fields. Only absence receives the legacy default;
  // null, strings and non-finite persisted values must not weaken selection.
  const minimum = requirement.minScore === undefined ? 0 : requirement.minScore;
  const cutoff = requirement.cutoffScore === undefined ? 70 : requirement.cutoffScore;
  if (
    typeof minimum !== "number" ||
    !Number.isFinite(minimum) ||
    minimum < 0 ||
    typeof cutoff !== "number" ||
    !Number.isFinite(cutoff) ||
    cutoff < 0
  ) {
    return {
      candidate,
      score: 0,
      explanation,
      eligible: false,
      rejection: "invalid subtitle profile score thresholds",
    };
  }

  if (!languageMatches(requirement.language, candidate.language, equivalences)) {
    return {
      candidate,
      score: 0,
      explanation,
      eligible: false,
      rejection: `language ${candidate.language} does not satisfy ${requirement.language}`,
    };
  }
  if (!flagSatisfies(requirement.forced, candidate.forced)) {
    return {
      candidate,
      score: 0,
      explanation,
      eligible: false,
      rejection: `forced=${candidate.forced} violates mode "${requirement.forced}"`,
    };
  }
  if (!flagSatisfies(requirement.hearingImpaired, candidate.hearingImpaired)) {
    return {
      candidate,
      score: 0,
      explanation,
      eligible: false,
      rejection: `HI=${candidate.hearingImpaired} violates mode "${requirement.hearingImpaired}"`,
    };
  }
  if (context.season != null && context.episode != null) {
    const markers = [
      ...candidate.releaseName.matchAll(/\bS(\d{1,3})[ ._-]*E(\d{1,4})((?:[ ._-]*E\d{1,4})*)\b/gi),
    ];
    if (
      markers.length &&
      !markers.some(
        (marker) =>
          Number(marker[1]) === context.season &&
          [
            Number(marker[2]),
            ...[...marker[3]!.matchAll(/E(\d{1,4})/gi)].map((part) => Number(part[1])),
          ].includes(context.episode!)
      )
    )
      return {
        candidate,
        score: 0,
        explanation,
        eligible: false,
        rejection: "release identifies a different season or episode",
      };
  }

  let score = 0;
  const add = (reason: string, points: number): void => {
    explanation.push({ reason, points });
    score += points;
  };

  if (candidate.hashMatch) add("file hash match", 100);
  const normalize = (s: string): string =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const candidateRelease = normalize(candidate.releaseName);
  const mediaRelease = normalize(context.releaseTitle);
  if (candidateRelease && mediaRelease && candidateRelease === mediaRelease)
    add("exact release name match", 60);
  else {
    if (
      context.releaseGroup &&
      ` ${candidateRelease} `.includes(` ${normalize(context.releaseGroup)} `)
    ) {
      add("release group match", 25);
    }
    if (context.season != null && context.episode != null) {
      const marker = new RegExp(
        `\\bs0*${context.season}[ ._-]*e0*${context.episode}(?:\\b|e\\d)`,
        "i"
      );
      if (marker.test(candidate.releaseName)) add("season/episode match", 20);
    }
    const mediaTokens = new Set(mediaRelease.split(" "));
    const overlap = candidateRelease
      .split(" ")
      .filter((t) => t.length > 2 && mediaTokens.has(t)).length;
    if (overlap > 0) add(`${overlap} shared release tokens`, Math.min(overlap * 3, 15));
  }
  add(`provider priority (${candidate.provider})`, Math.max(0, 10 - candidate.providerPriority));

  const eligible = score >= minimum;
  return {
    candidate,
    score,
    explanation,
    eligible,
    rejection: eligible ? null : `score ${score} below minimum ${minimum}`,
  };
}

/** Upgrade rule: only while below cutoff, and only for a strictly better score. */
export function isUpgrade(
  existingScore: number | null,
  candidateScore: number,
  requirement: SubtitleRequirement
): boolean {
  const cutoff = requirement.cutoffScore === undefined ? 70 : requirement.cutoffScore;
  if (
    typeof cutoff !== "number" ||
    !Number.isFinite(cutoff) ||
    cutoff < 0 ||
    !Number.isFinite(candidateScore) ||
    candidateScore < 0 ||
    (existingScore !== null && (!Number.isFinite(existingScore) || existingScore < 0))
  )
    return false;
  if (existingScore == null) return true;
  if (existingScore >= cutoff) return false;
  return candidateScore > existingScore;
}
