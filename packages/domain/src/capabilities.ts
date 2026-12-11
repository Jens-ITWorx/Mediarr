/**
 * Capability registry. Generic infrastructure (search, import, naming, UI) asks the registry
 * what a domain supports instead of branching on `if (type === "movie")`. Domains register a
 * declaration; behavior that differs lives behind explicit per-domain handlers, not conditionals.
 *
 * Built-in aggregate declarations are registered below. Behavioral routing is separately owned by
 * DomainBehaviorRegistry; declaring a capability never grants effect authority.
 */

export type MediaDomainKey =
  | "movie"
  | "series"
  | "anime"
  | "music"
  | "book"
  | "audiobook"
  | "comic"
  | "manga"
  | "podcast"
  | "rom"
  | "video"
  | "course"
  | "adult"
  | "periodical";

export interface DomainCapabilities {
  key: MediaDomainKey;
  label: string;
  /** monitoring can target children (seasons/episodes) not just the root entity */
  hierarchicalMonitoring: boolean;
  /** season/episode/absolute numbering semantics apply */
  episodicNumbering: boolean;
  /** one logical release commonly yields many files (album tracks, multi-part audiobooks) */
  multiFileReleases: boolean;
  /** one file can satisfy multiple children (multi-episode files) */
  multiChildFiles: boolean;
  /** distinct editions matter (Director's Cut, album deluxe, ISBN editions) */
  editions: boolean;
  /** resolution/source quality ladder applies (video domains) vs. format/bitrate (audio/books) */
  qualityDimensions: "video" | "audio" | "document" | "none";
  subtitleEligible: boolean;
  calendarEvents: boolean;
  /** default Torznab/Newznab category for release search (donor evidence: media-types fixture) */
  defaultIndexerCategory: string;
  /** metadata provider chain in priority order (donor evidence; adapters land in M09) */
  metadataProviders: readonly string[];
}

const registry = new Map<MediaDomainKey, DomainCapabilities>();

export function registerDomain(caps: DomainCapabilities): void {
  if (registry.has(caps.key)) {
    throw new Error(`Domain "${caps.key}" is already registered`);
  }
  registry.set(caps.key, caps);
}

export function getDomain(key: MediaDomainKey): DomainCapabilities {
  const caps = registry.get(key);
  if (!caps) throw new Error(`Domain "${key}" is not registered`);
  return caps;
}

export function listDomains(): DomainCapabilities[] {
  return [...registry.values()];
}

registerDomain({
  key: "movie",
  label: "Movies",
  hierarchicalMonitoring: false,
  episodicNumbering: false,
  multiFileReleases: false,
  multiChildFiles: false,
  editions: true,
  qualityDimensions: "video",
  subtitleEligible: true,
  calendarEvents: true,
  defaultIndexerCategory: "2000",
  metadataProviders: ["tmdb", "omdb", "trakt"],
});

registerDomain({
  key: "series",
  label: "TV Shows",
  hierarchicalMonitoring: true,
  episodicNumbering: true,
  multiFileReleases: false,
  multiChildFiles: true,
  editions: false,
  qualityDimensions: "video",
  subtitleEligible: true,
  calendarEvents: true,
  defaultIndexerCategory: "5000",
  metadataProviders: ["tmdb", "tvdb", "tvmaze", "trakt"],
});

