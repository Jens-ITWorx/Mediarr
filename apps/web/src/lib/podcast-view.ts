/**
 * Small readings for the podcast page, from data it already loads: whether a feed is private and
 * how to show its address without the secret (OM084), the show's rhythm (OM089), duration bars
 * (VI057), episodes new since the last visit (VI056) and links inside show notes (OM081).
 */

const SECRET_PARAM = /^(token|key|apikey|api_key|auth|secret|sig|signature|password|pass|access_token|uid|user|guid)$/i;
const SECRET_SEGMENT = /^[A-Za-z0-9_-]{24,}$/;

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

export function isPrivateFeed(feedUrl: string, feedAuthStored: boolean): boolean {
  if (feedAuthStored) return true;
  const url = parse(feedUrl);
  if (!url) return false;
  if (url.username || url.password) return true;
  if ([...url.searchParams.keys()].some((key) => SECRET_PARAM.test(key))) return true;
  return url.pathname.split("/").some((segment) => SECRET_SEGMENT.test(segment) && /\d/.test(segment));
}

/** The feed address with sign-in details, query values and token-like path parts hidden. */
export function maskFeedUrl(feedUrl: string): string {
  const url = parse(feedUrl);
  if (!url) return feedUrl;
  const path = url.pathname
    .split("/")
    .map((segment) => (SECRET_SEGMENT.test(segment) && /\d/.test(segment) ? "•••" : segment))
    .join("/");
  const query = [...url.searchParams.keys()].map((key) => `${key}=•••`).join("&");
  return `${url.protocol}//${url.host}${path}${query ? `?${query}` : ""}`;
}

/**
 * OM089: the weekday most episodes come out on (when at least half of them do) and the average
 * length in minutes, from at least three episodes.
 */
export function showRhythm(
  episodes: readonly { publishedAt: string | null; durationSeconds: number | null }[]
): { weekday: number | null; averageMinutes: number | null } {
  const days = episodes
    .map((episode) => (episode.publishedAt ? new Date(episode.publishedAt) : null))
    .filter((date): date is Date => date !== null && Number.isFinite(date.getTime()))
    .map((date) => date.getDay());
  let weekday: number | null = null;
  if (days.length >= 3) {
    const counts = new Map<number, number>();
    for (const day of days) counts.set(day, (counts.get(day) ?? 0) + 1);
    const [best, count] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]!;
    if (count / days.length >= 0.5) weekday = best;
  }
  const durations = episodes
    .map((episode) => episode.durationSeconds)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
  const averageMinutes =
    durations.length >= 3 ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length / 60) : null;
  return { weekday, averageMinutes };
}

/** VI057: an episode's length as a share of the longest one on the page, 0..1; null when unknown. */
export function durationShare(seconds: number | null | undefined, longest: number): number | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0 || longest <= 0) return null;
  return Math.min(1, seconds / longest);
}

/** VI056: published after the previous visit; nothing is new on a first visit. */
export function newSinceVisit(publishedAt: string | null, previousVisit: number | null): boolean {
  if (previousVisit === null || !publishedAt) return false;
  const at = Date.parse(publishedAt);
  return Number.isFinite(at) && at > previousVisit;
}

/** OM081: show notes as text with web links split out, so only http(s) addresses become links. */
export function linkParts(text: string): { text: string; href: string | null }[] {
  const parts: { text: string; href: string | null }[] = [];
  const pattern = /https?:\/\/[^\s<>"')\]]+/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    const raw = match[0].replace(/[.,;:!?]+$/, "");
    if (start > last) parts.push({ text: text.slice(last, start), href: null });
    parts.push({ text: raw, href: raw });
    last = start + raw.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), href: null });
  return parts;
}
