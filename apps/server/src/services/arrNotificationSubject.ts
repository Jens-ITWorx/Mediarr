import type { Db } from "@mediarr/database";
import type { ArrNotificationSubject } from "@mediarr/integrations";
import { numericIdFor, providerRefFor } from "./compat.js";

const num = (value: string | null): number => {
  const parsed = value ? Number(value) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
};
const directoryOf = (filePath: string) => filePath.replace(/[\\/][^\\/]*$/, "");

/**
 * The Sonarr/Radarr facts of one notification: the movie or the episode
 * and its series behind the message's resourceRef, with the ids the compat API hands to Seerr, plus
 * the grab that most recently preceded the event (release, indexer, download client). Read only. A
 * ref that is not a movie or episode (music, books, an incident) yields only the instance facts.
 */
export async function arrNotificationSubject(
  db: Db,
  message: { resourceRef?: string | null; occurredAt: string },
  applicationUrl: string | null
): Promise<ArrNotificationSubject> {
  const subject: ArrNotificationSubject = { instanceName: "Mediarr", applicationUrl };
  const ref = message.resourceRef ?? "";
  if (ref.startsWith("movie:")) {
    const identityId = ref.slice("movie:".length);
    const movie = await db
      .selectFrom("movies")
      .select(["identity_id", "title", "year"])
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (!movie) return subject;
    const file = await db
      .selectFrom("movie_editions as me")
      .innerJoin("movie_edition_files as mf", "mf.edition_id", "me.id")
      .innerJoin("file_assets as fa", "fa.id", "mf.file_asset_id")
      .select("fa.path")
      .where("me.movie_identity_id", "=", identityId)
      .where("fa.missing_since", "is", null)
      .orderBy("fa.discovered_at", "desc")
      .executeTakeFirst();
    subject.movie = {
      id: await numericIdFor(db, ref),
      title: movie.title,
      year: movie.year ?? 0,
      folderPath: file ? directoryOf(file.path) : "",
      tmdbId: num(await providerRefFor(db, identityId, "tmdb", "movie")),
      imdbId:
        (await providerRefFor(db, identityId, "imdb", "movie")) ??
        (await providerRefFor(db, identityId, "tmdb", "imdb")),
    };
    subject.filePath = file?.path ?? null;
  } else if (ref.startsWith("episode:")) {
    const identityId = ref.slice("episode:".length);
    const episode = await db
      .selectFrom("episodes")
      .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
      .select([
        "episodes.identity_id",
        "episodes.season_number",
        "episodes.episode_number",
        "episodes.title as episode_title",
        "episodes.air_date",
        "series.identity_id as series_id",
        "series.title as series_title",
        "series.year",
      ])
      .where("episodes.identity_id", "=", identityId)
      .executeTakeFirst();
    if (!episode) return subject;
    const file = await db
      .selectFrom("episode_file_mappings as em")
      .innerJoin("file_assets as fa", "fa.id", "em.file_asset_id")
      .select("fa.path")
      .where("em.episode_identity_id", "=", identityId)
      .where("fa.missing_since", "is", null)
      .orderBy("fa.discovered_at", "desc")
      .executeTakeFirst();
    const seriesFolder = file ? directoryOf(directoryOf(file.path)) : "";
    subject.series = {
      id: await numericIdFor(db, `series:${episode.series_id}`),
      title: episode.series_title,
      path: seriesFolder,
      tvdbId: num(await providerRefFor(db, episode.series_id, "tvdb", "series")),
      tmdbId: num(await providerRefFor(db, episode.series_id, "tmdb", "series")),
      imdbId:
        (await providerRefFor(db, episode.series_id, "imdb", "series")) ??
        (await providerRefFor(db, episode.series_id, "tmdb", "imdb")),
      year: episode.year ?? 0,
    };
    subject.episodes = [
      {
        id: await numericIdFor(db, ref),
        seasonNumber: episode.season_number,
        episodeNumber: episode.episode_number,
        title: episode.episode_title ?? `Episode ${episode.episode_number}`,
        airDate: episode.air_date,
      },
    ];
    subject.filePath = file?.path ?? null;
  } else return subject;

  const grab = await db
    .selectFrom("grabs")
    .leftJoin("indexers", "indexers.id", "grabs.indexer_id")
    .leftJoin("download_clients", "download_clients.id", "grabs.download_client_id")
    .select([
      "grabs.release_title",
      "grabs.external_client_job_id",
      "indexers.name as indexer_name",
      "download_clients.name as client_name",
    ])
    .where("grabs.resource_ref", "=", ref)
    .where("grabs.grabbed_at", "<=", message.occurredAt)
    .orderBy("grabs.grabbed_at", "desc")
    .executeTakeFirst();
  if (grab) {
    subject.release = { releaseTitle: grab.release_title, indexer: grab.indexer_name ?? null, size: null };
    subject.downloadClient = grab.client_name ?? null;
    subject.downloadId = grab.external_client_job_id ?? null;
  }
  return subject;
}