// Remaining domains (M09). Categories/provider chains are donor evidence
// (fixtures/donor/media-types.json); the SHAPES are the new capability-driven aggregates.
registerDomain({
  key: "anime",
  label: "Anime",
  hierarchicalMonitoring: true,
  episodicNumbering: true,
  multiFileReleases: false,
  multiChildFiles: true,
  editions: false,
  qualityDimensions: "video",
  subtitleEligible: true,
  calendarEvents: true,
  defaultIndexerCategory: "5070",
  metadataProviders: ["anilist", "tvdb", "tmdb"],
});
registerDomain({
  key: "music",
  label: "Music",
  hierarchicalMonitoring: true,
  episodicNumbering: false,
  multiFileReleases: true, // an album release yields many track files
  multiChildFiles: true, // one file can back several linked recordings
  editions: true,
  qualityDimensions: "audio",
  subtitleEligible: false,
  calendarEvents: true,
  defaultIndexerCategory: "3000",
  metadataProviders: ["musicbrainz", "deezer", "discogs", "lastfm"],
});
registerDomain({
  key: "book",
  label: "Books",
  hierarchicalMonitoring: true,
  episodicNumbering: false,
  multiFileReleases: false,
  multiChildFiles: false,
  editions: true, // ISBN identifies an edition, never the work
  qualityDimensions: "document",
  subtitleEligible: false,
  calendarEvents: true,
  defaultIndexerCategory: "7000",
  metadataProviders: ["openlibrary", "googlebooks"],
});
registerDomain({
  key: "audiobook",
  label: "Audiobooks",
  hierarchicalMonitoring: true,
  episodicNumbering: false,
  multiFileReleases: true, // multi-MP3 chapter sets
  multiChildFiles: false,
  editions: true,
  qualityDimensions: "audio",
  subtitleEligible: false,
  calendarEvents: false,
  defaultIndexerCategory: "3030",
  metadataProviders: ["openlibrary", "googlebooks"],
});
registerDomain({
  key: "comic",
  label: "Comics",
  hierarchicalMonitoring: true,
  episodicNumbering: false,
  multiFileReleases: false,
  multiChildFiles: false,
  editions: true, // TPB vs issues
  qualityDimensions: "document",
  subtitleEligible: false,
  calendarEvents: true,
  defaultIndexerCategory: "7030",
  metadataProviders: ["comicvine"],
});
registerDomain({
  key: "manga",
  label: "Manga",
  hierarchicalMonitoring: true,
  episodicNumbering: false,
  multiFileReleases: false,
  multiChildFiles: false,
  editions: false,
  qualityDimensions: "document",
  subtitleEligible: false,
  calendarEvents: false,
  defaultIndexerCategory: "7020",
  metadataProviders: ["anilist", "mangadex"],
});
registerDomain({
  key: "podcast",
  label: "Podcasts",
  hierarchicalMonitoring: true, // a show is monitored; episodes are its recurring children
  episodicNumbering: false,
  multiFileReleases: false,
  multiChildFiles: false,
  editions: false,
  qualityDimensions: "audio",
  subtitleEligible: false,
  calendarEvents: false,
  defaultIndexerCategory: "3030", // audio; but podcasts acquire from the FEED, not indexers
  metadataProviders: [], // the feed itself is the metadata source — no external provider required
});
registerDomain({
  key: "rom",
  label: "ROMs",
  hierarchicalMonitoring: false,
  episodicNumbering: false,
  multiFileReleases: true, // multi-disc sets
  multiChildFiles: false,
  editions: true, // region/revision
  qualityDimensions: "none",
  subtitleEligible: false,
  calendarEvents: false,
  defaultIndexerCategory: "4050",
  metadataProviders: ["rawg", "igdb"],
});
registerDomain({
  key: "video",
  label: "Online Videos",
  hierarchicalMonitoring: true,
  episodicNumbering: false,
  multiFileReleases: false,
  multiChildFiles: false,
  editions: false,
  qualityDimensions: "video",
  subtitleEligible: true,
  calendarEvents: false,
  defaultIndexerCategory: "5000",
  metadataProviders: ["youtube"],
});
registerDomain({
  key: "course",
  label: "Courses",
  hierarchicalMonitoring: true,
  episodicNumbering: false,
  multiFileReleases: true,
  multiChildFiles: false,
  editions: false,
  qualityDimensions: "video",
  subtitleEligible: true,
  calendarEvents: false,
  defaultIndexerCategory: "5000",
  metadataProviders: [], // manual-only (donor evidence: no viable public search API)
});
registerDomain({
  key: "adult",
  label: "Adult",
  hierarchicalMonitoring: false,
  episodicNumbering: false,
  multiFileReleases: false,
  multiChildFiles: false,
  editions: false,
  qualityDimensions: "video",
  subtitleEligible: false,
  calendarEvents: false,
  defaultIndexerCategory: "6000",
  metadataProviders: ["stashdb"],
});

registerDomain({
  key: "periodical",
  label: "Periodicals",
  hierarchicalMonitoring: true, // publication → volume → issue
  episodicNumbering: false,
  multiFileReleases: false,
  multiChildFiles: false,
  editions: true, // an issue's edition is its file format (PDF / EPUB / CBZ)
  qualityDimensions: "document",
  subtitleEligible: false,
  calendarEvents: false,
  defaultIndexerCategory: "7010",
  metadataProviders: [],
});
