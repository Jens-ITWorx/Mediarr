/** OM091 — IGDB proposal review for games without an IGDB link. */
export interface IgdbCandidate {
  id: number;
  name: string;
  platforms: { id: number; name: string }[];
  first_release_date?: number;
  posterUrl: string;
  reviewToken: string;
}

export interface UnmatchedGame {
  id: string;
  title: string;
  /** the title without file-name tags; absent on older servers */
  displayTitle?: string;
  platform: string;
  searchable: boolean;
  blocked: "locked" | "platform" | null;
}

/** Normalise a game title for comparison: lower case, no region/revision tags, no punctuation. */
export function normaliseGameTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/&/g, " and ")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(the|a|an)\b/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function bigrams(value: string): string[] {
  const compact = value.replace(/\s+/g, " ");
  const result: string[] = [];
  for (let index = 0; index < compact.length - 1; index++) result.push(compact.slice(index, index + 2));
  return result;
}

/**
 * Confidence 0–100 that a candidate is the same game: Dice similarity of the normalised titles
 * (the server already limits candidates to the game's own platform). Equal titles score 100.
 */
export function matchConfidence(gameTitle: string, candidateName: string): number {
  const a = normaliseGameTitle(gameTitle);
  const b = normaliseGameTitle(candidateName);
  if (!a || !b) return 0;
  if (a === b) return 100;
  const left = bigrams(a);
  const right = bigrams(b);
  if (left.length === 0 || right.length === 0) return 0;
  const pool = new Map<string, number>();
  for (const gram of right) pool.set(gram, (pool.get(gram) ?? 0) + 1);
  let shared = 0;
  for (const gram of left) {
    const count = pool.get(gram) ?? 0;
    if (count > 0) {
      shared++;
      pool.set(gram, count - 1);
    }
  }
  return Math.round((200 * shared) / (left.length + right.length));
}

export interface RankedCandidate {
  candidate: IgdbCandidate;
  confidence: number;
}

/** Candidates best first; ties keep the provider's order. */
export function rankCandidates(gameTitle: string, candidates: readonly IgdbCandidate[]): RankedCandidate[] {
  return candidates
    .map((candidate, index) => ({ candidate, confidence: matchConfidence(gameTitle, candidate.name), index }))
    .sort((a, b) => b.confidence - a.confidence || a.index - b.index)
    .map(({ candidate, confidence }) => ({ candidate, confidence }));
}

/** Release year from IGDB's unix seconds, or null. */
export function releaseYear(candidate: Pick<IgdbCandidate, "first_release_date">): number | null {
  return typeof candidate.first_release_date === "number" ? new Date(candidate.first_release_date * 1000).getUTCFullYear() : null;
}

export const BULK_THRESHOLD = 90;

/**
 * The games "accept all above 90%" would link: the chosen (default best) proposal must reach the
 * threshold AND be clearly ahead of the runner-up, so two near-identical candidates stay manual.
 */
export function bulkAcceptable(
  proposals: ReadonlyMap<string, { ranked: RankedCandidate[]; chosen: number }>,
  threshold = BULK_THRESHOLD
): { gameId: string; candidate: IgdbCandidate }[] {
  const result: { gameId: string; candidate: IgdbCandidate }[] = [];
  for (const [gameId, proposal] of proposals) {
    const chosen = proposal.ranked[proposal.chosen];
    if (!chosen || chosen.confidence < threshold) continue;
    const ambiguous = proposal.ranked.some((other, index) => index !== proposal.chosen && other.confidence >= threshold && chosen.confidence - other.confidence < 5);
    if (!ambiguous) result.push({ gameId, candidate: chosen.candidate });
  }
  return result;
}
