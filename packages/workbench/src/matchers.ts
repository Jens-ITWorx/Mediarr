import path from "node:path";
import type { ParsedRelease } from "@mediarr/release-engine";
import type { TechnicalMediaInfo } from "@mediarr/storage";

/**
 * Generic cross-domain matchers for the Manual Import & Repair Workbench (M30). Each matcher is a
 * capability that proposes an identity + a CONFIDENCE built from inspectable EVIDENCE (title, year,
 * season/episode, Media Truth video/audio, duration, extension, folder context). There is ONE
 * workbench analyzer that runs the registered matchers — no per-domain import engine.
 */

export interface MatchInput {
  filePath: string;
  fileName: string;
  ext: string;
  folderName: string;
  parsed: ParsedRelease;
  media: TechnicalMediaInfo | null;
  /** number of sibling media files in the same folder (multi-file audiobook / album signal) */
  siblingCount: number;
}

export interface MatchEvidence {
  signal: string;
  detail: string;
  weight: number;
}

export interface DomainMatch {
  domain:
    "movie" | "episode" | "music" | "comic" | "audiobook" | "book" | "podcast" | "creator" | "rom";
  title: string;
  confidence: number; // 0..1
  evidence: MatchEvidence[];
  fields: Record<string, unknown>;
}

export interface WorkbenchMatcher {
  readonly domain: DomainMatch["domain"];
  match(input: MatchInput): DomainMatch | null;
}

const VIDEO_EXT = new Set([".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm", ".wmv", ".mov"]);
const AUDIO_EXT = new Set([".mp3", ".flac", ".m4a", ".m4b", ".opus", ".ogg", ".wav", ".aac"]);
const COMIC_EXT = new Set([".cbz", ".cbr", ".cb7", ".cbt"]);

/** Exact enclosure extensions accepted by the podcast acquisition pipeline. */
export const PODCAST_AUDIO_EXTENSIONS = new Set([
  ".mp3",
  ".m4a",
  ".aac",
  ".ogg",
  ".opus",
  ".flac",
  ".wav",
]);

/** Creator acquisition produces an audio or video artifact, never an audiobook container. */
export const CREATOR_MEDIA_EXTENSIONS = new Set([...VIDEO_EXT, ...PODCAST_AUDIO_EXTENSIONS]);

/**
 * File-based game formats accepted by the existing-games scanner. Directory releases are deliberately
 * excluded: a directory cannot provide the single-file identity evidence required by this analyzer.
 */
export const ROM_FILE_EXTENSIONS = new Set([
  ".iso",
  ".wbfs",
  ".rvz",
  ".nsp",
  ".xci",
  ".nsz",
  ".xcz",
  ".pkg",
  ".vpk",
  ".nds",
  ".cso",
  ".chd",
  ".gba",
  ".zip",
  ".7z",
  ".n64",
  ".z64",
  ".v64",
  ".3ds",
  ".cia",
  ".cci",
  ".sfc",
  ".smc",
  ".gbc",
  ".gb",
  ".nes",
  ".gcm",
  ".pbp",
]);

function score(evidence: MatchEvidence[]): number {
  return Math.min(
    1,
    evidence.reduce((a, e) => a + e.weight, 0)
  );
}

export const movieMatcher: WorkbenchMatcher = {
  domain: "movie",
  match(i) {
    if (i.parsed.seasons.length > 0 || i.parsed.episodes.length > 0) return null;
    if (!VIDEO_EXT.has(i.ext) && i.media?.video == null) return null;
    const ev: MatchEvidence[] = [];
    if (i.media?.video)
      ev.push({
        signal: "media-truth",
        detail: `video ${i.media.video.height ?? "?"}p`,
        weight: 0.4,
      });
    else if (VIDEO_EXT.has(i.ext)) ev.push({ signal: "extension", detail: i.ext, weight: 0.25 });
    if (i.parsed.year) ev.push({ signal: "year", detail: String(i.parsed.year), weight: 0.3 });
    if ((i.media?.durationSeconds ?? 0) > 3600)
      ev.push({
        signal: "duration",
        detail: `${Math.round((i.media!.durationSeconds ?? 0) / 60)}min`,
        weight: 0.2,
      });
    if (i.parsed.editions.length)
      ev.push({ signal: "edition", detail: i.parsed.editions.join(","), weight: 0.1 });
    // note: a bare title is NOT evidence of "movie" — a year or a feature-length duration is required
    // for confidence, so a random short video without a year falls to review rather than auto-import.
    return {
      domain: "movie",
      title: i.parsed.title || path.basename(i.fileName, i.ext),
      confidence: score(ev),
      evidence: ev,
      fields: {
        year: i.parsed.year,
        edition: i.parsed.editions[0] ?? null,
        quality: i.parsed.quality,
        representation: representationFor(i.parsed),
      },
    };
  },
};

