import {
  caseFoldKey,
  sanitizeComponent,
  type ColonPolicy,
  colonPoliciesFromSettings,
  truncatePath,
  type SanitizePolicy,
  DEFAULT_SANITIZE,
} from "./sanitize.js";
import { compileTemplate, type TokenDefinition, type TokenValue } from "./template.js";
import { mediaInfoTokenValues, qualityTitle, type NamingMediaInfo } from "./mediainfo.js";

/** Token registries (autocomplete/help source of truth). */
export const MOVIE_TOKENS: TokenDefinition[] = [
  { name: "MovieTitle", description: "Movie title", example: "The Matrix" },
  { name: "Year", description: "Release year", example: "1999" },
  { name: "Edition", description: "Edition (Director's Cut, IMAX, ...)", example: "Directors Cut" },
  {
    name: "Representation",
    description: "Representation slot label (multi-version)",
    example: "2160p",
  },
  { name: "Quality", description: "Classified quality", example: "Bluray-1080p" },
  {
    name: "QualityTitle",
    description: "Quality as Radarr/Sonarr title it (Sonarr: Bluray-1080p Remux)",
    example: "Remux-1080p",
  },
  { name: "MediaInfoSimple", description: "Video and audio codec", example: "x265 EAC3" },
  { name: "MediaInfoVideoCodec", description: "Video codec", example: "x265" },
  { name: "MediaInfoAudioCodec", description: "Audio codec", example: "EAC3 Atmos" },
  { name: "MediaInfoAudioChannels", description: "Audio channels", example: "5.1" },
  { name: "MediaInfoVideoDynamicRange", description: "HDR when the video is HDR", example: "HDR" },
  { name: "MediaInfoVideoDynamicRangeType", description: "HDR format", example: "DV HDR10" },
  { name: "ReleaseGroup", description: "Release group", example: "RARBG" },
  { name: "ImdbId", description: "IMDb id", example: "tt0133093" },
  { name: "TmdbId", description: "TMDB id", example: "603" },
];

export const EPISODE_TOKENS: TokenDefinition[] = [
  { name: "SeriesTitle", description: "Series title", example: "Breaking Bad" },
  { name: "Year", description: "Series year", example: "2008" },
  { name: "Season", description: "Season number", example: "1" },
  {
    name: "Episodes",
    description: "Episode designation (single/multi/daily)",
    example: "S01E05 / S01E01-E03 / 2024-03-15",
  },
  {
    name: "EpisodeTitle",
    description: "Episode title (joined for multi-episode)",
    example: "Pilot",
  },
  { name: "AbsoluteEpisode", description: "Anime absolute number(s)", example: "1071" },
  { name: "AirDate", description: "Air date (daily shows)", example: "2024-03-15" },
  {
    name: "Representation",
    description: "Representation slot label (multi-version)",
    example: "2160p",
  },
  { name: "Quality", description: "Classified quality", example: "WEBDL-1080p" },
  {
    name: "QualityTitle",
    description: "Quality as Radarr/Sonarr title it (Sonarr: Bluray-1080p Remux)",
    example: "Bluray-1080p Remux",
  },
  { name: "MediaInfoSimple", description: "Video and audio codec", example: "x265 EAC3" },
  { name: "MediaInfoVideoCodec", description: "Video codec", example: "x265" },
  { name: "MediaInfoAudioCodec", description: "Audio codec", example: "EAC3 Atmos" },
  { name: "MediaInfoAudioChannels", description: "Audio channels", example: "5.1" },
  { name: "MediaInfoVideoDynamicRange", description: "HDR when the video is HDR", example: "HDR" },
  { name: "MediaInfoVideoDynamicRangeType", description: "HDR format", example: "DV HDR10" },
  { name: "ReleaseGroup", description: "Release group", example: "CTU" },
];

