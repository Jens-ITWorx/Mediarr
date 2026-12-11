import type { Db } from "@mediarr/database";
export async function availableMemberIds(
  db: Db,
  members: { resourceRef: string }[]
): Promise<Set<string>> {
  const movieIds = members
    .filter((member) => member.resourceRef.startsWith("movie:"))
    .map((member) => member.resourceRef.slice("movie:".length));
  const seriesIds = members
    .filter((member) => member.resourceRef.startsWith("series:"))
    .map((member) => member.resourceRef.slice("series:".length));
  const [movies, movieRepresentations, series] = await Promise.all([
    movieIds.length
      ? db
          .selectFrom("movie_editions")
          .innerJoin("movie_edition_files", "movie_edition_files.edition_id", "movie_editions.id")
          .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
          .select("movie_editions.movie_identity_id as identity_id")
          .where("movie_editions.movie_identity_id", "in", movieIds)
          .where("file_assets.missing_since", "is", null)
          .execute()
      : Promise.resolve([] as { identity_id: string }[]),
    movieIds.length
      ? db
          .selectFrom("movie_editions")
          .innerJoin(
            "movie_representations",
            "movie_representations.edition_id",
            "movie_editions.id"
          )
          .innerJoin(
            "movie_representation_files",
            "movie_representation_files.representation_id",
            "movie_representations.id"
          )
          .innerJoin("file_assets", "file_assets.id", "movie_representation_files.file_asset_id")
          .select("movie_editions.movie_identity_id as identity_id")
          .where("movie_editions.movie_identity_id", "in", movieIds)
          .where("file_assets.missing_since", "is", null)
          .execute()
      : Promise.resolve([] as { identity_id: string }[]),
    seriesIds.length
      ? db
          .selectFrom("episodes")
          .select(["series_identity_id", "identity_id"])
          .where("series_identity_id", "in", seriesIds)
          .execute()
      : Promise.resolve([] as { series_identity_id: string; identity_id: string }[]),
  ]);
  const movieIdsWithFiles = [...movies, ...movieRepresentations].map((row) => row.identity_id);
  if (series.length === 0) return new Set(movieIdsWithFiles);
  const [liveEpisodes, liveEpisodeRepresentations] = await Promise.all([
    db
      .selectFrom("episode_file_mappings")
      .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
      .select("episode_file_mappings.episode_identity_id")
      .where(
        "episode_file_mappings.episode_identity_id",
        "in",
        series.map((row) => row.identity_id)
      )
      .where("file_assets.missing_since", "is", null)
      .execute(),
    db
      .selectFrom("episode_representations")
      .innerJoin(
        "episode_representation_files",
        "episode_representation_files.representation_id",
        "episode_representations.id"
      )
      .innerJoin("file_assets", "file_assets.id", "episode_representation_files.file_asset_id")
      .select("episode_representations.episode_identity_id")
      .where(
        "episode_representations.episode_identity_id",
        "in",
        series.map((row) => row.identity_id)
      )
      .where("file_assets.missing_since", "is", null)
      .execute(),
  ]);
  const live = new Set(
    [...liveEpisodes, ...liveEpisodeRepresentations].map((row) => row.episode_identity_id)
  );
  const bySeries = new Map<string, { identity_id: string }[]>();
  for (const row of series)
    bySeries.set(row.series_identity_id, [...(bySeries.get(row.series_identity_id) ?? []), row]);
  const completeSeries = seriesIds.filter((seriesId) => {
    const episodes = bySeries.get(seriesId) ?? [];
    return episodes.length > 0 && episodes.every((episode) => live.has(episode.identity_id));
  });
  return new Set([...movieIdsWithFiles, ...completeSeries]);
}
