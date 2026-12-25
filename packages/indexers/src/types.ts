/** Normalized indexer contract: protocols and definitions both produce these shapes. */

export interface IndexerCapabilities {
  /** search modes the indexer supports with their accepted parameters */
  search: SearchModeCaps;
  tvSearch: SearchModeCaps;
  movieSearch: SearchModeCaps;
  musicSearch: SearchModeCaps;
  bookSearch: SearchModeCaps;
  /** Torznab/Newznab category ids the indexer serves */
  categories: number[];
}

export interface SearchModeCaps {
  available: boolean;
  /** supported params, e.g. ["q","imdbid","season","ep"] */
  params: string[];
}

export const EMPTY_MODE: SearchModeCaps = { available: false, params: [] };

export interface IndexerQuery {
  /** which *znab function to hit */
  mode: "search" | "tvsearch" | "movie" | "music" | "book";
  /** raw query text (may be empty for ID-only queries) */
  q?: string;
  imdbid?: string;
  tmdbid?: string;
  tvdbid?: string;
  season?: number;
  ep?: number;
  categories?: number[];
  offset?: number;
  limit?: number;
  /** Raw comic issue identifier ("66", "1.5", "Annual 1"); only issue-aware sources use it. */
  issue?: string;
}

export interface RawRelease {
  /** Declared transport from indexer configuration/definition; absent legacy feed JSON is unknown. */
  protocol?: "torrent" | "usenet" | "direct" | "unknown";
  indexerId: string;
  indexerName: string;
  title: string;
  guid: string;
  downloadUrl: string | null;
  magnetUrl: string | null;
  infohash: string | null;
  sizeBytes: number | null;
  publishDate: string | null;
  seeders: number | null;
  leechers: number | null;
  categories: number[];
  /** indexer-specific flags (freeleech etc.) */
  flags: string[];
  /** Bounded, allowlisted Torznab/Newznab scalar attributes; arbitrary provider fields are omitted. */
  attributes?: Record<string, string[]>;
}

/** "direct": a web page Mediarr's own built-in downloader fetches (e.g. GetComics). */
export type ReleaseProtocol = "torrent" | "usenet" | "direct" | "unknown";

/** Never infer transport from a magnet, hash, seed count, URL, or persisted legacy shape. */
export function releaseProtocol(release: RawRelease): ReleaseProtocol {
  return release.protocol === "torrent" || release.protocol === "usenet" || release.protocol === "direct"
    ? release.protocol
    : "unknown";
}

export interface IndexerError {
  kind: "auth" | "rate_limited" | "malformed" | "network" | "http";
  message: string;
  statusCode?: number;
  retryAfterSeconds?: number;
}

export class IndexerRequestError extends Error {
  constructor(readonly detail: IndexerError) {
    super(detail.message);
    this.name = "IndexerRequestError";
  }
}

/** What a release link turned out to be at grab time. */
export type ResolvedDownload = { content: Uint8Array } | { magnetUrl: string } | { rejected: string };

export interface IndexerClient {
  fetchCapabilities(signal?: AbortSignal): Promise<IndexerCapabilities>;
  search(query: IndexerQuery, signal?: AbortSignal): Promise<RawRelease[]>;
  /**
   * Opens one release link the way this site needs it: with the login session, or through the
   * release's own page. Absent when a plain request to the link is enough.
   */
  resolveDownload?(url: string, signal?: AbortSignal): Promise<ResolvedDownload>;
}