/** A disc's medium as Lidarr names its folders: MusicBrainz's '12" Vinyl' reads "Vinyl". */
export function musicMediumName(medium: string | null | undefined): string {
  const name = (medium ?? "").replace(/^\d{1,2}(?:\.\d)?"\s*/, "").trim();
  return name || "Disc";
}

/** One disc's medium from an edition's stored JSON list (index = disc - 1); null when unknown. */
export function musicMediumForDisc(mediaFormats: string | null | undefined, disc: number): string | null {
  if (!mediaFormats || mediaFormats.length > 64000) return null;
  try {
    const parsed: unknown = JSON.parse(mediaFormats);
    const value = Array.isArray(parsed) ? parsed[disc - 1] : null;
    return typeof value === "string" && value.trim() && value.length <= 100 ? value.trim() : null;
  } catch {
    return null;
  }
}

export const MUSIC_TOKENS: TokenDefinition[] = [
  { name: "Artist", description: "Artist name", example: "Radiohead" },
  { name: "Album", description: "Album title", example: "OK Computer" },
  { name: "Edition", description: "Album edition", example: "Deluxe" },
  { name: "Year", description: "Release year", example: "1997" },
  { name: "Disc", description: "Disc number", example: "1" },
  { name: "Medium", description: "Medium of the disc (CD, Digital Media, Vinyl); Disc when unknown", example: "CD" },
  { name: "Track", description: "Track number", example: "3" },
  { name: "Title", description: "Track title", example: "Paranoid Android" },
];

export const BOOK_TOKENS: TokenDefinition[] = [
  { name: "Author", description: "Author name", example: "Frank Herbert" },
  { name: "Series", description: "Book series name", example: "Dune" },
  { name: "SeriesPosition", description: "Position in series", example: "1" },
  { name: "Title", description: "Work title", example: "Dune" },
  { name: "Edition", description: "Edition name", example: "Anniversary" },
  { name: "Language", description: "Edition language", example: "en" },
  { name: "Narrator", description: "Audiobook narrator", example: "Scott Brick" },
  { name: "Part", description: "Audiobook part number", example: "1" },
];

export const AUDIOBOOK_TOKENS: TokenDefinition[] = [
  { name: "Author", description: "Author name", example: "Brandon Sanderson" },
  {
    name: "Series",
    description: "Series name (collapses when absent)",
    example: "The Stormlight Archive",
  },
  { name: "SeriesPosition", description: "Position in series", example: "1" },
  { name: "Title", description: "Book/work title", example: "The Way of Kings" },
  { name: "Subtitle", description: "Edition subtitle", example: "Book One" },
  { name: "Narrator", description: "Narrator(s), joined", example: "Michael Kramer, Kate Reading" },
  { name: "Year", description: "Publication year", example: "2010" },
  { name: "Language", description: "Edition language", example: "en" },
  { name: "Isbn", description: "Edition ISBN", example: "9780765326355" },
  { name: "Asin", description: "Audiobook ASIN", example: "B0036WYCB2" },
  { name: "Part", description: "Multi-file part number", example: "1" },
  { name: "Disc", description: "Disc number", example: "1" },
];

export const COMIC_TOKENS: TokenDefinition[] = [
  { name: "Series", description: "Comic series title", example: "The Sandman" },
  { name: "Year", description: "Series start year", example: "1989" },
  { name: "Publisher", description: "Publisher", example: "DC Comics" },
  {
    name: "Issue",
    description: "Issue identifier (verbatim: 1, 1.5, -1, Annual 2)",
    example: "1.5",
  },
  { name: "IssuePadded", description: "Zero-padded issue number (numeric only)", example: "001" },
  { name: "Title", description: "Issue title", example: "Sound and Fury" },
  {
    name: "Format",
    description: "Edition format (TPB/HC/Omnibus/Annual/One-Shot)",
    example: "TPB",
  },
];

export const ADULT_TOKENS: TokenDefinition[] = [
  { name: "Studio", description: "Studio (site) name", example: "Example Studio" },
  { name: "Network", description: "Parent studio / network", example: "Example Network" },
  { name: "Date", description: "Release date (YYYY-MM-DD)", example: "2024-01-15" },
  { name: "Year", description: "Release year", example: "2024" },
  { name: "Title", description: "Scene or movie title", example: "Example Title" },
  {
    name: "Performers",
    description: "Up to three performers, then et al.",
    example: "Jane Doe, John Roe",
  },
  { name: "Code", description: "Studio scene code", example: "EX-0042" },
  { name: "Quality", description: "Imported quality", example: "WEBDL-1080p" },
  { name: "ReleaseGroup", description: "Release group", example: "GRP" },
];

export const PODCAST_TOKENS: TokenDefinition[] = [
  { name: "Show", description: "Podcast show title", example: "The Daily" },
  { name: "Title", description: "Episode title", example: "Monday, March 3" },
  { name: "Date", description: "Publish date (YYYY-MM-DD)", example: "2024-03-03" },
  { name: "Season", description: "Season number (when present)", example: "2" },
  { name: "Episode", description: "Episode number (when present)", example: "142" },
];

export const CREATOR_TOKENS: TokenDefinition[] = [
  { name: "Creator", description: "Creator/channel name", example: "Example Creator" },
  { name: "Title", description: "Media title", example: "My Homelab Tour" },
  { name: "Date", description: "Publish date (YYYY-MM-DD)", example: "2024-03-03" },
  { name: "MediaId", description: "Stable provider media id", example: "dQw4w9WgXcQ" },
  { name: "Kind", description: "Content kind", example: "video" },
];

export const DEFAULT_TEMPLATES = {
  movieFolder: "{MovieTitle} ({Year})",
  movieFile: "{MovieTitle} ({Year}) - {Quality} - {ReleaseGroup}",
  // merged multi-version layout (Plex "Versions" / Jellyfin alternate versions): all
  // representations share one movie folder, distinguished by the {Representation} token so the
  // media server groups them as versions of one item.
  movieFileMerged: "{MovieTitle} ({Year}) - {Representation} - {Quality} - {ReleaseGroup}",
  seriesFolder: "{SeriesTitle}",
  seasonFolder: "Season {Season:00}",
  // Season 0 (Sonarr "Specials Folder Format")
  specialsFolder: "Specials",
  episodeFile: "{SeriesTitle} - {Episodes} - {EpisodeTitle} - {Quality}",
  animeEpisodeFile:
    "{SeriesTitle} - {Episodes} - {AbsoluteEpisode:000} - {EpisodeTitle} - {Quality}",
  dailyEpisodeFile: "{SeriesTitle} - {AirDate} - {EpisodeTitle} - {Quality}",
  artistFolder: "{Artist}",
  albumFolder: "{Album} ({Year}) - {Edition}",
  trackFile: "{Disc:0}-{Track:00} - {Title}",
  // Albums with several discs (Lidarr "Multi Disc Track Format"). Empty: they use trackFile. A "/"
  // makes a disc folder inside the album folder, e.g. "{Medium} {Disc:00}/{Track:00} - {Title}".
  multiDiscTrackFile: "",
  authorFolder: "{Author}",
  bookFile: "{Series} {SeriesPosition:0} - {Title} - {Edition}",
  // Audiobookshelf groups book library items by FOLDER: the folder template may contain "/" to
  // produce nested levels (Author/Series/Book or, when {Series} is empty, Author/Book). Fully
  // user-configurable — ABS's parser conventions are a supported target, not the canonical model.
  audiobookFolder: "{Author}/{Series}/{Title}",
  audiobookFile: "{Title}",
  audiobookPartFile: "{Title} - Part {Part:000}",
  comicSeriesFolder: "{Series} ({Year})",
  comicIssueFile: "{Series} ({Year}) - {IssuePadded} - {Title}",
  podcastShowFolder: "{Show}",
  podcastEpisodeFile: "{Date} - {Title}",
  creatorFolder: "{Creator}",
  creatorFile: "{Date} - {Title} [{MediaId}]",
  adultFolder: "{Studio}",
  adultSceneFile: "{Studio} - {Date} - {Performers} - {Title} - {Quality}",
  adultMovieFile: "{Title} ({Year}) - {Studio} - {Quality}",
} as const;

export interface MovieNamingContext {
  title: string;
  year: number | null;
  edition?: string | null;
  /** representation slot label (multi-version) — enables {Representation} + merged layout */
  representation?: string | null;
  /** true = merged multi-version layout (shared folder, representation in filename) */
  merged?: boolean;
  quality: string;
  releaseGroup?: string | null;
  imdbId?: string | null;
  tmdbId?: string | null;
  extension: string; // ".mkv"
  /** for the MediaInfo tokens; absent renders them empty */
  mediaInfo?: NamingMediaInfo | null;
  /** release or file name, for x264/x265 and XviD/DivX in {MediaInfoVideoCodec} */
  sourceName?: string | null;
}

export interface EpisodeNamingContext {
  seriesTitle: string;
  seriesYear: number | null;
  season: number;
  /** all episode numbers this file satisfies (multi-episode aware) */
  episodes: number[];
  episodeTitles: string[];
  absoluteEpisodes?: number[];
  airDate?: string | null;
  kind: "standard" | "anime" | "daily";
  representation?: string | null;
  merged?: boolean;
  quality: string;
  releaseGroup?: string | null;
  extension: string;
  /** false = the series keeps its episodes directly in the series folder (Sonarr "Season Folder" off) */
  seasonFolder?: boolean;
  mediaInfo?: NamingMediaInfo | null;
  sourceName?: string | null;
}

/** Whether a series' stored policy keeps season folders; only an explicit `false` turns them off. */
export function seriesUsesSeasonFolder(monitorPolicy: string | null | undefined): boolean {
  if (!monitorPolicy) return true;
  try {
    const policy: unknown = JSON.parse(monitorPolicy);
    return !(policy && typeof policy === "object" && (policy as { seasonFolder?: unknown }).seasonFolder === false);
  } catch {
    return true;
  }
}

export interface NamingConfig {
  templates?: Partial<Record<keyof typeof DEFAULT_TEMPLATES, string>>;
  sanitize?: SanitizePolicy;
  /** Per-library colon replacement (Radarr and Sonarr each have their own); else sanitize's. */
  colon?: { movie?: ColonPolicy; episode?: ColonPolicy };
  multiEpisodeStyle?: MultiEpisodeStyle;
  maxPathLength?: number;
}

/** The stored naming options (colon replacement, multi-episode style) for a NamingEngine. */
export function namingOptionsFromSettings(
  rows: readonly { key: string; value: string }[]
): Pick<NamingConfig, "colon" | "multiEpisodeStyle"> {
  const style = parseMultiEpisodeStyle(rows.find((row) => row.key === NAMING_MULTI_EPISODE_KEY)?.value);
  return { colon: colonPoliciesFromSettings(rows), ...(style ? { multiEpisodeStyle: style } : {}) };
}

export interface NamedPath {
  /** folder components relative to the root (each sanitized) */
  folders: string[];
  fileName: string;
  /** full path under the given root, length-budgeted */
  fullPath(root: string): string;
}

/**
 * Sonarr "Multi Episode Style" for a file holding several episodes 1, 2, 3:
 * extend S01E01-02-03, repeat S01E01E02E03, scene S01E01-E02-E03, range S01E01-03,
 * prefixedRange S01E01-E03. Unset keeps Mediarr's own: prefixed range, or repeat with gaps.
 */
export type MultiEpisodeStyle = "extend" | "repeat" | "scene" | "range" | "prefixedRange";
export const MULTI_EPISODE_STYLES: readonly MultiEpisodeStyle[] = ["extend", "repeat", "scene", "range", "prefixedRange"];
export const NAMING_MULTI_EPISODE_KEY = "naming.multiEpisodeStyle";

export function parseMultiEpisodeStyle(value: unknown): MultiEpisodeStyle | null {
  return MULTI_EPISODE_STYLES.find((style) => style === value) ?? null;
}

/** Sonarr's value (a number in v4, a name in older APIs); Duplicate has no equivalent (null). */
export function arrMultiEpisodeStyle(value: unknown): MultiEpisodeStyle | null {
  const byNumber: Record<number, MultiEpisodeStyle> = { 0: "extend", 2: "repeat", 3: "scene", 4: "range", 5: "prefixedRange" };
  if (typeof value === "number") return byNumber[value] ?? null;
  return parseMultiEpisodeStyle(value);
}

/**
 * Titles of the episodes in one file, joined with " + ". Parts of one story ("The Last One (1)",
 * "The Last One (2)") become that title once, as Sonarr names them.
 */
export function joinEpisodeTitles(titles: readonly string[]): string | null {
  const present = titles.filter(Boolean);
  if (present.length === 0) return null;
  const base = present.map((title) =>
    title.replace(/\s*\((?:part\s*)?\d{1,2}\)$/i, "").replace(/,?\s+(?:part|pt\.?)\s*\d{1,2}$/i, "").trim()
  );
  if (present.length > 1 && base[0] && base.every((title) => title === base[0])) return base[0];
  return present.join(" + ");
}

/** Multi-episode designation: S01E05, S01E01-E03 (range), S01E01E03 (non-contiguous). */
export function episodeDesignation(season: number, episodes: number[], style?: MultiEpisodeStyle): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const s = `S${pad(season)}`;
  if (episodes.length === 0) return s;
  const sorted = [...episodes].sort((a, b) => a - b);
  if (sorted.length === 1) return `${s}E${pad(sorted[0]!)}`;
  const first = `${s}E${pad(sorted[0]!)}`;
  if (style === "extend") return `${first}${sorted.slice(1).map((e) => `-${pad(e)}`).join("")}`;
  if (style === "repeat") return `${s}${sorted.map((e) => `E${pad(e)}`).join("")}`;
  if (style === "scene") return `${first}${sorted.slice(1).map((e) => `-E${pad(e)}`).join("")}`;
  if (style === "range") return `${first}-${pad(sorted.at(-1)!)}`;
  if (style === "prefixedRange") return `${first}-E${pad(sorted.at(-1)!)}`;
  const contiguous = sorted.every((e, i) => i === 0 || e === sorted[i - 1]! + 1);
  if (contiguous) return `${s}E${pad(sorted[0]!)}-E${pad(sorted.at(-1)!)}`;
  return `${s}${sorted.map((e) => `E${pad(e)}`).join("")}`;
}

