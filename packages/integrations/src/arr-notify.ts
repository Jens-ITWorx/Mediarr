/**
 * Sonarr/Radarr-shaped notifications. Tools built around the *arr "Connect" feature (Notifiarr, the
 * *arr webhook receivers of Home Assistant/n8n, custom scripts) read Sonarr's and Radarr's webhook
 * payload or their script environment variables. Mediarr speaks the same shapes so they keep
 * working after the switch. The facts come from `ArrNotificationSubject`, which the server resolves
 * at delivery from the message's resourceRef; nothing here reads the database or the network.
 */

/** The *arr app whose shapes a message is written in. */
export type ArrApp = "sonarr" | "radarr";

/** Sonarr/Radarr webhook event types Mediarr's notification classes map onto. */
export type ArrEventType = "Test" | "Grab" | "Download" | "ManualInteractionRequired" | "Health" | "ApplicationUpdate";

export interface ArrMovieSubject {
  id: number;
  title: string;
  year: number;
  folderPath: string;
  tmdbId: number;
  imdbId: string | null;
}

export interface ArrSeriesSubject {
  id: number;
  title: string;
  path: string;
  tvdbId: number;
  tmdbId: number;
  imdbId: string | null;
  year: number;
}

export interface ArrEpisodeSubject {
  id: number;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  airDate: string | null;
}

export interface ArrReleaseSubject {
  releaseTitle: string;
  indexer: string | null;
  size: number | null;
}

/** The media facts of one notification, resolved by the server from its resourceRef. */
export interface ArrNotificationSubject {
  instanceName: string;
  applicationUrl: string | null;
  movie?: ArrMovieSubject;
  series?: ArrSeriesSubject;
  episodes?: ArrEpisodeSubject[];
  release?: ArrReleaseSubject;
  downloadClient?: string | null;
  downloadId?: string | null;
  /** the imported file's path, for Download events */
  filePath?: string | null;
}

interface ArrMessage {
  event: string;
  title: string;
  body: string;
  occurredAt: string;
  link?: string | null;
  severity?: "info" | "warning" | "critical" | null;
  arr?: ArrNotificationSubject | null;
}

/**
 * Mediarr's notification classes in *arr terms. A grab is "Grab", an import "Download" (Sonarr's
 * name for it), a failure that needs a person "ManualInteractionRequired", an update
 * "ApplicationUpdate" and every operational problem "Health".
 */
export function arrEventType(event: string): ArrEventType {
  switch (event) {
    case "test":
      return "Test";
    case "ACQUISITION_STARTED":
      return "Grab";
    case "IMPORT_COMPLETED":
      return "Download";
    case "IMPORT_FAILED":
    case "UNPACK_FAILED":
    case "QUARANTINED":
    case "SUSPICIOUS_PAYLOAD":
    case "DOWNLOAD_RECONCILIATION_REQUIRED":
      return "ManualInteractionRequired";
    case "UPDATE_AVAILABLE":
      return "ApplicationUpdate";
    default:
      return "Health";
  }
}

/** The app a message belongs to: its subject decides; otherwise the configured app. */
export function arrAppFor(message: ArrMessage, configured: ArrApp | "auto"): ArrApp {
  if (message.arr?.movie) return "radarr";
  if (message.arr?.series) return "sonarr";
  return configured === "auto" ? "sonarr" : configured;
}

const TEST_SERIES: ArrSeriesSubject = { id: 1, title: "Test Title", path: "/tv/Test Title", tvdbId: 1234, tmdbId: 0, imdbId: null, year: 0 };
const TEST_EPISODES: ArrEpisodeSubject[] = [{ id: 123, seasonNumber: 1, episodeNumber: 1, title: "Test title", airDate: null }];
const TEST_MOVIE: ArrMovieSubject = { id: 1, title: "Test Title", year: 1970, folderPath: "/movies/Test Title (1970)", tmdbId: 0, imdbId: null };

const seriesJson = (series: ArrSeriesSubject) => ({
  id: series.id,
  title: series.title,
  titleSlug: String(series.tvdbId || series.id),
  path: series.path,
  tvdbId: series.tvdbId,
  tvMazeId: 0,
  tmdbId: series.tmdbId,
  ...(series.imdbId ? { imdbId: series.imdbId } : {}),
  type: "standard",
  year: series.year,
});

