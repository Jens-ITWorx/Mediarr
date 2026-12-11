import type { Db } from "@mediarr/database";
import { selectedArtworkUrls } from "../routes/artwork.js";

/**
 * VI059: the backdrop of the title a media file belongs to (a movie, or the series of an episode),
 * as the same artwork proxy path the title page uses; null when the file maps to no title or the
 * title has no backdrop. Read-only.
 */
export async function backdropForFile(db: Db, fileAssetId: string): Promise<string | null> {
  const movie = await db
    .selectFrom("movie_edition_files")
    .innerJoin("movie_editions", "movie_editions.id", "movie_edition_files.edition_id")
    .select("movie_editions.movie_identity_id as identity_id")
    .where("movie_edition_files.file_asset_id", "=", fileAssetId)
    .executeTakeFirst();
  const episode = movie
    ? undefined
    : await db
        .selectFrom("episode_file_mappings")
        .innerJoin("episodes", "episodes.identity_id", "episode_file_mappings.episode_identity_id")
        .select("episodes.series_identity_id as identity_id")
        .where("episode_file_mappings.file_asset_id", "=", fileAssetId)
        .executeTakeFirst();
  const identityId = movie?.identity_id ?? episode?.identity_id;
  if (!identityId) return null;
  const selected = (await selectedArtworkUrls(db, [identityId], "backdrop")).get(identityId);
  if (selected) return selected;
  const field = await db
    .selectFrom("metadata_fields")
    .select("identity_id")
    .where("identity_id", "=", identityId)
    .where("field", "=", "backdrop")
    .executeTakeFirst();
  return field ? `/api/v1/artwork/backdrop/${identityId}` : null;
}