export class NamingEngine {
  readonly #templates: Record<keyof typeof DEFAULT_TEMPLATES, string>;
  readonly #sanitize: SanitizePolicy;
  readonly #colon: { movie?: ColonPolicy; episode?: ColonPolicy };
  readonly #multiEpisodeStyle: MultiEpisodeStyle | undefined;
  readonly #maxPath: number;

  constructor(config: NamingConfig = {}) {
    this.#templates = { ...DEFAULT_TEMPLATES, ...config.templates };
    this.#sanitize = config.sanitize ?? DEFAULT_SANITIZE;
    this.#colon = config.colon ?? {};
    this.#multiEpisodeStyle = config.multiEpisodeStyle;
    this.#maxPath = config.maxPathLength ?? 240;
  }

  /** Read-only folder preview for an Add intent. Missing evidence never becomes a guessed name. */
  previewLibraryFolder(input: {
    domain: "movie" | "series";
    title: string;
    year: number | null;
    tmdbId?: string | null;
    representation?: string | null;
  }): string | null {
    const template =
      input.domain === "movie" ? this.#templates.movieFolder : this.#templates.seriesFolder;
    let compiled: ReturnType<typeof compileTemplate>;
    try {
      compiled = compileTemplate(
        template,
        input.domain === "movie" ? MOVIE_TOKENS : EPISODE_TOKENS
      );
    } catch {
      return null;
    }
    const values: Record<string, TokenValue> =
      input.domain === "movie"
        ? {
            MovieTitle: input.title,
            Year: input.year,
            TmdbId: input.tmdbId ?? null,
            Representation: input.representation ?? null,
          }
        : {
            SeriesTitle: input.title,
            Year: input.year,
            TmdbId: input.tmdbId ?? null,
            Representation: input.representation ?? null,
          };
    if (
      compiled.tokens.some(
        (token) => values[token] === undefined || values[token] === null || values[token] === ""
      )
    )
      return null;
    const folder = this.#component(compiled.render(values), input.domain === "movie" ? "movie" : "episode");
    return folder || null;
  }

