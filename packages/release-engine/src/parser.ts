/**
 * Release title parser — clean-room, ecosystem-grade grammar. The donor parser's fixture-proven
 * defects (fixtures/donor/release-parser.json §defects) are FIXED here by design:
 *  1. year = the LAST year-like token ("Blade.Runner.2049.2017" → 2017);
 *  2. NxN needs a 2-3 digit episode ("4x4" is not S04E04, "1x05" is);
 *  3. dotted "Season.3" parses (separators normalize first);
 *  4. absolute anime numbering + bracket release groups parse;
 *  5. daily dates parse;
 *  6. REAL is detected case-sensitively (Sonarr semantics), unlike bare proper/repack words.
 */

export interface ParsedQuality {
  source: "remux" | "bluray" | "webdl" | "webrip" | "hdtv" | "dvd" | "sdtv" | "cam" | "telesync" | "unknown";
  resolution: 2160 | 1080 | 720 | 576 | 480 | null;
}

export interface ParsedRelease {
  /** cleaned series/movie title portion (best effort) */
  title: string;
  year: number | null;
  seasons: number[];
  episodes: number[];
  absoluteEpisodes: number[];
  airDate: string | null; // YYYY-MM-DD for daily shows
  isFullSeason: boolean;
  isMultiSeason: boolean;
  isCompleteSeries: boolean;
  quality: ParsedQuality;
  videoCodec: string | null;
  audioCodecs: string[];
  hdr: string[]; // ["DV","HDR10+"] etc.
  languages: string[];
  editions: string[]; // directors-cut, extended, imax, ...
  proper: boolean;
  repack: boolean;
  real: boolean;
  version: number | null; // anime v2/v3
  releaseGroup: string | null;
}

