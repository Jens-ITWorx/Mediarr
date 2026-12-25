import path from "node:path";

/**
 * Typed companion-asset classification. Unknown files are classified as "unknown" and preserved
 * by policy — they never vanish silently (SECOND_PASS_AUDIT P1 §7).
 */
export type SidecarKind =
  | "subtitle"
  | "nfo"
  | "artwork"
  | "cue"
  | "chapters"
  | "playlist"
  | "trailer"
  | "sample"
  | "extra"
  | "unknown";

export interface SidecarClassification {
  kind: SidecarKind;
  /** for subtitles: ISO-ish language token parsed from the filename, e.g. "en" */
  language: string | null;
  forced: boolean;
  hearingImpaired: boolean;
}

const SUBTITLE_EXT = new Set([".srt", ".ass", ".ssa", ".sub", ".vtt", ".idx", ".sup"]);
const ARTWORK_NAMES =
  /^(poster|folder|cover|fanart|banner|logo|clearart|thumb|backdrop|landscape|disc|discart)(\d+)?$/i;
const ARTWORK_EXT = new Set([".jpg", ".jpeg", ".png", ".tbn", ".webp"]);
const PLAYLIST_EXT = new Set([".m3u", ".m3u8", ".pls"]);
const VIDEO_EXT = new Set([".mkv", ".mp4", ".avi", ".mov", ".wmv", ".m4v"]);

export function classifySidecar(fileName: string): SidecarClassification {
  const base = path.basename(fileName);
  const ext = path.extname(base).toLowerCase();
  const stem = base.slice(0, base.length - ext.length);
  const none: SidecarClassification = {
    kind: "unknown",
    language: null,
    forced: false,
    hearingImpaired: false,
  };

  if (SUBTITLE_EXT.has(ext)) {
    // "Movie (2020).en.forced.srt" — trailing dot-tokens carry language/forced/sdh flags
    const tokens = stem
      .split(".")
      .slice(1)
      .map((t) => t.toLowerCase());
    let language: string | null = null;
    let forced = false;
    let hearingImpaired = false;
    for (const token of tokens) {
      if (token === "forced") forced = true;
      else if (token === "sdh" || token === "hi" || token === "cc") hearingImpaired = true;
      else if (/^[a-z]{2,3}(-[a-z]{2})?$/.test(token)) language = token;
    }
    return { kind: "subtitle", language, forced, hearingImpaired };
  }

  if (ext === ".nfo") return { ...none, kind: "nfo" };
  if (ext === ".cue") return { ...none, kind: "cue" };
  if (ARTWORK_EXT.has(ext) && ARTWORK_NAMES.test(stem)) return { ...none, kind: "artwork" };
  if (PLAYLIST_EXT.has(ext)) return { ...none, kind: "playlist" };
  if (ext === ".xml" && /chapters?$/i.test(stem)) return { ...none, kind: "chapters" };

  if (VIDEO_EXT.has(ext)) {
    if (/\bsample\b/i.test(stem)) return { ...none, kind: "sample" };
    if (/\btrailer\b/i.test(stem)) return { ...none, kind: "trailer" };
    if (/\b(behind.?the.?scenes|deleted.?scenes?|featurette|interview|extra)\b/i.test(stem)) {
      return { ...none, kind: "extra" };
    }
  }

  return none;
}

/**
 * Kodi names a title's own artwork "<title>-poster.jpg", "<title>-fanart.jpg", "<title>-thumb.jpg".
 * `suffix` is what follows the media file's stem; true when it is such an artwork suffix.
 */
export function isTitleArtworkSuffix(suffix: string): boolean {
  if (!suffix.startsWith("-")) return false;
  const ext = path.extname(suffix).toLowerCase();
  return ARTWORK_EXT.has(ext) && ARTWORK_NAMES.test(suffix.slice(1, suffix.length - ext.length));
}

/**
 * S21 — true when `sidecarName` continues `stem` at a "." / "-" / " " boundary (or equals it):
 * "Show.S01E01.en.srt" continues "Show.S01E01" but not "Show.S01E0".
 */
export function continuesStem(sidecarName: string, stem: string): boolean {
  if (!stem || !sidecarName.startsWith(stem)) return false;
  const next = sidecarName.charAt(stem.length);
  return next === "" || next === "." || next === "-" || next === " ";
}

/**
 * S21 — the owner of a sidecar among candidate media files: the LONGEST source stem the sidecar
 * name continues at a boundary. Never the first prefix match.
 */
export function sidecarOwner<T extends { sourcePath: string }>(
  sidecarName: string,
  candidates: readonly T[]
): T | undefined {
  let best: { candidate: T; length: number } | undefined;
  for (const candidate of candidates) {
    const stem = path.basename(candidate.sourcePath, path.extname(candidate.sourcePath));
    if (!continuesStem(sidecarName, stem)) continue;
    if (!best || stem.length > best.length) best = { candidate, length: stem.length };
  }
  return best?.candidate;
}
