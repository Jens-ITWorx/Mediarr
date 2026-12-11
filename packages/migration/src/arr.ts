import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import type { SourceApp, SourceInfo } from "./types.js";

/**
 * Live-API readers for the *Arr migration center. Reading a running instance's API is the
 * lawful, practical route (their own import tools do the same); config-file parsing is not
 * attempted. Shapes are read tolerantly and versioned via SourceInfo.
 */

export interface ArrConnection {
  app: Exclude<SourceApp, "aonarr">;
  url: string;
  apiKey: string;
}

export interface ArrSnapshot {
  source: SourceInfo;
  movies: Record<string, unknown>[];
  series: Record<string, unknown>[];
  episodesBySeriesId: Map<number, Record<string, unknown>[]>;
  artists: Record<string, unknown>[];
  /** lidarr: albums per artist id and tracks per album id (P1C) */
  albumsByArtistId: Map<number, Record<string, unknown>[]>;
  tracksByAlbumId: Map<number, Record<string, unknown>[]>;
  authors: Record<string, unknown>[];
  qualityProfiles: Record<string, unknown>[];
  /** Radarr/Sonarr: null means the endpoint could not be read; undefined is a legacy snapshot. */
  qualityDefinitions?: Record<string, unknown>[] | null;
  qualityProfilesReadFailed?: boolean;
  customFormats: Record<string, unknown>[];
  namingConfig: Record<string, unknown> | null;
  delayProfiles: Record<string, unknown>[];
  /** Radarr/Sonarr: null is an explicit endpoint capability gap; undefined is a legacy capture. */
  releaseProfiles?: Record<string, unknown>[] | null;
  tags: { id: number; label: string }[];
  rootFolders: { path: string }[];
  indexers: Record<string, unknown>[];
  downloadClients: Record<string, unknown>[];
  /** bazarr only */
  languageProfiles: Record<string, unknown>[];
  /** Connect entries (`/notification`); null when the donor has no such endpoint. */
  notifications?: Record<string, unknown>[] | null;
  /** Import list exclusions ("never add again"); null when the donor has no such endpoint. */
  listExclusions?: Record<string, unknown>[] | null;
  /** Download handling settings (`/config/downloadclient`); null when unreadable. */
  downloadClientConfig?: Record<string, unknown> | null;
  /** Auto Tagging rules (`/autotagging`); null when the donor has no such endpoint. */
  autoTagging?: Record<string, unknown>[] | null;
  /** Media management settings (`/config/mediamanagement`); null when unreadable. */
  mediaManagement?: Record<string, unknown> | null;
  /**
   * bazarr only: how many series and movies each language profile is assigned to (`null` = none).
   * `null` means the assignments could not be read, so the preview says coverage is unproven.
   */
  languageProfileUsage?: BazarrProfileUsage[] | null;
}

export interface BazarrProfileUsage {
  profileId: number | null;
  series: number;
  movies: number;
}

/** Counts Bazarr's per-item profile assignments; anything unreadable returns null, never zero. */
export function bazarrProfileUsage(
  series: unknown,
  movies: unknown
): BazarrProfileUsage[] | null {
  const rows = (value: unknown): Record<string, unknown>[] | null => {
    const list = Array.isArray(value)
      ? value
      : value && typeof value === "object" && Array.isArray((value as { data?: unknown }).data)
        ? (value as { data: unknown[] }).data
        : null;
    return list && list.every((row) => row && typeof row === "object")
      ? (list as Record<string, unknown>[])
      : null;
  };
  const seriesRows = rows(series);
  const movieRows = rows(movies);
  if (!seriesRows || !movieRows) return null;
  const usage = new Map<number | null, BazarrProfileUsage>();
  const count = (list: Record<string, unknown>[], key: "series" | "movies") => {
    for (const row of list) {
      const raw = row.profileId;
      const id = typeof raw === "number" && Number.isSafeInteger(raw) ? raw : null;
      const entry = usage.get(id) ?? { profileId: id, series: 0, movies: 0 };
      entry[key] += 1;
      usage.set(id, entry);
    }
  };
  count(seriesRows, "series");
  count(movieRows, "movies");
  return [...usage.values()].sort((a, b) => (a.profileId ?? -1) - (b.profileId ?? -1));
}

const API_PREFIX: Record<string, string> = {
  radarr: "/api/v3",
  sonarr: "/api/v3",
  lidarr: "/api/v1",
  readarr: "/api/v1",
  prowlarr: "/api/v1",
};