  /** Whether a library's file templates use MediaInfo tokens (then an import probes the file). */
  usesMediaInfo(library: "movie" | "episode"): boolean {
    const keys =
      library === "movie"
        ? (["movieFile", "movieFileMerged"] as const)
        : (["episodeFile", "dailyEpisodeFile", "animeEpisodeFile"] as const);
    return keys.some((key) => this.#templates[key].includes("{MediaInfo"));
  }

  /** Validates a template against the domain registry; returns unknown tokens (UI preview). */
  static validate(
    template: string,
    domain: "movie" | "episode" | "music" | "book"
  ): { valid: boolean; unknownTokens: string[] } {
    try {
      compileTemplate(
        template,
        domain === "movie"
          ? MOVIE_TOKENS
          : domain === "music"
            ? MUSIC_TOKENS
            : domain === "book"
              ? BOOK_TOKENS
              : EPISODE_TOKENS
      );
      return { valid: true, unknownTokens: [] };
    } catch (err) {
      return {
        valid: false,
        unknownTokens: (err as { unknownTokens?: string[] }).unknownTokens ?? [],
      };
    }
  }

  movie(context: MovieNamingContext): NamedPath {
    const values: Record<string, TokenValue> = {
      MovieTitle: context.title,
      Year: context.year,
      Edition: context.edition ?? null,
      Representation: context.representation ?? null,
      Quality: context.quality,
      ReleaseGroup: context.releaseGroup ?? null,
      ImdbId: context.imdbId ?? null,
      TmdbId: context.tmdbId ?? null,
      QualityTitle: qualityTitle(context.quality, "movie"),
      ...mediaInfoTokenValues(context.mediaInfo, context.sourceName),
    };
    // merged layout requires a representation label so the two files never collide in one folder
    const fileTemplate =
      context.merged && context.representation
        ? this.#templates.movieFileMerged
        : this.#templates.movieFile;
    const folder = this.#component(
      compileTemplate(this.#templates.movieFolder, MOVIE_TOKENS).render(values),
      "movie"
    );
    const file = this.#component(compileTemplate(fileTemplate, MOVIE_TOKENS).render(values), "movie");
    return this.#named([folder], `${file}${context.extension}`);
  }

  episode(context: EpisodeNamingContext): NamedPath {
    const template =
      context.kind === "anime"
        ? this.#templates.animeEpisodeFile
        : context.kind === "daily"
          ? this.#templates.dailyEpisodeFile
          : this.#templates.episodeFile;
    const values: Record<string, TokenValue> = {
      SeriesTitle: context.seriesTitle,
      Year: context.seriesYear,
      Season: context.season,
      Episodes:
        context.kind === "daily"
          ? (context.airDate ?? null)
          : episodeDesignation(context.season, context.episodes, this.#multiEpisodeStyle),
      EpisodeTitle: joinEpisodeTitles(context.episodeTitles),
      AbsoluteEpisode: context.absoluteEpisodes?.[0] ?? null,
      AirDate: context.airDate ?? null,
      Representation: context.representation ?? null,
      Quality: context.quality,
      ReleaseGroup: context.releaseGroup ?? null,
      QualityTitle: qualityTitle(context.quality, "episode"),
      ...mediaInfoTokenValues(context.mediaInfo, context.sourceName),
    };
    const seriesFolder = this.#component(
      compileTemplate(this.#templates.seriesFolder, EPISODE_TOKENS).render(values),
      "episode"
    );
    const seasonFolder = this.#component(
      compileTemplate(
        context.season === 0 ? this.#templates.specialsFolder : this.#templates.seasonFolder,
        EPISODE_TOKENS
      ).render(values),
      "episode"
    );
    const effectiveTemplate =
      context.merged && context.representation && !template.includes("{Representation}")
        ? `${template} - {Representation}`
        : template;
    const file = this.#component(compileTemplate(effectiveTemplate, EPISODE_TOKENS).render(values), "episode");
    return this.#named(
      context.seasonFolder === false ? [seriesFolder] : [seriesFolder, seasonFolder],
      `${file}${context.extension}`
    );
  }

