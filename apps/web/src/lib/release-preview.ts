/**
 * ST015 — live preview of which recent real release would win under the profile being edited.
 * Pure helpers: the request body for the unsaved draft, and the comparison of the saved profile's
 * winner with the draft's. The server evaluates both with the production decision engine read-only.
 */

export interface PreviewCandidate {
  title: string;
  quality: string;
  formatScore: number;
  matchedFormats: { id: string; name: string; score: number }[];
  rejections: string[];
  accepted: boolean;
  pending: boolean;
  sizeBytes: number | null;
}

export interface PreviewEvaluation {
  decision: "ACCEPT" | "REJECT";
  candidate: PreviewCandidate;
}

export interface ReleasePreviewResponse {
  profile: { id: string; name: string };
  evaluations: PreviewEvaluation[];
  history?: { snapshotsRead: number; candidatesSeen: number; evaluated: number; truncated: boolean };
  assignedProfile?: { id: string; name: string } | null;
}

/** The profile fields a draft may change; everything else stays the server's current state. */
export interface ProfileDraftSource {
  allowed: string[];
  qualityGroups?: string[][] | null;
  cutoff: string;
  upgradesAllowed: boolean;
  minFormatScore: number;
  cutoffFormatScore: number | null;
  formatScores: Record<string, number>;
  sizeLimits: Record<string, unknown>;
}

export function profileDraftFields(source: ProfileDraftSource): Record<string, unknown> {
  return {
    allowed: source.allowed,
    ...(source.qualityGroups !== undefined ? { qualityGroups: source.qualityGroups } : {}),
    cutoff: source.cutoff,
    upgradesAllowed: source.upgradesAllowed,
    minFormatScore: source.minFormatScore,
    cutoffFormatScore: source.cutoffFormatScore,
    formatScores: source.formatScores,
    sizeLimits: source.sizeLimits,
  };
}

/** The server returns evaluations best-first; the winner is the first accepted one. */
export function previewWinner(response: ReleasePreviewResponse | undefined): PreviewCandidate | null {
  return response?.evaluations.find((item) => item.decision === "ACCEPT")?.candidate ?? null;
}

export interface WinnerComparison {
  saved: PreviewCandidate | null;
  draft: PreviewCandidate | null;
  /** the draft picks a different release (or none where the saved one picked one, or vice versa) */
  changed: boolean;
}

export function compareWinners(
  saved: ReleasePreviewResponse | undefined,
  draft: ReleasePreviewResponse | undefined
): WinnerComparison {
  const savedWinner = previewWinner(saved);
  const draftWinner = previewWinner(draft);
  return {
    saved: savedWinner,
    draft: draftWinner,
    changed: (savedWinner?.title ?? null) !== (draftWinner?.title ?? null),
  };
}

/** Short, factual reasons why a candidate ranks where it does (no guessing beyond engine output). */
export function winnerReasons(candidate: PreviewCandidate): { quality: string; score: number; formats: string[] } {
  return {
    quality: candidate.quality,
    score: candidate.formatScore,
    formats: candidate.matchedFormats.filter((format) => format.score !== 0).map((format) => `${format.name} ${format.score > 0 ? "+" : ""}${format.score}`),
  };
}

/** Rank of each title under the draft vs the saved profile (1-based; null = not accepted). */
export function rankChanges(
  saved: ReleasePreviewResponse | undefined,
  draft: ReleasePreviewResponse | undefined
): { title: string; savedRank: number | null; draftRank: number | null }[] {
  const ranks = (response: ReleasePreviewResponse | undefined) => {
    const map = new Map<string, number>();
    let rank = 0;
    for (const item of response?.evaluations ?? []) if (item.decision === "ACCEPT") map.set(item.candidate.title, ++rank);
    return map;
  };
  const savedRanks = ranks(saved);
  const draftRanks = ranks(draft);
  const titles = (draft ?? saved)?.evaluations.map((item) => item.candidate.title) ?? [];
  return titles.map((title) => ({
    title,
    savedRank: savedRanks.get(title) ?? null,
    draftRank: draftRanks.get(title) ?? null,
  }));
}