export const episodeMatcher: WorkbenchMatcher = {
  domain: "episode",
  match(i) {
    if (i.parsed.seasons.length === 0 && i.parsed.episodes.length === 0 && !i.parsed.airDate)
      return null;
    const ev: MatchEvidence[] = [];
    if (i.parsed.episodes.length || i.parsed.airDate)
      ev.push({
        signal: "episode",
        detail: i.parsed.airDate ?? `S${i.parsed.seasons[0] ?? "?"}E${i.parsed.episodes.join("-")}`,
        weight: 0.55,
      });
    if (i.media?.video) ev.push({ signal: "media-truth", detail: "video", weight: 0.3 });
    if (i.parsed.title) ev.push({ signal: "title", detail: i.parsed.title, weight: 0.15 });
    return {
      domain: "episode",
      title: i.parsed.title || i.folderName,
      confidence: score(ev),
      evidence: ev,
      fields: {
        season: i.parsed.seasons[0] ?? null,
        episodes: i.parsed.episodes,
        airDate: i.parsed.airDate,
        quality: i.parsed.quality,
      },
    };
  },
};

export const comicMatcher: WorkbenchMatcher = {
  domain: "comic",
  match(i) {
    if (!COMIC_EXT.has(i.ext)) return null;
    const ev: MatchEvidence[] = [{ signal: "extension", detail: i.ext, weight: 0.6 }];
    const issue = /\b#?(\d{1,4})(?:\.\d+)?\b/.exec(i.fileName);
    if (issue) ev.push({ signal: "issue", detail: `#${issue[1]}`, weight: 0.3 });
    if (i.parsed.year) ev.push({ signal: "year", detail: String(i.parsed.year), weight: 0.1 });
    return {
      domain: "comic",
      title: cleanTitle(i.fileName, i.ext),
      confidence: score(ev),
      evidence: ev,
      fields: { issue: issue?.[1] ?? null, year: i.parsed.year },
    };
  },
};

export const audiobookMatcher: WorkbenchMatcher = {
  domain: "audiobook",
  match(i) {
    if (!AUDIO_EXT.has(i.ext) || i.media?.video != null) return null;
    const ev: MatchEvidence[] = [];
    if (i.ext === ".m4b") ev.push({ signal: "extension", detail: "m4b", weight: 0.5 });
    else ev.push({ signal: "audio", detail: i.media?.audio[0]?.codec ?? i.ext, weight: 0.2 });
    if ((i.media?.durationSeconds ?? 0) > 3600)
      ev.push({
        signal: "duration",
        detail: `${Math.round((i.media!.durationSeconds ?? 0) / 3600)}h`,
        weight: 0.35,
      });
    if (i.siblingCount >= 2 && i.ext !== ".m4b")
      ev.push({ signal: "multi-file", detail: `${i.siblingCount} parts`, weight: 0.25 });
    if (/\b(unabridged|narrat|audiobook|read by)\b/i.test(i.folderName + i.fileName))
      ev.push({ signal: "keyword", detail: "audiobook hint", weight: 0.2 });
    return {
      domain: "audiobook",
      title: cleanTitle(i.folderName || i.fileName, i.ext),
      confidence: score(ev),
      evidence: ev,
      fields: { multiFile: i.siblingCount >= 2 && i.ext !== ".m4b" },
    };
  },
};