  track(context: {
    artist: string;
    album: string;
    edition?: string | null;
    year?: number | null;
    disc: number;
    /** discs of the edition; above 1 the multi-disc template applies when one is set */
    discCount?: number | null;
    /** the medium of this disc, e.g. "CD" or MusicBrainz's '12" Vinyl' */
    medium?: string | null;
    track: number;
    title: string;
    extension: string;
  }): NamedPath {
    const values: Record<string, TokenValue> = {
      Artist: context.artist,
      Album: context.album,
      Edition: context.edition ?? null,
      Year: context.year ?? null,
      Disc: context.disc,
      Medium: musicMediumName(context.medium),
      Track: context.track,
      Title: context.title,
    };
    const folders = [
      this.#component(compileTemplate(this.#templates.artistFolder, MUSIC_TOKENS).render(values)),
      this.#component(compileTemplate(this.#templates.albumFolder, MUSIC_TOKENS).render(values)),
    ];
    const multiDisc = this.#templates.multiDiscTrackFile.trim();
    if (multiDisc && (context.discCount ?? 1) > 1) {
      // Split first, so a "/" inside a value stays in one name.
      const parts = multiDisc
        .split("/")
        .map((segment) => compileTemplate(segment, MUSIC_TOKENS).render(values).trim())
        .filter((segment) => segment.length > 0)
        .map((segment) => this.#component(segment));
      const file = parts.pop();
      if (file) return this.#named([...folders, ...parts], `${file}${context.extension}`);
    }
    return this.#named(
      folders,
      `${this.#component(compileTemplate(this.#templates.trackFile, MUSIC_TOKENS).render(values))}${context.extension}`
    );
  }

