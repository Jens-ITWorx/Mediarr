/** OM117 — split a creator's media into videos, shorts and livestreams. */
export type CreatorKindFilter = "all" | "videos" | "shorts" | "livestreams";
export const CREATOR_KIND_FILTERS: readonly CreatorKindFilter[] = ["all", "videos", "shorts", "livestreams"];

export function creatorKindGroup(media: {
  content_kind: string;
  live_status?: string | null;
}): Exclude<CreatorKindFilter, "all"> {
  if (media.content_kind === "short") return "shorts";
  if (
    media.content_kind === "livestream" ||
    media.live_status === "is_live" ||
    media.live_status === "is_upcoming" ||
    media.live_status === "was_live"
  )
    return "livestreams";
  return "videos";
}

export function creatorKindCounts(
  media: readonly { content_kind: string; live_status?: string | null }[]
): Record<CreatorKindFilter, number> {
  const counts: Record<CreatorKindFilter, number> = { all: media.length, videos: 0, shorts: 0, livestreams: 0 };
  for (const item of media) counts[creatorKindGroup(item)] += 1;
  return counts;
}

export function matchesCreatorKind(
  media: { content_kind: string; live_status?: string | null },
  filter: CreatorKindFilter
): boolean {
  return filter === "all" || creatorKindGroup(media) === filter;
}