export async function readArrSnapshot(
  http: HttpRequester,
  conn: ArrConnection,
  repair?: { existingSeriesTvdbIds: ReadonlySet<string> }
): Promise<ArrSnapshot> {
  const base = conn.url.replace(/\/+$/, "");

  if (conn.app === "bazarr") return readBazarrSnapshot(http, conn, base);

  const prefix = API_PREFIX[conn.app]!;
  const get = async <T>(path: string, optional = true): Promise<T | null> => {
    try {
      const res = await http.request(`${base}${prefix}${path}`, {
        headers: { "x-api-key": conn.apiKey, accept: "application/json" },
      });
      return res.json() as T;
    } catch (err) {
      if (optional) return null;
      throw err;
    }
  };

  /**
   * The library itself. Only "this endpoint does not exist" (404) reads as absent: a timeout, a 5xx
   * or an answer above the body limit must fail the preview, never look like an empty library.
   */
  const LIBRARY_MAX_BYTES = 256 * 1024 * 1024;
  const getLibrary = async <T>(path: string): Promise<T | null> => {
    try {
      const res = await http.request(`${base}${prefix}${path}`, {
        headers: { "x-api-key": conn.apiKey, accept: "application/json" },
        maxResponseBytes: LIBRARY_MAX_BYTES,
      });
      return res.json() as T;
    } catch (err) {
      if (err instanceof HttpRequestError && err.statusCode === 404) return null;
      throw err;
    }
  };

  const status = await get<{ version?: string }>("/system/status", false);
  const snapshot: ArrSnapshot = {
    source: { app: conn.app, version: status?.version ?? null, location: base },
    movies: [],
    series: [],
    episodesBySeriesId: new Map(),
    artists: [],
    albumsByArtistId: new Map(),
    tracksByAlbumId: new Map(),
    authors: [],
    qualityProfiles: [],
    customFormats: [],
    namingConfig: null,
    delayProfiles: [],
    tags: [],
    rootFolders: [],
    indexers: [],
    downloadClients: [],
    languageProfiles: [],
  };

  if (!repair) {
    snapshot.tags = (await get<{ id: number; label: string }[]>("/tag")) ?? [];
    snapshot.rootFolders = (await get<{ path: string }[]>("/rootfolder")) ?? [];
    snapshot.indexers = (await get<Record<string, unknown>[]>("/indexer")) ?? [];
  }

  if (conn.app !== "prowlarr") {
    const qualityProfiles = await get<Record<string, unknown>[]>("/qualityprofile");
    snapshot.qualityProfiles = Array.isArray(qualityProfiles) ? qualityProfiles : [];
    if (conn.app === "radarr" || conn.app === "sonarr") {
      try {
        const response = await http.request(`${base}${prefix}/releaseprofile`, {
          headers: { "x-api-key": conn.apiKey, accept: "application/json" },
          maxResponseBytes: 2 * 1024 * 1024,
        });
        if (response.statusCode === 404) snapshot.releaseProfiles = null;
        else {
          if (response.statusCode < 200 || response.statusCode >= 300)
            throw new HttpRequestError("Release profile read failed", base, response.statusCode);
          const profiles = response.json();
          if (
            !Array.isArray(profiles) ||
            profiles.length > 256 ||
            profiles.some((row) => !row || typeof row !== "object" || Array.isArray(row))
          )
            throw new Error("Invalid or oversized donor release profile response");
          snapshot.releaseProfiles = profiles;
        }
      } catch (error) {
        if (error instanceof HttpRequestError && error.statusCode === 404)
          snapshot.releaseProfiles = null;
        else throw error; // A failed read can never masquerade as an empty restriction set.
      }
      snapshot.qualityProfilesReadFailed = !Array.isArray(qualityProfiles);
      const definitions = await get<Record<string, unknown>[]>("/qualitydefinition");
      snapshot.qualityDefinitions = Array.isArray(definitions) ? definitions : null;
    }
    snapshot.customFormats = (await get<Record<string, unknown>[]>("/customformat")) ?? [];
    if (!repair) {
      snapshot.namingConfig = await get<Record<string, unknown>>("/config/naming");
      snapshot.delayProfiles = (await get<Record<string, unknown>[]>("/delayprofile")) ?? [];
      snapshot.downloadClients = (await get<Record<string, unknown>[]>("/downloadclient")) ?? [];
      if (conn.app === "radarr" || conn.app === "sonarr") {
        snapshot.mediaManagement = await get<Record<string, unknown>>("/config/mediamanagement");
        snapshot.downloadClientConfig = await get<Record<string, unknown>>("/config/downloadclient");
        // Sonarr and newer Radarr: /importlistexclusion; older Radarr: /exclusions
        const exclusions = (await get<Record<string, unknown>[]>("/importlistexclusion")) ??
          (conn.app === "radarr" ? await get<Record<string, unknown>[]>("/exclusions") : null);
        snapshot.listExclusions = Array.isArray(exclusions) ? exclusions : null;
        const rules = await get<Record<string, unknown>[]>("/autotagging");
        snapshot.autoTagging = Array.isArray(rules) ? rules : null;
      }
      if (conn.app === "radarr" || conn.app === "sonarr" || conn.app === "lidarr") {
        const notifications = await get<Record<string, unknown>[]>("/notification");
        snapshot.notifications = Array.isArray(notifications) ? notifications : null;
      }
    }
  }

  if (conn.app === "radarr") {
    snapshot.movies = (await getLibrary<Record<string, unknown>[]>("/movie")) ?? [];
  } else if (conn.app === "sonarr") {
    snapshot.series = (await getLibrary<Record<string, unknown>[]>("/series")) ?? [];
    for (const s of snapshot.series) {
      if (repair?.existingSeriesTvdbIds.has(String(s.tvdbId))) continue;
      const id = Number((s as { id?: number }).id);
      if (!Number.isFinite(id)) continue;
      const episodes = await getLibrary<Record<string, unknown>[]>(`/episode?seriesId=${id}`);
      if (episodes) snapshot.episodesBySeriesId.set(id, episodes);
    }
  } else if (conn.app === "lidarr") {
    snapshot.artists = (await getLibrary<Record<string, unknown>[]>("/artist")) ?? [];
    // P1C: albums and tracks are the library — one /album and one /track call per artist
    for (const artist of snapshot.artists) {
      const id = Number((artist as { id?: number }).id);
      if (!Number.isFinite(id)) continue;
      const albums = (await getLibrary<Record<string, unknown>[]>(`/album?artistId=${id}`)) ?? [];
      snapshot.albumsByArtistId.set(id, albums);
      const tracks = (await getLibrary<Record<string, unknown>[]>(`/track?artistId=${id}`)) ?? [];
      for (const track of tracks) {
        const albumId = Number((track as { albumId?: number }).albumId);
        if (!Number.isFinite(albumId)) continue;
        const list = snapshot.tracksByAlbumId.get(albumId) ?? [];
        list.push(track);
        snapshot.tracksByAlbumId.set(albumId, list);
      }
    }
  } else if (conn.app === "readarr") {
    snapshot.authors = (await getLibrary<Record<string, unknown>[]>("/author")) ?? [];
  }

  return snapshot;
}

