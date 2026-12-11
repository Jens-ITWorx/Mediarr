/**
 * FS092 — replace an episode with a reason. The reason is recorded on the episode, the release
 * behind the current file (when Mediarr recorded one) is blocked with that reason, and a new
 * search runs. The current file is never deleted from here.
 */
export const EPISODE_REPLACEMENT_REASONS = ["damaged", "wrong_language", "bad_sync", "other"] as const;
export type EpisodeReplacementReason = (typeof EPISODE_REPLACEMENT_REASONS)[number];

export function isEpisodeReplacementReason(value: string): value is EpisodeReplacementReason {
  return (EPISODE_REPLACEMENT_REASONS as readonly string[]).includes(value);
}

/** What the operator is told afterwards: blocked or not, and whether a new release was sent. */
export function episodeReplacementOutcome(result: unknown): {
  blockedTitle: string | null;
  grabbed: boolean;
} | null {
  if (!result || typeof result !== "object") return null;
  const value = result as { blocked?: unknown; grabbed?: unknown };
  if (typeof value.grabbed !== "boolean") return null;
  const blocked = value.blocked as { releaseTitle?: unknown } | null | undefined;
  return {
    blockedTitle: blocked && typeof blocked.releaseTitle === "string" ? blocked.releaseTitle : null,
    grabbed: value.grabbed,
  };
}