const episodesJson = (episodes: readonly ArrEpisodeSubject[], seriesId: number) =>
  episodes.map((episode) => ({
    id: episode.id,
    episodeNumber: episode.episodeNumber,
    seasonNumber: episode.seasonNumber,
    title: episode.title,
    ...(episode.airDate ? { airDate: episode.airDate.slice(0, 10), airDateUtc: episode.airDate } : {}),
    seriesId,
  }));

const movieJson = (movie: ArrMovieSubject) => ({
  id: movie.id,
  title: movie.title,
  year: movie.year,
  folderPath: movie.folderPath,
  tmdbId: movie.tmdbId,
  ...(movie.imdbId ? { imdbId: movie.imdbId } : {}),
});

const releaseJson = (release: ArrReleaseSubject | undefined, fallbackTitle: string) => ({
  releaseTitle: release?.releaseTitle ?? fallbackTitle,
  ...(release?.indexer ? { indexer: release.indexer } : {}),
  ...(release?.size != null ? { size: release.size } : {}),
});

/**
 * The Sonarr- or Radarr-shaped webhook body for one message, or null when the message has nothing
 * to say in that app (a movie grab for a Sonarr-only receiver, or a music import).
 */
export function arrWebhookPayload(message: ArrMessage, configured: ArrApp | "auto"): Record<string, unknown> | null {
  const eventType = arrEventType(message.event);
  const subject = message.arr ?? null;
  const app = arrAppFor(message, configured);
  if (configured !== "auto" && ((subject?.movie && configured !== "radarr") || (subject?.series && configured !== "sonarr")))
    return null;
  const base = {
    eventType,
    instanceName: subject?.instanceName ?? "Mediarr",
    applicationUrl: subject?.applicationUrl ?? "",
  };
  if (eventType === "Health")
    return {
      ...base,
      level: message.severity === "critical" ? "error" : "warning",
      message: message.body ? `${message.title}: ${message.body}` : message.title,
      type: message.event,
      wikiUrl: message.link ?? "",
    };
  if (eventType === "ApplicationUpdate")
    return { ...base, message: message.title, previousVersion: "", newVersion: "" };
  if (eventType === "Test")
    return app === "radarr"
      ? { ...base, movie: movieJson(TEST_MOVIE), remoteMovie: { tmdbId: 0, title: TEST_MOVIE.title, year: TEST_MOVIE.year }, release: releaseJson(undefined, "Test Release") }
      : { ...base, series: seriesJson(TEST_SERIES), episodes: episodesJson(TEST_EPISODES, TEST_SERIES.id) };
  const media =
    subject?.movie
      ? { movie: movieJson(subject.movie), remoteMovie: { tmdbId: subject.movie.tmdbId, ...(subject.movie.imdbId ? { imdbId: subject.movie.imdbId } : {}), title: subject.movie.title, year: subject.movie.year } }
      : subject?.series
        ? { series: seriesJson(subject.series), episodes: episodesJson(subject.episodes ?? [], subject.series.id) }
        : null;
  if (!media) {
    // A failure that needs a person stays worth saying without a movie or episode (music, books).
    return eventType === "ManualInteractionRequired"
      ? { ...base, eventType: "Health", level: "warning", message: `${message.title}: ${message.body}`, type: message.event, wikiUrl: message.link ?? "" }
      : null;
  }
  const download = {
    ...(subject?.downloadClient ? { downloadClient: subject.downloadClient } : {}),
    ...(subject?.downloadId ? { downloadId: subject.downloadId } : {}),
  };
  if (eventType === "Grab") return { ...base, ...media, release: releaseJson(subject?.release, message.title), ...download };
  if (eventType === "Download") {
    const relativePath = subject?.filePath ? subject.filePath.split(/[\\/]/).pop() : undefined;
    const file = subject?.filePath ? { id: 0, relativePath, path: subject.filePath } : undefined;
    return {
      ...base,
      ...media,
      ...(file ? (subject?.movie ? { movieFile: file } : { episodeFile: file }) : {}),
      isUpgrade: false,
      ...download,
    };
  }
  return { ...base, ...media, message: `${message.title}: ${message.body}`, ...download };
}