  book(context: {
    author: string;
    title: string;
    series?: string | null;
    seriesPosition?: number | null;
    edition?: string | null;
    narrator?: string | null;
    language?: string | null;
    part?: number | null;
    extension: string;
  }): NamedPath {
    const values: Record<string, TokenValue> = {
      Author: context.author,
      Series: context.series ?? null,
      SeriesPosition: context.seriesPosition ?? null,
      Title: context.title,
      Edition: context.edition ?? null,
      Language: context.language ?? null,
      Narrator: context.narrator ?? null,
      Part: context.part ?? null,
    };
    return this.#named(
      [this.#component(compileTemplate(this.#templates.authorFolder, BOOK_TOKENS).render(values))],
      `${this.#component(compileTemplate(this.#templates.bookFile, BOOK_TOKENS).render(values))}${context.extension}`
    );
  }

  audiobook(context: {
    author: string;
    title: string;
    subtitle?: string | null;
    series?: string | null;
    seriesPosition?: number | null;
    narrator?: string | null;
    year?: number | null;
    language?: string | null;
    isbn?: string | null;
    asin?: string | null;
    /** multi-file part number — when present the part-file template is used */
    part?: number | null;
    disc?: number | null;
    extension: string;
  }): NamedPath {
    const values: Record<string, TokenValue> = {
      Author: context.author,
      Series: context.series ?? null,
      SeriesPosition: context.seriesPosition ?? null,
      Title: context.title,
      Subtitle: context.subtitle ?? null,
      Narrator: context.narrator ?? null,
      Year: context.year ?? null,
      Language: context.language ?? null,
      Isbn: context.isbn ?? null,
      Asin: context.asin ?? null,
      Part: context.part ?? null,
      Disc: context.disc ?? null,
    };
    // folder template may yield multiple "/"-separated levels; empty levels (absent Series) collapse
    // The template is split first, so a slash inside a value ("11/22/63") stays in one folder.
    const folders = this.#templates.audiobookFolder
      .split("/")
      .map((seg) => compileTemplate(seg, AUDIOBOOK_TOKENS).render(values).trim())
      .filter((seg) => seg.length > 0)
      .map((seg) => this.#component(seg));
    const fileTemplate =
      context.part != null ? this.#templates.audiobookPartFile : this.#templates.audiobookFile;
    const file = this.#component(compileTemplate(fileTemplate, AUDIOBOOK_TOKENS).render(values));
    return this.#named(folders, `${file}${context.extension}`);
  }

  comic(context: {
    series: string;
    year?: number | null;
    publisher?: string | null;
    issueIdentifier: string;
    issueNumber?: number | null;
    title?: string | null;
    format?: string | null;
    extension: string;
  }): NamedPath {
    // pad a numeric issue to 3 digits (001) for stable sort in a folder; non-numeric kept verbatim
    const padded =
      context.issueNumber != null &&
      Number.isInteger(context.issueNumber) &&
      context.issueNumber >= 0
        ? String(context.issueNumber).padStart(3, "0")
        : context.issueIdentifier;
    const values: Record<string, TokenValue> = {
      Series: context.series,
      Year: context.year ?? null,
      Publisher: context.publisher ?? null,
      Issue: context.issueIdentifier,
      IssuePadded: padded,
      Title: context.title ?? null,
      Format: context.format ?? null,
    };
    return this.#named(
      [
        this.#component(
          compileTemplate(this.#templates.comicSeriesFolder, COMIC_TOKENS).render(values)
        ),
      ],
      `${this.#component(compileTemplate(this.#templates.comicIssueFile, COMIC_TOKENS).render(values))}${context.extension}`
    );
  }

