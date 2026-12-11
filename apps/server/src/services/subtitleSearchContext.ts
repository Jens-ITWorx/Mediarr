import path from "node:path";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { parseRelease } from "@mediarr/release-engine";
import type { MediaContext } from "@mediarr/subtitles";

type ManualQuery = {
  mediaTitle?: string | undefined;
  season?: number | undefined;
  episode?: number | undefined;
  fileHash?: string | undefined;
};
export interface SubtitleSearchContext {
  kind: "movie" | "episode" | "unbound";
  context: MediaContext;
  query: { mediaTitle: string; season?: number; episode?: number };
}

/** Resolve identity from canonical file bindings, not a renamed filename or browser claim.
 * Ambiguous/multi-episode bindings and a changed asset path refuse search instead of guessing.
 * No file hash is returned: a caller-supplied string is not a measured media checksum.
 */
export async function resolveSubtitleSearchContext(
  db: Db,
  fileAssetId: string,
  mediaPath: string,
  manual: ManualQuery = {}
): Promise<SubtitleSearchContext | null> {
  if (!db.isTransaction) {
    const transaction = db.transaction();
    return (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute((snapshot) => resolveSubtitleSearchContext(snapshot, fileAssetId, mediaPath, manual));
  }
  if (!(await hasConsistentReadIsolation(db))) return null;
  if (mediaPath.length > 8192) return null;
  const asset = await db
    .selectFrom("file_assets")
    .select(sql<number>`case when missing_since is null then 0 else 1 end`.as("missing"))
    .where("id", "=", fileAssetId)
    .where("path", "=", mediaPath)
    .executeTakeFirst();
  if (!asset || asset.missing !== 0) return null;
  const bounded = (column: string, max: number) => {
    const bytes = isPostgresDb(db)
      ? sql<number>`octet_length(${sql.ref(column)})`
      : sql<number>`length(cast(${sql.ref(column)} as blob))`;
    return sql<
      string | null
    >`case when ${bytes} between 1 and ${max} then ${sql.ref(column)} else null end`;
  };
  const episodeBindings = await db
    .selectFrom("episode_file_mappings as mapping")
    .innerJoin("episodes as episode", "episode.identity_id", "mapping.episode_identity_id")
    .innerJoin("series", "series.identity_id", "episode.series_identity_id")
    .select([
      bounded("episode.identity_id", 36).as("id"),
      bounded("series.title", 512).as("title"),
      "episode.season_number as season",
      "episode.episode_number as episode",
    ])
    .where("mapping.file_asset_id", "=", fileAssetId)
    .unionAll(
      db
        .selectFrom("episode_representation_files as mapping")
        .innerJoin(
          "episode_representations as representation",
          "representation.id",
          "mapping.representation_id"
        )
        .innerJoin(
          "episodes as episode",
          "episode.identity_id",
          "representation.episode_identity_id"
        )
        .innerJoin("series", "series.identity_id", "episode.series_identity_id")
        .select([
          bounded("episode.identity_id", 36).as("id"),
          bounded("series.title", 512).as("title"),
          "episode.season_number as season",
          "episode.episode_number as episode",
        ])
        .where("mapping.file_asset_id", "=", fileAssetId)
    )
    .limit(17)
    .execute();
  const movieBindings = await db
    .selectFrom("movie_edition_files as mapping")
    .innerJoin("movie_editions as edition", "edition.id", "mapping.edition_id")
    .innerJoin("movies", "movies.identity_id", "edition.movie_identity_id")
    .select([bounded("movies.identity_id", 36).as("id"), bounded("movies.title", 512).as("title")])
    .where("mapping.file_asset_id", "=", fileAssetId)
    .unionAll(
      db
        .selectFrom("movie_representation_files as mapping")
        .innerJoin(
          "movie_representations as representation",
          "representation.id",
          "mapping.representation_id"
        )
        .innerJoin("movie_editions as edition", "edition.id", "representation.edition_id")
        .innerJoin("movies", "movies.identity_id", "edition.movie_identity_id")
        .select([
          bounded("movies.identity_id", 36).as("id"),
          bounded("movies.title", 512).as("title"),
        ])
        .where("mapping.file_asset_id", "=", fileAssetId)
    )
    .limit(17)
    .execute();
  if (
    episodeBindings.length > 16 ||
    movieBindings.length > 16 ||
    [...episodeBindings, ...movieBindings].some((binding) => !binding.id || !binding.title)
  )
    return null;
  const episodes = [...new Map(episodeBindings.map((binding) => [binding.id, binding])).values()];
  const movies = [...new Map(movieBindings.map((binding) => [binding.id, binding])).values()];
  if (episodes.length + movies.length > 1) return null;
  const portablePath = mediaPath.replace(/\\/g, "/");
  const releaseTitle = path.posix.basename(portablePath, path.posix.extname(portablePath));
  const releaseGroup = parseRelease(releaseTitle).releaseGroup;
  const binding = episodes[0] ?? movies[0];
  const title = binding?.title ?? manual.mediaTitle?.trim() ?? releaseTitle;
  if (!title || title.length > 512) return null;
  let season = episodes[0]?.season,
    episode = episodes[0]?.episode;
  if (!binding) {
    season = manual.season;
    episode = manual.episode;
  }
  if (
    (season == null) !== (episode == null) ||
    (season != null && (!Number.isInteger(season) || season < 0 || season > 1000)) ||
    (episode != null && (!Number.isInteger(episode) || episode < 0 || episode > 10000))
  )
    return null;
  const coordinates = season == null || episode == null ? {} : { season, episode };
  return {
    kind: episodes.length ? "episode" : movies.length ? "movie" : "unbound",
    context: { releaseTitle, releaseGroup, ...coordinates },
    query: { mediaTitle: title, ...coordinates },
  };
}