/** Bazarr speaks its own API (X-API-KEY header, /api prefix). Only language profiles map. */
async function readBazarrSnapshot(
  http: HttpRequester,
  conn: ArrConnection,
  base: string
): Promise<ArrSnapshot> {
  const get = async <T>(path: string): Promise<T | null> => {
    try {
      const res = await http.request(`${base}/api${path}`, {
        headers: { "x-api-key": conn.apiKey, accept: "application/json" },
      });
      return res.json() as T;
    } catch {
      return null;
    }
  };
  const status = await get<{ data?: { bazarr_version?: string } }>("/system/status");
  const profiles = await get<{ data?: Record<string, unknown>[] } | Record<string, unknown>[]>(
    "/system/languages/profiles"
  );
  const profileRows = Array.isArray(profiles) ? profiles : (profiles?.data ?? []);
  // Read-only, same host and key the operator entered. length=-1 asks Bazarr for every row.
  const languageProfileUsage = bazarrProfileUsage(
    await get<unknown>("/series?start=0&length=-1"),
    await get<unknown>("/movies?start=0&length=-1")
  );
  return {
    source: { app: "bazarr", version: status?.data?.bazarr_version ?? null, location: base },
    movies: [],
    series: [],
    episodesBySeriesId: new Map(),
    artists: [],
    albumsByArtistId: new Map(),
    tracksByAlbumId: new Map(),
    authors: [],
    qualityProfiles: [],
    customFormats: [],
    namingConfig: null,
    delayProfiles: [],
    tags: [],
    rootFolders: [],
    indexers: [],
    downloadClients: [],
    languageProfiles: profileRows,
    languageProfileUsage,
  };
}
