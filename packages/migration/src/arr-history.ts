import type { HttpRequester } from "@mediarr/networking";

/**
 * ST122 (owner decision 2026-11-11): read the grab/import history of Radarr or Sonarr so it can be
 * kept as read-only "imported history" on each title. Reads only; nothing in the old app changes,
 * and the history never drives a Mediarr decision.
 */
export interface ArrHistoryRecord {
  sourceId: string;
  eventType: string;
  sourceTitle: string;
  occurredAt: string;
  quality: string | null;
  indexer: string | null;
  tmdbId: number | null;
  tvdbId: number | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
}

const PAGE_SIZE = 250;
const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
const positiveInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

export function parseArrHistoryRecord(app: "radarr" | "sonarr", raw: unknown): ArrHistoryRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = positiveInt(r.id);
  const date = text(r.date, 40);
  const eventType = text(r.eventType, 64);
  const sourceTitle = text(r.sourceTitle, 512);
  if (!id || !date || !eventType || !sourceTitle || !Number.isFinite(Date.parse(date))) return null;
  const quality = (r.quality as { quality?: { name?: unknown } } | undefined)?.quality?.name;
  const data = (r.data ?? {}) as Record<string, unknown>;
  const movie = (r.movie ?? {}) as Record<string, unknown>;
  const series = (r.series ?? {}) as Record<string, unknown>;
  const episode = (r.episode ?? {}) as Record<string, unknown>;
  return {
    sourceId: `${app}:${id}`,
    eventType,
    sourceTitle,
    occurredAt: new Date(date).toISOString(),
    quality: text(quality, 64),
    indexer: text(data.indexer, 128),
    tmdbId: app === "radarr" ? positiveInt(movie.tmdbId) : null,
    tvdbId: app === "sonarr" ? positiveInt(series.tvdbId) : null,
    seasonNumber: app === "sonarr" && typeof episode.seasonNumber === "number" ? episode.seasonNumber : null,
    episodeNumber: app === "sonarr" && typeof episode.episodeNumber === "number" ? episode.episodeNumber : null,
  };
}

/** Newest first, bounded. A page that fails stops the read; what was read so far is returned. */
export async function readArrHistory(
  http: HttpRequester,
  conn: { app: "radarr" | "sonarr"; url: string; apiKey: string },
  maxRecords = 20_000
): Promise<{ records: ArrHistoryRecord[]; complete: boolean }> {
  const base = conn.url.replace(/\/+$/, "");
  const include = conn.app === "radarr" ? "includeMovie=true" : "includeSeries=true&includeEpisode=true";
  const records: ArrHistoryRecord[] = [];
  for (let page = 1; records.length < maxRecords; page++) {
    let body: { records?: unknown[]; totalRecords?: number };
    try {
      const res = await http.request(
        `${base}/api/v3/history?page=${page}&pageSize=${PAGE_SIZE}&sortKey=date&sortDirection=descending&${include}`,
        { headers: { "x-api-key": conn.apiKey, accept: "application/json" }, maxResponseBytes: 16 * 1024 * 1024, timeoutMs: 30_000 }
      );
      body = res.json() as typeof body;
    } catch {
      return { records, complete: false };
    }
    const rows = Array.isArray(body.records) ? body.records : [];
    for (const row of rows) {
      const parsed = parseArrHistoryRecord(conn.app, row);
      if (parsed) records.push(parsed);
    }
    if (rows.length < PAGE_SIZE) return { records: records.slice(0, maxRecords), complete: true };
  }
  return { records: records.slice(0, maxRecords), complete: false };
}
