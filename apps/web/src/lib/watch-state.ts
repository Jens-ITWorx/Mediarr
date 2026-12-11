/**
 * FE001 — watch state from the media server's recorded play state. The server omits the fields
 * when no enabled media server reported the item, so `undefined` means unknown, never unwatched.
 */
export type WatchState = "watched" | "partial" | "unwatched";

export interface WatchBadge {
  state: Exclude<WatchState, "unwatched">;
  /** 0..1 for a partly watched series; 1 when watched */
  progress: number;
  watched: number | null;
  total: number | null;
}

export function watchBadge(row: {
  watchState?: WatchState | undefined;
  watchedEpisodeCount?: number | undefined;
  episodeFileCount?: number | undefined;
}): WatchBadge | null {
  if (row.watchState !== "watched" && row.watchState !== "partial") return null;
  const watched = typeof row.watchedEpisodeCount === "number" ? row.watchedEpisodeCount : null;
  const total =
    typeof row.episodeFileCount === "number" && row.episodeFileCount > 0
      ? row.episodeFileCount
      : null;
  if (row.watchState === "watched") return { state: "watched", progress: 1, watched, total };
  const progress =
    watched !== null && total !== null ? Math.min(1, Math.max(0, watched / total)) : 0.5;
  return { state: "partial", progress, watched, total };
}

/**
 * VI035: the "last watched" moment the media server reported, or null when there is none, it is
 * not a date, or it lies in the future (a wrong server clock is not shown as history).
 */
export function lastWatchedAt(value: unknown, now = Date.now()): string | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  if (Number.isNaN(at) || at > now + 5 * 60_000) return null;
  return value;
}