  /** Adult scene or movie (TODO 258): `{Studio}/{scene or movie file}` by default. */
  adult(context: {
    kind: "scene" | "movie";
    title: string;
    studio?: string | null;
    network?: string | null;
    date?: string | null;
    performers?: string[];
    code?: string | null;
    quality?: string | null;
    releaseGroup?: string | null;
    extension: string;
  }): NamedPath {
    const performers = context.performers ?? [];
    const values: Record<string, TokenValue> = {
      Studio: context.studio ?? null,
      Network: context.network ?? null,
      Date: context.date ?? null,
      Year: context.date ? Number(context.date.slice(0, 4)) : null,
      Title: context.title,
      Performers: performers.length
        ? performers.length > 3
          ? `${performers.slice(0, 3).join(", ")} et al.`
          : performers.join(", ")
        : null,
      Code: context.code ?? null,
      Quality: context.quality ?? null,
      ReleaseGroup: context.releaseGroup ?? null,
    };
    const folder = compileTemplate(this.#templates.adultFolder, ADULT_TOKENS).render(values).trim();
    const file = compileTemplate(
      context.kind === "movie" ? this.#templates.adultMovieFile : this.#templates.adultSceneFile,
      ADULT_TOKENS
    ).render(values);
    // A studio-less item lands in an "Unknown Studio" folder rather than the library root.
    return this.#named(
      [this.#component(folder || "Unknown Studio")],
      `${this.#component(file)}${context.extension}`
    );
  }

  podcast(context: {
    show: string;
    title: string;
    date?: string | null;
    season?: number | null;
    episode?: number | null;
    extension: string;
  }): NamedPath {
    const values: Record<string, TokenValue> = {
      Show: context.show,
      Title: context.title,
      Date: context.date ?? null,
      Season: context.season ?? null,
      Episode: context.episode ?? null,
    };
    return this.#named(
      [
        this.#component(
          compileTemplate(this.#templates.podcastShowFolder, PODCAST_TOKENS).render(values)
        ),
      ],
      `${this.#component(compileTemplate(this.#templates.podcastEpisodeFile, PODCAST_TOKENS).render(values))}${context.extension}`
    );
  }

