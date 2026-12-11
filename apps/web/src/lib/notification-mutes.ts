/**
 * SN089: muting one title from a notification. Only an incident about a title (a media ref, not an
 * Attention item, a job or a download client) offers "no more notifications about this title".
 */
const TITLE_REF = /^(movie|series|season|episode|artist|album|music-rendition|book-work|book-edition|audiobook-edition|podcast-show|podcast-episode|comic-issue|comic-series|game|periodical|adult-[a-z]+):[A-Za-z0-9-]{1,64}$/;

/** Whether an incident's resource ref names a title that can be muted. */
export function isMutableTitleRef(ref: string | null | undefined): ref is string {
  return typeof ref === "string" && TITLE_REF.test(ref);
}

/** The quick mute choices on a notification: for good, or quiet for 30 days. */
export const MUTE_CHOICES = [
  { key: "forever", days: null },
  { key: "thirtyDays", days: 30 },
] as const;

/** Whether a mute is still in force at `now` (null end = until lifted). */
export function muteActive(mutedUntil: string | null, now: number = Date.now()): boolean {
  if (mutedUntil === null) return true;
  const end = Date.parse(mutedUntil);
  return Number.isFinite(end) && end > now;
}

/** The refs muted right now, so the incident list can show which titles are already quiet. */
export function mutedRefs(mutes: readonly { resourceRef: string; mutedUntil: string | null }[], now: number = Date.now()): Set<string> {
  return new Set(mutes.filter((mute) => muteActive(mute.mutedUntil, now)).map((mute) => mute.resourceRef));
}
