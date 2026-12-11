import { t } from "../i18n/messages.js";

/**
 * Library insights (FE007, FE008, FE018, FE019, FE023, FE044, FE045, FE050, FE058): the shapes the
 * server's `/insights/*` reads return and the small decisions the pages make with them. All data is
 * local; anything the server cannot know arrives absent and is said so, never guessed. Consumer
 * discovery ("continue watching", "more like this") belongs to the media server or Seerr, not here.
 */

export interface HomeInsights {
  version: 1;
  generatedAt: string;
  abandoned: { seriesId: string; title: string; lastPlayedAt: string; unwatchedSince: number }[];
  comebacks: {
    seriesId: string;
    title: string;
    season: number;
    firstAir: string | null;
    gapDays: number;
    seriesMonitored: boolean;
  }[];
  nearlyComplete: {
    kind: "movie-collection" | "book-series";
    id: string;
    title: string;
    href: string;
    owned: number;
    total: number;
    missing: { title: string; year: number | null; href: string | null }[];
  }[];
  newFromCreators: {
    kind: "album" | "book";
    creatorId: string;
    creator: string;
    title: string;
    date: string | null;
    href: string;
  }[];
  backlog: {
    movies: number;
    moviesTruncated: boolean;
    episodes: number;
    items: { kind: "movie" | "episode"; title: string; href: string; missingSince: string }[];
  };
}

export interface TrialState {
  enabled: boolean;
  state: "trial" | "followed" | null;
  threshold: number;
  followedAt: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  progress: { season: number | null; watched: number; episodes: number };
}

