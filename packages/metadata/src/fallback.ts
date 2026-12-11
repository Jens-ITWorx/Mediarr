import type { FieldMergeStrategy, RefreshConfig } from "./orchestrator.js";
import { PROVIDER_DESCRIPTORS, type ProviderDescriptor } from "./governance.js";

/**
 * Canonical metadata FALLBACK MATRIX (M24.gov). Per domain, and per FIELD/CAPABILITY within a
 * domain, this defines the preferred provider, the fallback chain, and the merge strategy — it is
 * deliberately NOT a flat `providerPriority = [A, B, C]`. Identity comes from one authoritative
 * provider while evidence fields (external ids, alternate titles, genres, artwork) draw from the
 * others. Every domain stays provider-resilient: if the preferred provider is down or
 * unconfigured, each field degrades to the next provider that offers it, and manual locks always
 * win (enforced by the provenance layer). `refreshConfigForDomain` compiles a matrix entry into
 * the RefreshConfig the orchestrator consumes.
 *
 * Cross-cutting invariants (see METADATA_FALLBACK_MATRIX.md):
 *  - manual lock ALWAYS wins over any provider (a locked field is never overwritten);
 *  - last-response-wins is FORBIDDEN — the winner is the highest-priority (or highest-confidence)
 *    provider that returned the field, independent of arrival order;
 *  - cache lifetime is per provider (derived from its usage policy), so a degraded upstream keeps
 *    serving cached metadata; unconfigured providers are skipped, not failures.
 */

export interface DomainFallback {
  /** provider keys in priority order for identity + default fields */
  providerPriority: string[];
  /** per-field override chains (field -> providers in priority order) */
  fieldPriority?: Record<string, string[]>;
  /** per-field merge strategy (default "priority") */
  fieldMerge?: Record<string, FieldMergeStrategy>;
  /** human note on degraded behavior, surfaced in docs/telemetry */
  degraded: string;
}

// Evidence fields that should MERGE across providers rather than pick a single winner.
const UNION = "union" as const satisfies FieldMergeStrategy;

export const FALLBACK_MATRIX: Record<string, DomainFallback> = {
  // -- Movies / TV (TMDB primary; TVDB is optional cross-mapping evidence for TV) ------------
  movie: {
    providerPriority: ["tmdb"],
    fieldMerge: { genres: UNION, alternateTitles: UNION },
    degraded: "TMDB down/unconfigured: cached movie metadata is served; identity + locked fields intact.",
  },
  series: {
    providerPriority: ["tmdb", "tvdb"],
    // identity + episode counts from TMDB; TVDB contributes mapping evidence + alternate titles.
    fieldPriority: {
      title: ["tmdb", "tvdb"],
      seasonCount: ["tmdb"],
      episodeCount: ["tmdb"],
      status: ["tmdb", "tvdb"],
    },
    fieldMerge: { genres: UNION, alternateTitles: UNION },
    degraded: "TMDB primary; if TVDB is unconfigured the series stays fully functional through TMDB.",
  },
  season: { providerPriority: ["tmdb"], degraded: "TMDB only; cached season metadata served on outage." },
  episode: { providerPriority: ["tmdb"], degraded: "TMDB only; cached episode metadata served on outage." },
  person: { providerPriority: ["tmdb"], degraded: "TMDB only; cached person metadata served on outage." },
  collection: { providerPriority: ["tmdb"], degraded: "TMDB only; cached collection metadata served on outage." },

  // -- Anime / Manga (AniList identity; TMDB/TVDB add TV-representation aliases/evidence) -----
  anime: {
    providerPriority: ["anilist", "tmdb", "tvdb"],
    // anime identity + counts are AniList's; year/status can fall back to TMDB/TVDB.
    fieldPriority: {
      title: ["anilist", "tmdb", "tvdb"],
      episodeCount: ["anilist", "tmdb"],
      year: ["anilist", "tmdb", "tvdb"],
      status: ["anilist", "tmdb", "tvdb"],
    },
    fieldMerge: { genres: UNION, alternateTitles: UNION },
    degraded: "AniList is the anime identity; TMDB/TVDB only enrich TV-representation aliases where mapped.",
  },
  manga: {
    providerPriority: ["anilist"],
    fieldMerge: { genres: UNION, alternateTitles: UNION },
    degraded: "AniList only; cached manga metadata served on outage.",
  },

  // -- Music / Books / Comics ----------------------------------------------------------------
  music: {
    providerPriority: ["musicbrainz"],
    fieldMerge: { genres: UNION },
    degraded: "MusicBrainz identity; cached metadata served on outage (identifiers are CC0).",
  },
  book: {
    providerPriority: ["openlibrary", "googlebooks"],
    fieldMerge: { genres: UNION },
    degraded: "Open Library identity/search; low-volume with long cache; served from cache on outage.",
  },
  audiobook: {
    providerPriority: ["openlibrary", "googlebooks"],
    fieldMerge: { genres: UNION },
    degraded: "Open Library identity/search; low-volume with long cache; served from cache on outage.",
  },
  comic: {
    providerPriority: ["comicvine", "metron"],
    fieldMerge: { genres: UNION },
    degraded: "ComicVine when configured (non-commercial); Comics domain stays functional if absent.",
  },
};

/** Compiles a domain's matrix entry into the orchestrator's RefreshConfig (or a bare priority). */
export function refreshConfigForDomain(domain: string): RefreshConfig {
  const entry = FALLBACK_MATRIX[domain];
  if (!entry) return { providerPriority: [] };
  return {
    providerPriority: entry.providerPriority,
    ...(entry.fieldPriority ? { fieldPriority: entry.fieldPriority } : {}),
    ...(entry.fieldMerge ? { fieldMerge: entry.fieldMerge } : {}),
  };
}

/**
 * Cache lifetime (ms) for a provider, derived from its usage policy. Velocity-sensitive /
 * low-volume providers (MusicBrainz 1 req/s, Open Library low-volume, ComicVine strict) are
 * cached longer so enrichment leans on cache instead of the upstream. This is what makes
 * "cache lifetime per capability" in the matrix real rather than documentation-only.
 */
export function providerCacheTtlMs(provider: string | ProviderDescriptor): number {
  const descriptor = typeof provider === "string" ? PROVIDER_DESCRIPTORS[provider] : provider;
  const DAY = 24 * 60 * 60 * 1000;
  switch (descriptor?.usage.velocitySensitivity) {
    case "high":
      return 7 * DAY;
    case "low":
      return 12 * 60 * 60 * 1000;
    case "moderate":
    default:
      return DAY;
  }
}