export const musicMatcher: WorkbenchMatcher = {
  domain: "music",
  match(i) {
    if (!AUDIO_EXT.has(i.ext) || i.ext === ".m4b" || i.media?.video != null) return null;
    const ev: MatchEvidence[] = [
      { signal: "audio", detail: i.media?.audio[0]?.codec ?? i.ext, weight: 0.35 },
    ];
    const dur = i.media?.durationSeconds ?? 0;
    if (dur > 0 && dur < 1200)
      ev.push({ signal: "duration", detail: `${Math.round(dur)}s track`, weight: 0.25 });
    const track = /^\s*(\d{1,2})[\s.\-_]/.exec(i.fileName);
    if (track) ev.push({ signal: "track-number", detail: track[1]!, weight: 0.25 });
    if (i.ext === ".flac") ev.push({ signal: "lossless", detail: "flac", weight: 0.1 });
    return {
      domain: "music",
      title: cleanTitle(i.fileName, i.ext),
      confidence: score(ev),
      evidence: ev,
      fields: { track: track?.[1] ? Number(track[1]) : null, album: i.folderName || null },
    };
  },
};

const BOOK_EXT = new Set([".epub", ".pdf", ".mobi", ".azw3", ".azw"]);

/**
 * Books (§33). This matcher works from the FILENAME only — it is the workbench's cheap first pass over
 * thousands of candidates. The authoritative identification (EPUB OPF metadata: real title, author,
 * series, ISBN) happens in `@mediarr/books` at import time, where reading each file is justified.
 * A bare title is not evidence, so a file with no recognisable "Author - Title" shape stays low
 * confidence and lands in review rather than being filed under an invented author.
 */
