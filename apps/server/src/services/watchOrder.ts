import type { Db } from "@mediarr/database";
import { playedEpisodeIds } from "./watchState.js";

/**
 * FE011 — fill a series' backlog in watch order. A series search queues one governed
 * `acquire.search` child per missing episode; this gives the episodes right after the operator's
 * watch position (the furthest episode a media server reported played) a small job priority, so
 * the next episode to watch is searched first and the rest follow. Priority stays below 10 so it
 * never crosses a workload level; without play evidence episodes keep season/episode order.
 */
export const WATCH_ORDER_MAX_PRIORITY = 9;

export interface WatchOrderEpisode {
  id: string;
  season: number;
  episode: number;
}

/** Job priority per episode id: next-up episodes highest, the rest 0. Specials are not ranked. */
export function watchOrderPriorities(
  episodes: readonly WatchOrderEpisode[],
  played: ReadonlySet<string>
): Map<string, number> {
  const ordered = [...episodes]
    .filter((episode) => episode.season > 0)
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
  let furthest = -1;
  ordered.forEach((episode, index) => {
    if (played.has(episode.id)) furthest = index;
  });
  const out = new Map<string, number>();
  for (const episode of episodes) out.set(episode.id, 0);
  // without any watch evidence the backlog starts at the beginning
  ordered.slice(furthest + 1).forEach((episode, rank) => {
    out.set(episode.id, Math.max(0, WATCH_ORDER_MAX_PRIORITY - rank));
  });
  return out;
}

/** Priorities for one series, read from its episodes and the recorded play states. */
export async function seriesWatchOrderPriorities(db: Db, seriesId: string): Promise<Map<string, number>> {
  const episodes = await db
    .selectFrom("episodes")
    .select(["identity_id", "season_number", "episode_number"])
    .where("series_identity_id", "=", seriesId)
    .execute();
  const played = await playedEpisodeIds(
    db,
    episodes.map((row) => row.identity_id)
  );
  return watchOrderPriorities(
    episodes.map((row) => ({
      id: row.identity_id,
      season: Number(row.season_number),
      episode: Number(row.episode_number),
    })),
    played
  );
}