/**
 * Sonarr's/Radarr's "Custom Script" environment for one message (`sonarr_eventtype`,
 * `radarr_movie_title`, …), plus `mediarr_*` variables with Mediarr's own wording. Only strings;
 * the caller adds nothing else from its own environment except PATH.
 */
export function arrScriptEnvironment(message: ArrMessage & { resourceRef?: string | null }, configured: ArrApp | "auto"): Record<string, string> {
  const env: Record<string, string> = {
    mediarr_event: message.event,
    mediarr_title: message.title,
    mediarr_body: message.body,
    mediarr_occurred_at: message.occurredAt,
    mediarr_severity: message.severity ?? "",
    mediarr_resource_ref: message.resourceRef ?? "",
    mediarr_link: message.link ?? "",
  };
  const app = arrAppFor(message, configured);
  const eventType = arrEventType(message.event);
  const subject = message.arr ?? null;
  env[`${app}_eventtype`] = eventType;
  env[`${app}_instancename`] = subject?.instanceName ?? "Mediarr";
  env[`${app}_applicationurl`] = subject?.applicationUrl ?? "";
  if (eventType === "Health") {
    env[`${app}_health_issue_level`] = message.severity === "critical" ? "Error" : "Warning";
    env[`${app}_health_issue_message`] = message.body ? `${message.title}: ${message.body}` : message.title;
    env[`${app}_health_issue_type`] = message.event;
    env[`${app}_health_issue_wiki`] = message.link ?? "";
  }
  if (subject?.movie) {
    const movie = subject.movie;
    Object.assign(env, {
      radarr_movie_id: String(movie.id),
      radarr_movie_title: movie.title,
      radarr_movie_year: String(movie.year),
      radarr_movie_path: movie.folderPath,
      radarr_movie_tmdbid: String(movie.tmdbId),
      radarr_movie_imdbid: movie.imdbId ?? "",
    });
  }
  if (subject?.series) {
    const series = subject.series;
    const episodes = subject.episodes ?? [];
    Object.assign(env, {
      sonarr_series_id: String(series.id),
      sonarr_series_title: series.title,
      sonarr_series_path: series.path,
      sonarr_series_tvdbid: String(series.tvdbId),
      sonarr_series_tmdbid: String(series.tmdbId),
      sonarr_series_imdbid: series.imdbId ?? "",
      sonarr_series_year: String(series.year),
      sonarr_release_episodecount: String(episodes.length),
      sonarr_release_seasonnumber: String(episodes[0]?.seasonNumber ?? ""),
      sonarr_release_episodenumbers: episodes.map((episode) => episode.episodeNumber).join(","),
      sonarr_release_episodetitles: episodes.map((episode) => episode.title).join("|"),
      sonarr_release_episodeairdates: episodes.map((episode) => episode.airDate?.slice(0, 10) ?? "").join(","),
      sonarr_episodefile_seasonnumber: String(episodes[0]?.seasonNumber ?? ""),
      sonarr_episodefile_episodenumbers: episodes.map((episode) => episode.episodeNumber).join(","),
      sonarr_episodefile_episodetitles: episodes.map((episode) => episode.title).join("|"),
    });
  }
  if (subject?.release) {
    env[`${app}_release_title`] = subject.release.releaseTitle;
    env[`${app}_release_indexer`] = subject.release.indexer ?? "";
    env[`${app}_release_size`] = subject.release.size == null ? "" : String(subject.release.size);
  }
  if (subject?.downloadClient) env[`${app}_download_client`] = subject.downloadClient;
  if (subject?.downloadId) env[`${app}_download_id`] = subject.downloadId;
  if (subject?.filePath) {
    const key = subject.movie ? "radarr_moviefile" : "sonarr_episodefile";
    env[`${key}_path`] = subject.filePath;
    env[`${key}_relativepath`] = subject.filePath.split(/[\\/]/).pop() ?? "";
  }
  return env;
}
