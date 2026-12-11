import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";

/**
 * Watch state for library presentation (FE001/FE002), read from the media-server play states
 * TODO 334 already records. Presentation only: it never feeds a retention or deletion decision.
 *
 * The same rule as `mediaServerPlayed` applies: evidence counts only from an enabled server and
 * only for the bytes it was read for (same size and mtime). No evidence is "unknown", never
 * "unwatched". FE092: a linked Trakt account's watch history counts as played evidence for the title
 * (movie or episode identity) itself; it is presentation too and never feeds retention.
 */
export type MovieWatchState = "watched" | "unwatched";
export type SeriesWatchState = "watched" | "partial" | "unwatched";
export type WatchFilter = "watched" | "partial" | "unwatched";

const evidenceFor = (fileAlias: string, playedOnly: boolean) => sql<boolean>`exists (
  select 1 from media_server_play_states ws
  inner join integrations wi on wi.id = ws.integration_id
  where ws.file_asset_id = ${sql.ref(`${fileAlias}.id`)}
    and wi.enabled = 1
    and ws.file_size_bytes = ${sql.ref(`${fileAlias}.size_bytes`)}
    and (ws.file_mtime = ${sql.ref(`${fileAlias}.mtime`)}
      or (ws.file_mtime is null and ${sql.ref(`${fileAlias}.mtime`)} is null))
    ${playedOnly ? sql`and ws.played = 1` : sql``}
)`;

/** FE092: Trakt reported this movie or episode identity watched. */
const traktWatched = (identityRef: string) =>
  sql<boolean>`exists (select 1 from trakt_watched tw where tw.identity_id = ${sql.ref(identityRef)})`;

/** FE095 explicit household import is presentation only, never retention evidence. */
const diaryWatched = (identityRef: string) =>
  sql<boolean>`exists (select 1 from movie_diary_imports md where md.movie_id = ${sql.ref(identityRef)})`;

/** A present movie file of `movies.identity_id` with (played) evidence. */
const movieFileWith = (playedOnly: boolean) => sql<boolean>`(${diaryWatched("movies.identity_id")} or exists (
  select 1 from movie_editions wme
  inner join movie_edition_files wmf on wmf.edition_id = wme.id
  inner join file_assets wfa on wfa.id = wmf.file_asset_id
  where wme.movie_identity_id = movies.identity_id
    and wfa.missing_since is null
    and (${evidenceFor("wfa", playedOnly)} or ${traktWatched("movies.identity_id")})
))`;

type EpisodeCount = "files" | "evidenced" | "played";
/** Distinct episodes of `series.identity_id` with a present file (and evidence / played evidence). */
const episodeCount = (kind: EpisodeCount) => sql<number>`(
  select count(distinct wep.identity_id) from episodes wep
  inner join episode_file_mappings wem on wem.episode_identity_id = wep.identity_id
  inner join file_assets wfa on wfa.id = wem.file_asset_id
  where wep.series_identity_id = series.identity_id
    and wfa.missing_since is null
    ${kind === "files" ? sql`` : sql`and (${evidenceFor("wfa", kind === "played")} or ${traktWatched("wep.identity_id")})`}
)`;

/**
 * AU-A02: the three per-series episode counts the watch filters compare, as columns, so a list can
 * count unwatched, partial and watched series in one pass instead of three.
 */
export function seriesWatchCountColumns() {
  return { played: episodeCount("played"), files: episodeCount("files"), evidenced: episodeCount("evidenced") };
}

/** SQL predicate on `movies` for a watch filter; `partial` never matches (no resume position is stored). */
export function movieWatchPredicate(filter: WatchFilter) {
  if (filter === "watched") return movieFileWith(true);
  if (filter === "unwatched") return sql<boolean>`(${movieFileWith(false)} and not ${movieFileWith(true)})`;
  return sql<boolean>`1 = 0`;
}

/** SQL predicate on `series` for a watch filter. */
export function seriesWatchPredicate(filter: WatchFilter) {
  const played = episodeCount("played");
  if (filter === "watched") return sql<boolean>`(${played} > 0 and ${played} = ${episodeCount("files")})`;
  if (filter === "partial") return sql<boolean>`(${played} > 0 and ${played} < ${episodeCount("files")})`;
  return sql<boolean>`(${episodeCount("evidenced")} > 0 and ${played} = 0)`;
}