export interface TitleInsights {
  version: 1;
  watchHistory: {
    servers: string[];
    playedCount: number;
    lastPlayedAt: string | null;
    entries: {
      server: string;
      serverKind: string;
      label: string;
      played: boolean;
      lastPlayedAt: string | null;
      observedAt: string;
      current: boolean;
    }[];
    total: number;
  };
  trial: TrialState | null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const arrays = (value: Record<string, unknown>, keys: readonly string[]) =>
  keys.every((key) => Array.isArray(value[key]));

/** A Start insights answer, or an error the block shows instead of drawing half an answer. */
export function readHomeInsights(raw: unknown): HomeInsights {
  if (
    !isObject(raw) ||
    raw.version !== 1 ||
    !arrays(raw, ["abandoned", "comebacks", "nearlyComplete", "newFromCreators"]) ||
    !isObject(raw.backlog) ||
    !Array.isArray(raw.backlog.items) ||
    typeof raw.backlog.movies !== "number" ||
    typeof raw.backlog.episodes !== "number"
  )
    throw new Error(t("insights.invalid"));
  return raw as unknown as HomeInsights;
}

/** A detail-page insights answer, or an error the section shows instead. */
export function readTitleInsights(raw: unknown): TitleInsights {
  if (
    !isObject(raw) ||
    raw.version !== 1 ||
    !isObject(raw.watchHistory) ||
    !arrays(raw.watchHistory, ["entries", "servers"]) ||
    typeof raw.watchHistory.total !== "number" ||
    !(raw.trial === null || (isObject(raw.trial) && isObject(raw.trial.progress)))
  )
    throw new Error(t("insights.invalid"));
  return raw as unknown as TitleInsights;
}

/** Whether the suggestions block has anything to show. */
export function hasSuggestions(data: HomeInsights): boolean {
  return (
    data.abandoned.length > 0 ||
    data.comebacks.length > 0 ||
    data.nearlyComplete.length > 0 ||
    data.newFromCreators.length > 0 ||
    data.backlog.movies + data.backlog.episodes > 0
  );
}

/** FE007: how many first-season episodes must be watched (a shorter season counts whole). */
export function trialNeeded(trial: Pick<TrialState, "threshold" | "progress">): number {
  return Math.max(1, Math.min(trial.threshold, trial.progress.episodes || trial.threshold));
}

/** FE018: the action a comeback needs — follow the series too when it is not followed at all. */
export function comebackRequests(
  seriesId: string,
  row: { season: number; seriesMonitored: boolean }
): { path: string; body: { monitored: true } }[] {
  return [
    ...(row.seriesMonitored ? [] : [{ path: `/series/${seriesId}`, body: { monitored: true as const } }]),
    { path: `/series/${seriesId}/seasons/${row.season}`, body: { monitored: true as const } },
  ];
}

// -- FE019 profile suggestion -------------------------------------------------------------------

/** TMDB's fixed genre ids (movie and TV) to the English names TMDB enrichment stores. */
const TMDB_GENRES: Record<number, string> = {
  12: "Adventure",
  14: "Fantasy",
  16: "Animation",
  18: "Drama",
  27: "Horror",
  28: "Action",
  35: "Comedy",
  36: "History",
  37: "Western",
  53: "Thriller",
  80: "Crime",
  99: "Documentary",
  878: "Science Fiction",
  9648: "Mystery",
  10402: "Music",
  10749: "Romance",
  10751: "Family",
  10752: "War",
  10759: "Action & Adventure",
  10762: "Kids",
  10763: "News",
  10764: "Reality",
  10765: "Sci-Fi & Fantasy",
  10766: "Soap",
  10767: "Talk",
  10768: "War & Politics",
  10770: "TV Movie",
};

export function tmdbGenreNames(ids: readonly number[] | undefined): string[] {
  return [...new Set((ids ?? []).flatMap((id) => (TMDB_GENRES[id] ? [TMDB_GENRES[id]!] : [])))];
}

export interface ProfileSuggestion {
  suggestion: { profileId: string; profileName: string; matches: number; sample: number } | null;
  basis: { genres: string[]; year: number | null };
  /** FE020: present when every library folder of this media type is under 15% free */
  lowSpace?: {
    freePercent: number;
    heavyProfileIds: string[];
    lighter: { profileId: string; profileName: string } | null;
  } | null;
}

/**
 * FE020: the banner the add dialog shows while the chosen profile allows 4K on a nearly full disk.
 * `lighter` is null when no profile without 4K exists (the banner then only explains).
 */
export function lowSpaceBanner(
  advice: ProfileSuggestion["lowSpace"],
  selectedProfileId: string | null
): { freePercent: number; lighter: { profileId: string; profileName: string } | null } | null {
  if (!advice || !selectedProfileId || !advice.heavyProfileIds.includes(selectedProfileId)) return null;
  const lighter = advice.lighter && advice.lighter.profileId !== selectedProfileId ? advice.lighter : null;
  return { freePercent: advice.freePercent, lighter };
}

export function profileSuggestionQuery(
  domain: "movie" | "series",
  hit: { year: number | null; genreIds?: number[] | undefined }
): string | null {
  const genres = tmdbGenreNames(hit.genreIds);
  if (hit.year === null && genres.length === 0) return null;
  const params = new URLSearchParams({ domain });
  if (hit.year !== null) params.set("year", String(hit.year));
  if (genres.length) params.set("genres", genres.join(","));
  return `/insights/profile-suggestion?${params}`;
}

export function profileSuggestionBasis(basis: ProfileSuggestion["basis"]): string {
  return [
    ...(basis.genres.length ? [t("insights.profile.basisGenre")] : []),
    ...(basis.year !== null ? [t("insights.profile.basisDecade")] : []),
  ].join(", ");
}

/**
 * Preselect only when the operator has not chosen a profile and no remembered default applies;
 * otherwise the suggestion is offered, never forced.
 */
export function shouldPreselectProfile(input: {
  suggestedId: string | null;
  selectedId: string;
  touched: boolean;
  selectable: (id: string) => boolean;
}): boolean {
  return (
    input.suggestedId !== null &&
    !input.touched &&
    input.selectedId === "" &&
    input.selectable(input.suggestedId)
  );
}

// -- FE023 fast first, better later -------------------------------------------------------------

export interface QualityOrder {
  name: string;
  order: number;
  resolution: number | null;
  source: string;
}

export type FastFirstVerdict =
  | { kind: "fastFirst"; lowest: string; cutoff: string }
  | { kind: "waits"; cutoff: string }
  | { kind: "noUpgrades"; cutoff: string }
  | { kind: "unknown" };

/** What the profile does with a brand-new release, from its allowed qualities, cutoff and upgrades. */
export function fastFirstVerdict(
  profile: { allowed: readonly string[]; cutoff: string | null; upgradesAllowed: boolean },
  qualities: readonly QualityOrder[]
): FastFirstVerdict {
  const order = new Map(qualities.map((quality) => [quality.name, quality.order]));
  const cutoffOrder = profile.cutoff ? order.get(profile.cutoff) : undefined;
  if (!profile.cutoff || cutoffOrder === undefined || profile.allowed.length === 0) return { kind: "unknown" };
  const below = profile.allowed
    .filter((name) => (order.get(name) ?? Number.POSITIVE_INFINITY) < cutoffOrder)
    .sort((a, b) => order.get(a)! - order.get(b)!);
  if (below.length === 0) return { kind: "waits", cutoff: profile.cutoff };
  if (!profile.upgradesAllowed) return { kind: "noUpgrades", cutoff: profile.cutoff };
  return { kind: "fastFirst", lowest: below[0]!, cutoff: profile.cutoff };
}

/**
 * The fast quality to allow: a 1080p web release when the catalogue has one below the cutoff,
 * else the best quality just below the cutoff. Null when nothing is below the cutoff.
 */
export function fastFirstQuality(cutoff: string | null, qualities: readonly QualityOrder[]): string | null {
  const cutoffOrder = qualities.find((quality) => quality.name === cutoff)?.order;
  if (cutoffOrder === undefined) return null;
  const below = qualities.filter((quality) => quality.order < cutoffOrder);
  const web1080 = [...below]
    .sort((a, b) => b.order - a.order)
    .find((quality) => quality.resolution === 1080 && /web/i.test(`${quality.source} ${quality.name}`));
  if (web1080) return web1080.name;
  return [...below].sort((a, b) => b.order - a.order)[0]?.name ?? null;
}

/** The draft change behind "set up fast first": upgrades on and the fast quality allowed. */
export function fastFirstDraft<T extends { allowed: string[]; cutoff: string | null; upgradesAllowed: boolean }>(
  profile: T,
  qualities: readonly QualityOrder[]
): T | null {
  const quality = fastFirstQuality(profile.cutoff, qualities);
  if (!quality) return null;
  return {
    ...profile,
    upgradesAllowed: true,
    allowed: profile.allowed.includes(quality) ? profile.allowed : [...profile.allowed, quality],
  };
}
