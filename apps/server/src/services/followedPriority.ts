import type { Db } from "@mediarr/database";
import { seriesLastPlayed } from "./libraryInsights.js";
import { videoLibraryVisibilityPredicate } from "./videoLibraryFilters.js";

/**
 * FE012 — "what you follow first" for the download queue. Read-only suggestion: an active episode
 * download of a series somebody watched recently (an enabled media server reported a play), in
 * that series' newest season, is suggested ahead of back-catalogue downloads. Nothing is reordered
 * automatically; the operator applies a suggestion through the existing guarded per-job
 * "download first" route (OP028), which is refused under Observe. No play evidence = no
 * suggestion, never a guess.
 */
export const RECENT_WATCH_DAYS = 14;
const DAY = 24 * 60 * 60 * 1000;

export interface PriorityFacts {
  season: number;
  newestSeason: number;
  lastPlayedAt: string | null;
}
export type PriorityClass = "follow" | "backfill" | "unknown";

/** Pure: whether a downloading episode belongs in front of the queue. */
export function classifyFollowedPriority(facts: PriorityFacts, now: Date): PriorityClass {
  if (!facts.lastPlayedAt) return "unknown";
  const idle = now.getTime() - Date.parse(facts.lastPlayedAt);
  if (!Number.isFinite(idle) || idle < 0 || idle > RECENT_WATCH_DAYS * DAY) return "unknown";
  return facts.season >= facts.newestSeason ? "follow" : "backfill";
}

export interface FollowedPriorityRow {
  grabId: string;
  title: string;
  seriesTitle: string;
  season: number;
  episode: number;
  lastPlayedAt: string;
  downloadClientId: string;
  externalClientJobId: string;
}

export async function readFollowedPriority(db: Db, now = new Date()) {
  const grabs = await db
    .selectFrom("grabs")
    .select(["id", "release_title", "resource_ref", "download_client_id", "external_client_job_id"])
    .where("status", "in", ["sent", "downloading"])
    .where("resource_ref", "like", "episode:%")
    .where("download_client_id", "is not", null)
    .where("external_client_job_id", "is not", null)
    .orderBy("grabbed_at")
    .limit(500)
    .execute();
  const episodeIds = grabs.map((grab) => grab.resource_ref!.slice("episode:".length));
  if (!episodeIds.length) return { recentDays: RECENT_WATCH_DAYS, suggestions: [] as FollowedPriorityRow[], backfill: 0 };
  const episodes = new Map<string, { series: string; season: number; episode: number; title: string }>();
  for (let i = 0; i < episodeIds.length; i += 500) {
    const rows = await db
      .selectFrom("episodes as e")
      .innerJoin("series", "series.identity_id", "e.series_identity_id")
      .select(["e.identity_id", "e.series_identity_id", "e.season_number", "e.episode_number", "series.title"])
      .where("e.identity_id", "in", episodeIds.slice(i, i + 500))
      // conservative public projection: a privately scoped series is never suggested
      .where(videoLibraryVisibilityPredicate("series", false))
      .execute();
    for (const row of rows)
      episodes.set(row.identity_id, { series: row.series_identity_id, season: Number(row.season_number), episode: Number(row.episode_number), title: row.title });
  }
  const seriesIds = [...new Set([...episodes.values()].map((e) => e.series))];
  const newest = new Map<string, number>();
  for (let i = 0; i < seriesIds.length; i += 500) {
    const rows = await db
      .selectFrom("episodes")
      .select(["series_identity_id"])
      .select((eb) => eb.fn.max("season_number").as("newest"))
      .where("series_identity_id", "in", seriesIds.slice(i, i + 500))
      .where("season_number", ">", 0)
      .groupBy("series_identity_id")
      .execute();
    for (const row of rows) newest.set(row.series_identity_id, Number(row.newest));
  }
  const plays = new Map((await seriesLastPlayed(db)).map((row) => [row.seriesId, row.lastPlayedAt]));
  const suggestions: FollowedPriorityRow[] = [];
  let backfill = 0;
  for (const grab of grabs) {
    const episode = episodes.get(grab.resource_ref!.slice("episode:".length));
    if (!episode || episode.season <= 0) continue;
    const lastPlayedAt = plays.get(episode.series) ?? null;
    const verdict = classifyFollowedPriority(
      { season: episode.season, newestSeason: newest.get(episode.series) ?? episode.season, lastPlayedAt },
      now
    );
    if (verdict === "backfill") backfill++;
    if (verdict !== "follow") continue;
    suggestions.push({
      grabId: grab.id,
      title: grab.release_title,
      seriesTitle: episode.title,
      season: episode.season,
      episode: episode.episode,
      lastPlayedAt: lastPlayedAt!,
      downloadClientId: grab.download_client_id!,
      externalClientJobId: grab.external_client_job_id!,
    });
  }
  suggestions.sort((a, b) => b.lastPlayedAt.localeCompare(a.lastPlayedAt) || a.season - b.season || a.episode - b.episode);
  return { recentDays: RECENT_WATCH_DAYS, suggestions: suggestions.slice(0, 50), backfill };
}
