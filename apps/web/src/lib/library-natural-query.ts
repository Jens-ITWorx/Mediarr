import { t } from "../i18n/messages.js";
import type { ListFilter, ListSearch } from "./library-list-search.js";

/** Chip text for an active subtitle filter ("nl" = with, "-nl" = without). */
export function subtitleFilterLabel(value: string): string {
  const code = value.replace(/^-/, "");
  if (!(SUBTITLE_LANGUAGES as readonly string[]).includes(code)) return value;
  const language = t(`naturalQuery.language.${code as SubtitleLanguage}`);
  return t(value.startsWith("-") ? "naturalQuery.part.withoutSubtitles" : "naturalQuery.part.withSubtitles", { language });
}

/**
 * FE115 — "search in plain language". A small deterministic parser (no AI service, no network)
 * that turns a sentence like "films uit 2024 in 4K zonder Nederlandse ondertitels" into the
 * library's existing filters. It only sets filters (navigation); it never changes anything.
 * Everything it understood is listed back, and words it could not place are reported, so the
 * operator sees exactly which filters were set.
 */
export const SUBTITLE_LANGUAGES = ["nl", "en", "fr", "de", "es", "it"] as const;
export type SubtitleLanguage = (typeof SUBTITLE_LANGUAGES)[number];

const LANGUAGE_WORDS: Record<string, SubtitleLanguage> = {
  nederlands: "nl", nederlandse: "nl", nl: "nl", dutch: "nl", vlaams: "nl", vlaamse: "nl",
  engels: "en", engelse: "en", english: "en", en: "en",
  frans: "fr", franse: "fr", french: "fr",
  duits: "de", duitse: "de", german: "de",
  spaans: "es", spaanse: "es", spanish: "es",
  italiaans: "it", italiaanse: "it", italian: "it",
};
const QUALITY_WORDS: Record<string, ListFilter> = {
  "4k": "quality-2160p", "2160p": "quality-2160p", uhd: "quality-2160p",
  "1080p": "quality-1080p", fullhd: "quality-1080p", "full-hd": "quality-1080p",
  "720p": "quality-720p", sd: "quality-sd",
};
const STOP_WORDS = new Set(["uit", "van", "in", "met", "en", "de", "het", "een", "die", "from", "of", "with", "and", "the", "a", "in", "alle", "all", "toon", "show", "mijn", "my", "titels", "titles"]);

export type UnderstoodPart =
  | { kind: "domain"; value: "movie" | "series" }
  | { kind: "year"; value: number }
  | { kind: "decade"; value: number }
  | { kind: "quality"; value: ListFilter }
  | { kind: "state"; value: ListFilter }
  | { kind: "subtitle"; value: string; assumedLanguage: boolean }
  | { kind: "genre"; value: string };

export interface NaturalQueryResult {
  domain: "movie" | "series" | null;
  search: Partial<ListSearch>;
  understood: UnderstoodPart[];
  /** words that did not map onto any filter */
  ignored: string[];
  /** a second quality/state wish that could not be combined with the first (one list filter) */
  conflicts: ListFilter[];
}

const normalize = (text: string) =>
  text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9\s-]/g, " ");

/** Pure parser. `genres` are the library's own genre facet values (exact labels to match). */
export function parseNaturalLibraryQuery(input: string, genres: readonly string[] = []): NaturalQueryResult {
  const result: NaturalQueryResult = { domain: null, search: {}, understood: [], ignored: [], conflicts: [] };
  let text = ` ${normalize(input).slice(0, 300)} `;
  const take = (pattern: RegExp): RegExpExecArray | null => {
    const match = pattern.exec(text);
    if (match) text = text.slice(0, match.index) + " " + text.slice(match.index + match[0].length);
    return match;
  };
  const setFilter = (value: ListFilter, kind: "quality" | "state") => {
    if (result.search.filter && result.search.filter !== value) {
      result.conflicts.push(value);
      return;
    }
    result.search.filter = value;
    result.understood.push(kind === "quality" ? { kind: "quality", value } : { kind: "state", value });
  };

  // subtitles first: "zonder nederlandse ondertitels" / "without dutch subtitles" / "met ondertitels"
  const subtitle = take(/\s(zonder|without|geen|no|met|with)\s+(?:([a-z]+)\s+)?(?:ondertitels?|ondertiteling|subtitles?|subs)\s/);
  if (subtitle) {
    const negative = ["zonder", "without", "geen", "no"].includes(subtitle[1]!);
    const language = subtitle[2] ? LANGUAGE_WORDS[subtitle[2]] : undefined;
    if (subtitle[2] && !language) result.ignored.push(subtitle[2]);
    const value = `${negative ? "-" : ""}${language ?? "nl"}`;
    result.search.subtitle = value;
    result.understood.push({ kind: "subtitle", value, assumedLanguage: !language });
  }
  // watch state: "niet gezien" before "gezien"
  if (take(/\s(niet gezien|ongezien|unwatched|not watched)\s/)) setFilter("unwatched", "state");
  else if (take(/\s(half gezien|deels gezien|partially watched|partial)\s/)) setFilter("partial", "state");
  else if (take(/\s(gezien|bekeken|watched)\s/)) setFilter("watched", "state");
  if (take(/\s(ontbrekend|ontbrekende|missing|ontbreekt)\s/)) setFilter("missing", "state");
  // domain
  if (take(/\s(films?|movies?)\s/)) result.domain = "movie";
  else if (take(/\s(series|shows?|tv)\s/)) result.domain = "series";
  if (result.domain) result.understood.push({ kind: "domain", value: result.domain });
  // decade: "jaren 80", "80s", "1980s"
  const decade = take(/\s(?:jaren\s+(\d{2})|(\d{2})s|((?:19|20)\d0)s)\s/);
  if (decade) {
    const raw = decade[1] ?? decade[2];
    const value = decade[3] ? Number(decade[3]) : Number(raw) >= 30 ? 1900 + Number(raw) : 2000 + Number(raw);
    if (value >= 1900 && value <= 2090) {
      result.search.decade = value;
      result.understood.push({ kind: "decade", value });
    }
  }
  const year = take(/\s((?:18|19|20|21)\d{2})\s/);
  if (year) {
    const value = Number(year[1]);
    if (value >= 1870 && value <= 2200) {
      result.search.year = value;
      result.understood.push({ kind: "year", value });
    }
  }
  for (const token of text.split(/\s+/).filter(Boolean)) {
    const quality = QUALITY_WORDS[token];
    if (quality) {
      setFilter(quality, "quality");
      continue;
    }
    const genre = genres.find((name) => normalize(name).trim() === token);
    if (genre && !result.search.genre) {
      result.search.genre = genre;
      result.understood.push({ kind: "genre", value: genre });
      continue;
    }
    if (!STOP_WORDS.has(token)) result.ignored.push(token);
  }
  // resolution tiers exist for movies only
  if (result.domain === "series" && result.search.filter?.startsWith("quality-")) {
    result.conflicts.push(result.search.filter);
    result.understood = result.understood.filter((part) => part.kind !== "quality");
    delete result.search.filter;
  }
  return result;
}
