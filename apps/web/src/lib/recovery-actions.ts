import type { MessageKey } from "../i18n/messages.js";

/**
 * Download Problems actions (OP067/OP069). Two actions only navigate (quarantine review and the
 * interactive search for the item); blocking asks first; the rest run as recovery commands.
 */
export type RecoveryActionRoute =
  | { kind: "quarantine" }
  | { kind: "search"; href: string }
  | { kind: "confirm-block" }
  | { kind: "command" }
  | { kind: "unavailable" };

export function recoveryActionRoute(
  actionId: string,
  problem: { resourceRef: string | null; releaseTitle: string }
): RecoveryActionRoute {
  if (actionId === "review-quarantine") return { kind: "quarantine" };
  if (actionId === "interactive-search") {
    if (!problem.resourceRef) return { kind: "unavailable" };
    const params = new URLSearchParams({ resourceRef: problem.resourceRef, title: problem.releaseTitle });
    return { kind: "search", href: `/explorer?${params.toString()}` };
  }
  if (actionId === "block-release") return { kind: "confirm-block" };
  return { kind: "command" };
}

/** The pack reconstruction accepts at most this many episodes in one review. */
export const PACK_SELECTION_LIMIT = 20;

/**
 * OP109: select every ready pack candidate at once. The anchor episode always stays selected and
 * the selection never exceeds the limit the reconstruction accepts.
 */
export function selectAllPackCandidates(candidateIds: readonly string[], anchorId: string, limit = PACK_SELECTION_LIMIT): string[] {
  const rest = candidateIds.filter((id) => id !== anchorId);
  return [anchorId, ...rest].slice(0, Math.max(1, limit));
}

/** Reasons an operator picks when blocking a release; the label is stored as the entry's reason. */
export const BLOCK_REASONS: readonly MessageKey[] = [
  "recoveryPage.blockReason.fake",
  "recoveryPage.blockReason.quality",
  "recoveryPage.blockReason.language",
  "recoveryPage.blockReason.wrongTitle",
  "recoveryPage.blockReason.other",
];