  creator(context: {
    creator: string;
    title: string;
    date?: string | null;
    mediaId: string;
    kind?: string | null;
    extension: string;
  }): NamedPath {
    const values: Record<string, TokenValue> = {
      Creator: context.creator,
      Title: context.title,
      Date: context.date ?? null,
      MediaId: context.mediaId,
      Kind: context.kind ?? null,
    };
    return this.#named(
      [
        this.#component(
          compileTemplate(this.#templates.creatorFolder, CREATOR_TOKENS).render(values)
        ),
      ],
      `${this.#component(compileTemplate(this.#templates.creatorFile, CREATOR_TOKENS).render(values))}${context.extension}`
    );
  }

  #component(name: string, library?: "movie" | "episode"): string {
    const colon = library ? this.#colon[library] : undefined;
    return sanitizeComponent(name, colon ? { ...this.#sanitize, colonPolicy: colon } : this.#sanitize);
  }

  #named(folders: string[], fileName: string): NamedPath {
    const maxPath = this.#maxPath;
    return {
      folders,
      fileName,
      fullPath(root: string): string {
        // forward-slash join regardless of host platform: targets are Linux containers, and
        // Windows Node accepts forward slashes — keeps output deterministic across dev hosts
        const joined = [root.replace(/\\/g, "/").replace(/\/+$/, ""), ...folders, fileName].join(
          "/"
        );
        return truncatePath(joined, maxPath);
      },
    };
  }
}

/** Case-fold collision detection over a set of planned names (per directory). */
export function detectCaseFoldCollisions(names: string[]): { a: string; b: string }[] {
  const seen = new Map<string, string>();
  const collisions: { a: string; b: string }[] = [];
  for (const name of names) {
    const key = caseFoldKey(name);
    const prior = seen.get(key);
    if (prior && prior !== name) collisions.push({ a: prior, b: name });
    else seen.set(key, name);
  }
  return collisions;
}
