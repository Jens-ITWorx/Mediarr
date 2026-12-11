/** OM075 — days without a new episode after which a podcast reads as quiet. */
export const QUIET_AFTER_DAYS = 90;

export function isQuietPodcast(latestPublishedAt: string | null, now: Date = new Date()): boolean {
  if (!latestPublishedAt) return false;
  const at = Date.parse(latestPublishedAt);
  if (!Number.isFinite(at)) return false;
  return now.getTime() - at > QUIET_AFTER_DAYS * 86_400_000;
}