/** Watch state per movie id; a movie without evidence is absent from the map. */
export async function movieWatchStates(
  db: Db,
  ids: string[]
): Promise<Map<string, MovieWatchState>> {
  const out = new Map<string, MovieWatchState>();
  if (ids.length === 0) return out;
  const rows = await db
    .selectFrom("movies")
    .select([
      "identity_id",
      movieFileWith(false).as("evidenced"),
      movieFileWith(true).as("played"),
    ])
    .where("identity_id", "in", ids)
    .execute();
  for (const row of rows) {
    if (truthy(row.played)) out.set(row.identity_id, "watched");
    else if (truthy(row.evidenced)) out.set(row.identity_id, "unwatched");
  }
  return out;
}

export interface SeriesWatch {
  watchState: SeriesWatchState;
  watchedEpisodeCount: number;
  /** episodes with a present file: the denominator of the progress */
  episodeWithFileCount: number;
}

/** Watch progress per series id; a series without any evidence is absent from the map. */
export async function seriesWatchStates(
  db: Db,
  ids: string[]
): Promise<Map<string, SeriesWatch>> {
  const out = new Map<string, SeriesWatch>();
  if (ids.length === 0) return out;
  const rows = await db
    .selectFrom("series")
    .select([
      "identity_id",
      episodeCount("files").as("files"),
      episodeCount("evidenced").as("evidenced"),
      episodeCount("played").as("played"),
    ])
    .where("identity_id", "in", ids)
    .execute();
  for (const row of rows) {
    const files = Number(row.files);
    const played = Number(row.played);
    if (Number(row.evidenced) === 0) continue;
    out.set(row.identity_id, {
      watchState: played === 0 ? "unwatched" : played >= files ? "watched" : "partial",
      watchedEpisodeCount: played,
      episodeWithFileCount: files,
    });
  }
  return out;
}

/** Episodes (of the given ids) with a present file a media server reported played. */
export async function playedEpisodeIds(db: Db, episodeIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let index = 0; index < episodeIds.length; index += 500) {
    const rows = await db
      .selectFrom("episodes as wep")
      .innerJoin("episode_file_mappings as wem", "wem.episode_identity_id", "wep.identity_id")
      .innerJoin("file_assets as wfa", "wfa.id", "wem.file_asset_id")
      .select("wep.identity_id")
      .where("wep.identity_id", "in", episodeIds.slice(index, index + 500))
      .where("wfa.missing_since", "is", null)
      .where(sql<boolean>`(${evidenceFor("wfa", true)} or ${traktWatched("wep.identity_id")})`)
      .execute();
    for (const row of rows) out.add(row.identity_id);
  }
  return out;
}

/** List/detail fields for a series' watch progress; absent when no media server reported any. */
export function seriesWatchFields(
  watch: SeriesWatch | undefined
): { watchState?: SeriesWatchState; watchedEpisodeCount?: number } {
  return watch
    ? { watchState: watch.watchState, watchedEpisodeCount: watch.watchedEpisodeCount }
    : {};
}

function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "t";
}

/**
 * VI035: the latest moment a media server reported any of these present files played, under the
 * same evidence rule as the watch state. null when no server reports a date (the hero then shows
 * no line); a play count is not recorded, so none is ever claimed.
 */
export async function lastPlayedAt(db: Db, fileAssetIds: string[]): Promise<string | null> {
  let latest: string | null = null;
  for (let index = 0; index < fileAssetIds.length; index += 500) {
    const row = await db
      .selectFrom("file_assets as wfa")
      .innerJoin("media_server_play_states as ws", "ws.file_asset_id", "wfa.id")
      .innerJoin("integrations as wi", "wi.id", "ws.integration_id")
      .select((eb) => eb.fn.max("ws.last_played_at").as("at"))
      .where("wfa.id", "in", fileAssetIds.slice(index, index + 500))
      .where("wfa.missing_since", "is", null)
      .where("wi.enabled", "=", 1)
      .where("ws.played", "=", 1)
      .where(
        sql<boolean>`ws.file_size_bytes = wfa.size_bytes and (ws.file_mtime = wfa.mtime or (ws.file_mtime is null and wfa.mtime is null))`
      )
      .executeTakeFirst();
    const at = typeof row?.at === "string" && !Number.isNaN(Date.parse(row.at)) ? row.at : null;
    if (at && (!latest || Date.parse(at) > Date.parse(latest))) latest = at;
  }
  return latest;
}
