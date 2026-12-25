import type { HttpRequester } from "@mediarr/networking";
import type { ArrConnection } from "./arr.js";
import type { SourceInfo } from "./types.js";

export type ShadowDonorApp = "radarr" | "sonarr";
type ShadowSourceInfo = SourceInfo & { app: ShadowDonorApp };

export interface DonorGrabEvent {
  id: string;
  source: ShadowSourceInfo;
  app: ShadowDonorApp;
  occurredAt: string;
  sourceTitle: string;
  indexer: string | null;
  releaseGroup: string | null;
  quality: string | null;
  provider: "tmdb" | "tvdb";
  externalId: string | null;
  itemTitle: string | null;
  season: number | null;
  episode: number | null;
}

interface HistoryPage {
  records?: Record<string, unknown>[];
}

/**
 * Read-only, bounded Servarr history used by Shadow comparison.
 * The API key is request-only and never returned. Only minimum identity/release evidence is projected.
 */
export async function readArrGrabHistory(
  http: HttpRequester,
  conn: ArrConnection,
  requestedLimit = 20
): Promise<DonorGrabEvent[]> {
  if (conn.app !== "radarr" && conn.app !== "sonarr") {
    throw new Error(`shadow decision comparison supports radarr and sonarr, not ${conn.app}`);
  }
  const app: ShadowDonorApp = conn.app;
  const base = conn.url.replace(/\/+$/, "");
  const prefix = "/api/v3";
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(50, Math.trunc(requestedLimit))) : 20;
  const get = async <T>(route: string): Promise<T> => {
    const response = await http.request(`${base}${prefix}${route}`, {
      headers: { "x-api-key": conn.apiKey, accept: "application/json" },
    });
    return response.json() as T;
  };

  const [status, page] = await Promise.all([
    get<{ version?: unknown }>("/system/status"),
    // Both v3 APIs take a numeric history filter, but serialize the response as "grabbed".
    get<HistoryPage>(
      `/history?page=1&pageSize=${limit}&sortKey=date&sortDirection=descending&eventType=1`
    ),
  ]);
  const source: ShadowSourceInfo = {
    app,
    version: text(status.version),
    location: base,
  };
  if (!Array.isArray(page?.records) || page.records.some((row) =>
    !isRecord(row) || (row.eventType !== "grabbed" && row.eventType !== 1)
  )) {
    throw new Error("Invalid grab history response from " + app);
  }
  const records = page.records.slice(0, limit);
  if (!records.length) return [];

  if (app === "radarr") {
    const movies = await get<Record<string, unknown>[]>("/movie");
    const byId = new Map<number, { tmdbId: string | null; title: string | null }>();
    for (const movie of Array.isArray(movies) ? movies : []) {
      const id = finiteNumber(movie.id);
      if (id == null) continue;
      byId.set(id, {
        tmdbId: finiteNumber(movie.tmdbId)?.toString() ?? null,
        title: text(movie.title),
      });
    }
    return records.map((record, index) => {
      const movie = byId.get(finiteNumber(record.movieId) ?? -1);
      return projectEvent(record, index, source, app, {
        provider: "tmdb",
        externalId: movie?.tmdbId ?? null,
        itemTitle: movie?.title ?? null,
        season: null,
        episode: null,
      });
    });
  }

  const seriesRows = await get<Record<string, unknown>[]>("/series");
  const seriesById = new Map<number, { tvdbId: string | null; title: string | null }>();
  for (const series of Array.isArray(seriesRows) ? seriesRows : []) {
    const id = finiteNumber(series.id);
    if (id == null) continue;
    seriesById.set(id, {
      tvdbId: finiteNumber(series.tvdbId)?.toString() ?? null,
      title: text(series.title),
    });
  }

  const episodeById = new Map<
    number,
    { seriesId: number | null; season: number | null; episode: number | null }
  >();
  const episodeIds = [
    ...new Set(records.map((row) => finiteNumber(row.episodeId)).filter(isNumber)),
  ];
  for (const episodeId of episodeIds) {
    try {
      const episode = await get<Record<string, unknown>>(`/episode/${episodeId}`);
      episodeById.set(episodeId, {
        seriesId: finiteNumber(episode.seriesId),
        season: finiteNumber(episode.seasonNumber),
        episode: finiteNumber(episode.episodeNumber),
      });
    } catch {
      episodeById.set(episodeId, { seriesId: null, season: null, episode: null });
    }
  }

  return records.map((record, index) => {
    const episode = episodeById.get(finiteNumber(record.episodeId) ?? -1);
    const series = episode?.seriesId != null ? seriesById.get(episode.seriesId) : undefined;
    return projectEvent(record, index, source, app, {
      provider: "tvdb",
      externalId: series?.tvdbId ?? null,
      itemTitle: series?.title ?? null,
      season: episode?.season ?? null,
      episode: episode?.episode ?? null,
    });
  });
}

function projectEvent(
  record: Record<string, unknown>,
  index: number,
  source: ShadowSourceInfo,
  app: ShadowDonorApp,
  identity: Pick<DonorGrabEvent, "provider" | "externalId" | "itemTitle" | "season" | "episode">
): DonorGrabEvent {
  const data = isRecord(record.data) ? record.data : {};
  return {
    id: String(record.id ?? `${app}-${index}`),
    source,
    app,
    occurredAt: iso(record.date) ?? new Date(0).toISOString(),
    sourceTitle: boundedText(record.sourceTitle, 500) ?? "unknown release",
    indexer: boundedText(data.indexer ?? data.indexerName, 160),
    releaseGroup: boundedText(data.releaseGroup, 160),
    quality: qualityName(record.quality),
    ...identity,
  };
}

function qualityName(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const quality = isRecord(value.quality) ? value.quality : value;
  return boundedText(quality.name, 120);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
function boundedText(value: unknown, limit: number): string | null {
  const valueText = text(value);
  return valueText ? valueText.slice(0, limit) : null;
}
function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function isNumber(value: number | null): value is number {
  return value !== null;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function iso(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const time = Date.parse(raw);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