const YEAR_RE = /\b(19\d{2}|20\d{2})\b/g;
const SEASON_EP_RE = /\bS(\d{1,2})(?:[.\s]?E(\d{1,3})(?:v\d)?((?:[-.\s]?E?\d{1,3})*))?(?:v\d)?\b/i;
const MULTI_SEASON_RE = /\bS(\d{1,2})[-\s]?S(\d{1,2})\b|\bSeason\s?(\d{1,2})\s?-\s?(\d{1,2})\b/i;
const SEASON_WORD_RE = /\bSeason\s?(\d{1,2})\b/i;
const X_FORMAT_RE = /\b(\d{1,2})x(\d{2,3})\b/i; // episode needs ≥2 digits — kills the 4x4 trap
const DAILY_RE = /\b(19\d{2}|20\d{2})[.\-\s](\d{2})[.\-\s](\d{2})\b/;
const COMPLETE_SERIES_RE = /\b(complete\s?(series|collection)|collection\s?complete)\b/i;
const FULL_SEASON_HINT_RE = /\b(complete|full\s?season)\b/i;
const BRACKET_GROUP_RE = /^\[([^\]]+)\]/;
const TRAILING_GROUP_RE = /-\s?([A-Za-z0-9][A-Za-z0-9._]*?)(?:\s*\[[0-9A-F]{6,8}\])?$/i;
const VERSION_RE = /(?:\d|\b)v(\d)\b/i; // E12v2 has no word boundary before the v
const ABSOLUTE_RE = /(?:^|[\s.\-_])(\d{2,4})(?:\s?(?:END|FIN))?(?=[\s.\-_(\[]|$)/;

const SOURCES: [ParsedQuality["source"], RegExp][] = [
  ["remux", /\bremux\b/i],
  ["bluray", /\b(blu-?ray|bd-?rip|br-?rip|bdmv)\b/i],
  // WEB-Rip before the bare WEB tag: "WEB-Rip"/"WEB.Rip" is a WEBRip, not a WEB-DL
  ["webrip", /\bweb[-.\s]?rip\b/i],
  ["webdl", /\bweb[-.\s]?dl\b|\bweb\b(?![a-z])/i],
  ["hdtv", /\b(hdtv|pdtv)\b/i],
  ["dvd", /\b(dvd-?rip|dvd|ntsc|pal)\b/i],
  ["sdtv", /\bsdtv\b/i],
  ["telesync", /\b(telesync|hd-?ts|\bts\b|telecine|\btc\b)\b/i],
  ["cam", /\b(cam-?rip|hdcam|\bcam\b)\b/i],
];

const CODECS: [string, RegExp][] = [
  ["x265", /\b(x265|hevc|h[.\s]?265)\b/i],
  ["x264", /\b(x264|h[.\s]?264|avc)\b/i],
  ["av1", /\bav1\b/i],
  ["xvid", /\bxvid\b/i],
  ["mpeg2", /\bmpeg-?2\b/i],
];

const AUDIO: [string, RegExp][] = [
  ["truehd-atmos", /\btrue-?hd[.\s]?atmos\b/i],
  ["atmos", /\batmos\b/i],
  ["truehd", /\btrue-?hd(?![a-z])/i],
  ["dts-hd-ma", /\bdts[-.\s]?hd[-.\s]?ma\b/i],
  ["dts-x", /\bdts[-.\s]?x\b/i],
  ["dts", /\bdts(?![a-z])/i],
  ["eac3", /\b(e-?ac-?3|ddp|dd\+)(?![a-z])/i],
  ["ac3", /\b(ac-?3|dd[25][.\s]?[01]|dolby[.\s]?digital)(?![a-z])/i],
  ["flac", /\bflac(?![a-z])/i],
  ["aac", /\baac(?![a-z])/i],
  ["opus", /\bopus\b/i],
  ["mp3", /\bmp3\b/i],
];

const HDR_FORMATS: [string, RegExp][] = [
  ["DV", /\b(dv|dovi|dolby[.\s]?vision)\b/i],
  ["HDR10+", /\bhdr10(\+|plus(?![a-z0-9]))/i],
  ["HDR10", /\bhdr10(?![+a-z0-9])/i],
  ["HDR", /\bhdr\b/i],
  ["HLG", /\bhlg\b/i],
];

const EDITIONS: [string, RegExp][] = [
  ["directors-cut", /\bdirectors?[.\s]?cut\b/i],
  ["extended", /\bextended\b/i],
  ["theatrical", /\btheatrical\b/i],
  ["unrated", /\bunrated\b/i],
  ["uncut", /\buncut\b/i],
  ["imax", /\bimax\b/i],
  ["remastered", /\b(remaster(ed)?|restored)\b/i],
  ["criterion", /\bcriterion\b/i],
  ["special-edition", /\bspecial[.\s]?edition\b/i],
  ["ultimate", /\bultimate[.\s]?(cut|edition)\b/i],
];

const LANGUAGE_TAGS: Record<string, string> = {
  multi: "multi",
  vostfr: "vostfr",
  vff: "french",
  vfq: "french",
  truefrench: "french",
  french: "french",
  german: "german",
  italian: "italian",
  spanish: "spanish",
  castellano: "spanish",
  latino: "spanish",
  dutch: "dutch",
  flemish: "dutch",
  russian: "russian",
  korean: "korean",
  japanese: "japanese",
  mandarin: "chinese",
  cantonese: "chinese",
  chinese: "chinese",
  hindi: "hindi",
  danish: "danish",
  swedish: "swedish",
  norwegian: "norwegian",
  finnish: "finnish",
  polish: "polish",
  portuguese: "portuguese",
  brazilian: "portuguese",
  english: "english",
  "dual audio": "dual-audio",
  dubbed: "dubbed",
};
const LANGUAGE_RE = new RegExp(`\\b(${Object.keys(LANGUAGE_TAGS).join("|")})\\b`, "gi");

export function parseRelease(rawTitle: string): ParsedRelease {
  const original = rawTitle.trim();
  let work = original;

  // bracket-prefixed release group ([SubsPlease] ...)
  let releaseGroup: string | null = null;
  const bracketMatch = work.match(BRACKET_GROUP_RE);
  if (bracketMatch) {
    releaseGroup = bracketMatch[1]!;
    work = work.slice(bracketMatch[0].length).trim();
  }
  // strip trailing [hash]/[metadata] blocks
  work = work.replace(/\s*\[[^\]]*\]\s*$/g, "").trim();

  const normalized = work.replace(/[._]/g, " ");

  // --- episode structure ----------------------------------------------------
  let seasons: number[] = [];
  let episodes: number[] = [];
  let absoluteEpisodes: number[] = [];
  let airDate: string | null = null;
  let isFullSeason = false;
  let isMultiSeason = false;
  let isCompleteSeries = false;
  let structureMatch: { index: number; length: number } | null = null;

  const daily = normalized.match(DAILY_RE);
  const multiSeason = normalized.match(MULTI_SEASON_RE);
  const seasonEp = normalized.match(SEASON_EP_RE);
  const xFormat = normalized.match(X_FORMAT_RE);
  const seasonWord = normalized.match(SEASON_WORD_RE);

  if (daily && !seasonEp) {
    const [, y, m, d] = daily;
    const month = Number(m);
    const day = Number(d);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      airDate = `${y}-${m}-${d}`;
      structureMatch = { index: daily.index!, length: daily[0].length };
    }
  }

  if (!airDate && multiSeason) {
    const start = Number(multiSeason[1] ?? multiSeason[3]);
    const end = Number(multiSeason[2] ?? multiSeason[4]);
    if (end > start) {
      for (let s = start; s <= end; s++) seasons.push(s);
      isMultiSeason = true;
      isFullSeason = true;
      structureMatch = { index: multiSeason.index!, length: multiSeason[0].length };
    }
  }

  if (!airDate && !isMultiSeason && seasonEp) {
    seasons = [Number(seasonEp[1])];
    structureMatch = { index: seasonEp.index!, length: seasonEp[0].length };
    if (seasonEp[2] != null) {
      const start = Number(seasonEp[2]);
      episodes = [start];
      const tail = seasonEp[3] ?? "";
      if (/^\s?-/.test(tail)) {
        // hyphen marks an inclusive range: "-E03" / "-03"
        const rangeEnd = tail.match(/(\d{1,3})\s*$/);
        if (rangeEnd) {
          const end = Number(rangeEnd[1]);
          if (end > start && end - start < 40) {
            for (let e = start + 1; e <= end; e++) episodes.push(e);
          }
        }
      } else {
        // chained explicit list: "E02E03" — not necessarily contiguous
        const chained = [...tail.matchAll(/E(\d{1,3})/gi)].map((m) => Number(m[1]));
        episodes.push(...chained);
      }
    } else {
      isFullSeason = true;
    }
  } else if (!airDate && !isMultiSeason && !seasonEp && xFormat) {
    seasons = [Number(xFormat[1])];
    episodes = [Number(xFormat[2])];
    structureMatch = { index: xFormat.index!, length: xFormat[0].length };
  } else if (!airDate && !isMultiSeason && !seasonEp && !xFormat && seasonWord) {
    seasons = [Number(seasonWord[1])];
    isFullSeason = true;
    structureMatch = { index: seasonWord.index!, length: seasonWord[0].length };
  }

  if (COMPLETE_SERIES_RE.test(normalized)) {
    isCompleteSeries = true;
    isFullSeason = true;
  }

  // --- year: LAST year-like token wins (defect fix #1) ----------------------
  const yearMatches = [...normalized.matchAll(YEAR_RE)].filter((m) => {
    // ignore a year token that is actually the daily-date year
    return !(airDate && m.index === (daily?.index ?? -1));
  });
  const lastYear = yearMatches.at(-1);
  const year = lastYear ? Number(lastYear[1]) : null;
  if (!isCompleteSeries && seasons.length === 0 && episodes.length === 0 && !airDate) {
    const hint = normalized.match(FULL_SEASON_HINT_RE);
    // A hint word in front of the year belongs to the title ("A Complete Unknown 2024").
    if (hint && !(lastYear && hint.index! < lastYear.index!)) isFullSeason = true;
  }

  // --- quality --------------------------------------------------------------
  let resolution: ParsedQuality["resolution"] = null;
  if (/\b(2160p|4k|uhd)\b/i.test(normalized)) resolution = 2160;
  else if (/\b1080[pi]\b/i.test(normalized)) resolution = 1080;
  else if (/\b720p\b/i.test(normalized)) resolution = 720;
  else if (/\b576p\b/i.test(normalized)) resolution = 576;
  else if (/\b480p\b/i.test(normalized)) resolution = 480;

  // --- flags/codecs/etc -----------------------------------------------------
  const videoCodec = CODECS.find(([, re]) => re.test(normalized))?.[0] ?? null;
  const audioCodecs = dedupePreserve(AUDIO.filter(([, re]) => re.test(normalized)).map(([n]) => n));
  const hdr = collapseHdr(HDR_FORMATS.filter(([, re]) => re.test(normalized)).map(([n]) => n));
  const editions = EDITIONS.filter(([, re]) => re.test(normalized)).map(([n]) => n);


  const proper = /\bproper\b/i.test(normalized);
  const repack = /\brepack\d?\b/i.test(normalized);
  const real = /\bREAL\b/.test(work); // case-sensitive on the pre-normalized text (Sonarr semantics)
  const versionMatch = normalized.match(VERSION_RE);
  const version = versionMatch ? Number(versionMatch[1]) : null;

  // --- trailing release group ----------------------------------------------
  if (!releaseGroup) {
    const groupMatch = work.match(TRAILING_GROUP_RE);
    if (groupMatch && !isKnownToken(groupMatch[1]!)) releaseGroup = groupMatch[1]!;
  }

  // --- title extraction -----------------------------------------------------
  let titleEnd = structureMatch?.index ?? normalized.length;
  // for movies: title ends before the year token
  if (!structureMatch && lastYear?.index !== undefined) titleEnd = Math.min(titleEnd, lastYear.index);
  // otherwise stop at the first tech token
  const anchors = [structureMatch?.index, lastYear?.index].filter((index): index is number => index !== undefined);
  const firstTech = findFirstTechToken(normalized, anchors.length ? Math.min(...anchors) : null);
  if (firstTech !== -1) titleEnd = Math.min(titleEnd, firstTech);

  // Languages are release tags: a language word inside the title ("The French Dispatch") is not one.
  const languages = new Set<string>();
  const tagSpace = titleEnd < normalized.length ? normalized.slice(titleEnd) : normalized;
  for (const m of tagSpace.matchAll(LANGUAGE_RE)) {
    languages.add(LANGUAGE_TAGS[m[1]!.toLowerCase()]!);
  }
  if (/\bdual[.\s-]?audio\b/i.test(normalized)) languages.add("dual-audio");
  const title = normalized
    .slice(0, titleEnd)
    .replace(/[-([{\s]+$/, "")
    .trim();

  // The source is a release tag: with a year or episode marker to anchor the title, a source word
  // inside the title ("Charlotte's Web 2006 720p HDTV") is not one. Unanchored names keep the
  // whole-name reading, since their title boundary is itself a guess.
  const sourceSpace =
    structureMatch !== null || lastYear !== undefined ? normalized.slice(titleEnd) : normalized;
  let source: ParsedQuality["source"] = "unknown";
  for (const [name, re] of SOURCES) {
    if (re.test(sourceSpace)) {
      source = name;
      break;
    }
  }

  // --- absolute numbering (anime): only without SxxExx/date structure -------
  let finalTitle = title;
  const animeShaped = bracketMatch !== null || /\s-\s\d{2,4}(?:v\d)?(?:\s|$)/.test(normalized);
  if (seasons.length === 0 && episodes.length === 0 && !airDate && !isFullSeason && (year == null || animeShaped)) {
    const searchSpace = firstTech === -1 ? normalized : normalized.slice(0, firstTech);
    const withoutYear = year != null ? searchSpace.replace(new RegExp(`\\b${year}\\b`), " ") : searchSpace;
    const abs = withoutYear.match(ABSOLUTE_RE);
    if (abs && title.length > 0) {
      const value = Number(abs[1]);
      if (value >= 1 && value <= 2500) {
        absoluteEpisodes = [value];
        finalTitle = title.replace(new RegExp(`[\\s\\-–]+0*${value}$`), "").trim();
      }
    }
  }

  return {
    title: finalTitle,
    year,
    seasons,
    episodes,
    absoluteEpisodes,
    airDate,
    isFullSeason,
    isMultiSeason,
    isCompleteSeries,
    quality: { source, resolution },
    videoCodec,
    audioCodecs,
    hdr,
    languages: [...languages],
    editions,
    proper,
    repack,
    real,
    version,
    releaseGroup,
  };
}

// The token must end where it ends: "proper" is not "Property", "multi" is not "Multiverse".
const TECH_TOKEN_SOURCE =
  "\\b(2160p|1080[pi]|720p|576p|480p|4k|uhd|remux|blu-?ray|bd-?rip|br-?rip|web[-.\\s]?dl|web-?rip|web|hdtv|pdtv|sdtv|dvd-?rip|dvd|x26[45]|h\\.?26[45]|hevc|av1|xvid|aac|ac-?3|dts|flac|mp3|true-?hd|atmos|multi|vostfr|proper|repack|complete|extended|unrated|remastered|remaster)(?![a-z])";
const TECH_TOKEN_RE = new RegExp(TECH_TOKEN_SOURCE, "i");
/** Tech tokens that are also ordinary title words. */
const TITLE_WORD_TOKEN_RE = /^(web|atmos|multi|proper|complete|extended|unrated)$/i;

/**
 * Where the technical part of the name starts. In front of the year or the episode marker an
 * ordinary word is a title word ("A Complete Unknown 2024", "Extended Family S01E01").
 */
function findFirstTechToken(text: string, anchor: number | null): number {
  for (const match of text.matchAll(new RegExp(TECH_TOKEN_SOURCE, "gi"))) {
    if (anchor !== null && match.index < anchor && TITLE_WORD_TOKEN_RE.test(match[1]!)) continue;
    return match.index;
  }
  return -1;
}

function isKnownToken(candidate: string): boolean {
  return TECH_TOKEN_RE.test(candidate) || /^\d{3,4}p?$/i.test(candidate);
}

function dedupePreserve(items: string[]): string[] {
  // drop weaker matches subsumed by stronger ones (truehd-atmos ⊃ atmos ⊃ truehd)
  const set = new Set(items);
  if (set.has("truehd-atmos")) {
    set.delete("atmos");
    set.delete("truehd");
  }
  if (set.has("dts-hd-ma") || set.has("dts-x")) set.delete("dts");
  if (set.has("eac3")) set.delete("ac3");
  return [...set];
}

function collapseHdr(formats: string[]): string[] {
  const set = new Set(formats);
  if (set.has("HDR10+") || set.has("HDR10")) set.delete("HDR");
  return [...set];
}
