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
}

export interface RawRelease {
  /** Declared transport from indexer configuration/definition; absent legacy feed JSON is unknown. */
  protocol?: "torrent" | "usenet" | "unknown";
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

export type ReleaseProtocol = "torrent" | "usenet" | "unknown";

/** Never infer transport from a magnet, hash, seed count, URL, or persisted legacy shape. */
export function releaseProtocol(release: RawRelease): ReleaseProtocol {
  return release.protocol === "torrent" || release.protocol === "usenet"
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

export interface IndexerClient {
  fetchCapabilities(signal?: AbortSignal): Promise<IndexerCapabilities>;
  search(query: IndexerQuery, signal?: AbortSignal): Promise<RawRelease[]>;
}