export const bookMatcher: WorkbenchMatcher = {
  domain: "book",
  match(i) {
    if (!BOOK_EXT.has(i.ext)) return null;
    const ev: MatchEvidence[] = [{ signal: "extension", detail: i.ext.slice(1), weight: 0.35 }];
    const stem = path.basename(i.fileName, i.ext).replace(/[._]+/g, " ").trim();
    const segments = stem
      .split(/\s+-\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    let author: string | null = null;
    let series: string | null = null;
    let title = stem;
    if (segments.length >= 3) {
      author = segments[0]!;
      const m = segments[1]!.match(/^(.*?)[\s#]*(\d+(?:\.\d+)?)$/);
      series = m ? m[1]!.trim() || null : segments[1]!;
      title = segments.slice(2).join(" - ");
      ev.push({
        signal: "author-series-title",
        detail: `${author} / ${series ?? "?"}`,
        weight: 0.35,
      });
    } else if (segments.length === 2) {
      author = segments[0]!;
      title = segments[1]!;
      ev.push({ signal: "author-title", detail: author, weight: 0.3 });
    }
    if (i.ext === ".epub") {
      // an EPUB carries its own metadata, so identification at import time is reliable
      ev.push({ signal: "embedded-metadata-available", detail: "epub OPF", weight: 0.15 });
    }
    return {
      domain: "book",
      title,
      confidence: score(ev),
      evidence: ev,
      fields: { author, series, format: i.ext.slice(1) },
    };
  },
};

function dateHint(input: MatchInput): string | null {
  if (input.parsed.airDate) return input.parsed.airDate;
  const match = /\b((?:19|20)\d{2})[._-](0[1-9]|1[0-2])[._-]([0-3]\d)\b/.exec(input.fileName);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function cleanDatedTitle(fileName: string, ext: string): string {
  return path
    .basename(fileName, ext)
    .replace(/\s*\[[A-Za-z0-9_-]{11}\]\s*$/, "")
    .replace(/^(?:19|20)\d{2}[._-]\d{2}[._-]\d{2}\s*[-–—]\s*/, "")
    .replace(/[._]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isNamedCreatorFolder(folderName: string): boolean {
  const normalized = folderName.trim().toLocaleLowerCase("en-US");
  return normalized.length > 0 && !["creator", "creators", "media", "videos"].includes(normalized);
}

/**
 * A podcast filename does not contain its feed GUID, so it can never establish an automatic binding
 * to a particular episode. It still yields useful, explicitly selected recovery evidence, but is
 * deliberately capped below the automatic-match threshold and remains review-only.
 */
export const podcastMatcher: WorkbenchMatcher = {
  domain: "podcast",
  match(i) {
    if (!PODCAST_AUDIO_EXTENSIONS.has(i.ext) || i.media?.video != null) return null;
    const date = dateHint(i);
    if (!date) return null;
    const title = cleanDatedTitle(i.fileName, i.ext);
    if (!title) return null;
    const evidence: MatchEvidence[] = [
      { signal: "audio", detail: i.media?.audio[0]?.codec ?? i.ext, weight: 0.1 },
      { signal: "publish-date", detail: date, weight: 0.2 },
      { signal: "show-folder", detail: i.folderName, weight: 0.1 },
      { signal: "episode-title", detail: title, weight: 0.1 },
    ];
    return {
      domain: "podcast",
      title,
      confidence: Math.min(0.44, score(evidence)),
      evidence,
      fields: {
        show: i.folderName,
        date,
        season: i.parsed.seasons[0] ?? null,
        episode: i.parsed.episodes[0] ?? null,
        recovery: "review-only-without-feed-guid",
      },
    };
  },
};

/**
 * Creator files use the default naming template's bracketed YouTube id as stable local evidence.
 * A title or date alone is not enough, and even a valid id does not prove a current creator-media
 * binding. The result therefore remains review-only until a later binding workflow revalidates it.
 */
export const creatorMatcher: WorkbenchMatcher = {
  domain: "creator",
  match(i) {
    if (!CREATOR_MEDIA_EXTENSIONS.has(i.ext) || !isNamedCreatorFolder(i.folderName)) return null;
    const idMatch = /\[([A-Za-z0-9_-]{11})\]\s*$/.exec(path.basename(i.fileName, i.ext));
    if (!idMatch) return null;
    const title = cleanDatedTitle(i.fileName, i.ext);
    if (!title) return null;
    const date = dateHint(i);
    const evidence: MatchEvidence[] = [
      { signal: "provider-media-id", detail: idMatch[1]!, weight: 0.55 },
      {
        signal: i.media?.video ? "media-truth" : "extension",
        detail: i.media?.video ? "video" : i.ext,
        weight: 0.2,
      },
      { signal: "creator-folder", detail: i.folderName, weight: 0.15 },
      ...(date ? [{ signal: "publish-date", detail: date, weight: 0.1 }] : []),
    ];
    return {
      domain: "creator",
      title,
      confidence: Math.min(0.44, score(evidence)),
      evidence,
      fields: {
        creator: i.folderName,
        providerMediaId: idMatch[1],
        date,
        kind: i.media?.video ? "video" : "audio",
        recovery: "review-only-without-current-creator-binding",
      },
    };
  },
};

/**
 * A ROM extension can prove only that a selected games root contains a supported file. It cannot
 * prove title, platform, region or a game edition, so it is intentionally a review-only observation.
 */
export const romMatcher: WorkbenchMatcher = {
  domain: "rom",
  match(i) {
    if (!ROM_FILE_EXTENSIONS.has(i.ext)) return null;
    const title = cleanTitle(i.fileName, i.ext);
    if (!title) return null;
    return {
      domain: "rom",
      title,
      confidence: 0.35,
      evidence: [{ signal: "game-file-extension", detail: i.ext, weight: 0.35 }],
      fields: { extension: i.ext, recovery: "review-only-without-platform-edition-proof" },
    };
  },
};

export const DEFAULT_MATCHERS: WorkbenchMatcher[] = [
  movieMatcher,
  episodeMatcher,
  comicMatcher,
  audiobookMatcher,
  musicMatcher,
  bookMatcher,
];

/**
 * Explicitly selected recovery roots may use the additional conservative matchers. They are omitted
 * from ordinary cross-domain import analysis so a generic audio/video scan cannot be reclassified
 * as podcast, creator or game content from filename hints alone.
 */
export const SELECTED_DOMAIN_MATCHERS: WorkbenchMatcher[] = [
  ...DEFAULT_MATCHERS,
  podcastMatcher,
  creatorMatcher,
  romMatcher,
];

function representationFor(p: ParsedRelease): string {
  return p.quality.resolution ? `${p.quality.resolution}p` : "default";
}
function cleanTitle(name: string, ext: string): string {
  return path.basename(name, ext).replace(/[._]/g, " ").replace(/\s+/g, " ").trim();
}
