/**
 * SN035 — search that forgives a typo or a missing accent ("dowloads", "amelie", "pokemon").
 * SN054 — a pasted release name ("Dune.Part.Two.2024.2160p.WEB-DL") becomes title and year.
 */

/** Lowercase, accents removed, punctuation as spaces. */
export function foldText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Optimal string alignment distance (a transposition counts as one edit), bounded by `max`. */
export function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  // Adjacent transpositions need only the two preceding rows.
  const limit = Math.floor(max);
  let older = new Uint32Array(b.length + 1);
  let previous = new Uint32Array(b.length + 1);
  let current = new Uint32Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) previous[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const start = Math.max(1, i - limit);
    const end = Math.min(b.length, i + limit);
    current[0] = i;
    if (start > 1) current[start - 1] = limit + 1;
    if (end < b.length) current[end + 1] = limit + 1;
    let rowMin = i;
    for (let j = start; j <= end; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        value = Math.min(value, older[j - 2]! + 1);
      current[j] = value;
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > max) return max + 1;
    const recycle = older;
    older = previous;
    previous = current;
    current = recycle;
  }
  return Math.min(max + 1, previous[b.length]!);
}

/** How many typos a search term may carry: none below four letters, one, two from eight. */
export function allowedTypos(term: string): number {
  return term.length < 4 ? 0 : term.length < 8 ? 1 : 2;
}

/** One search term matches a folded haystack: a substring, or a word (or word start) within reach. */
export function termMatches(foldedHaystack: string, term: string): boolean {
  if (!term) return true;
  if (foldedHaystack.includes(term)) return true;
  const typos = allowedTypos(term);
  if (typos === 0) return false;
  return foldedHaystack.split(" ").some((word) => {
    if (editDistance(word, term, typos) <= typos) return true;
    // a typo in the part typed so far: "dowlo" still finds "downloads"
    for (let length = term.length; length <= term.length + typos && length < word.length; length++)
      if (editDistance(word.slice(0, length), term, typos) <= typos) return true;
    return false;
  });
}

/** Every term of the query matches somewhere in the text (accents and small typos forgiven). */
export function forgivingMatch(text: string | readonly string[], query: string): boolean {
  const haystack = foldText(typeof text === "string" ? text : text.join(" "));
  const terms = foldText(query).split(" ").filter(Boolean);
  return terms.every((term) => termMatches(haystack, term));
}

export interface ReleaseNameQuery {
  title: string;
  year: number | null;
  /** an episode marker (S01E02) or season pack means a series */
  series: boolean;
}

const QUALITY_TOKEN =
  /^(2160p|1080p|1080i|720p|576p|480p|4k|uhd|hdr|hdr10|dv|dovi|web|webdl|web-dl|webrip|bluray|blu-ray|bdrip|brrip|remux|hdtv|dvdrip|x264|x265|h264|h265|hevc|avc|aac|ac3|dts|atmos|ddp|ddp5|dd5|truehd|proper|repack|internal|multi|10bit|amzn|nf|dsnp|hmax|atvp)$/i;

/**
 * SN054: read a pasted scene/release name. Null for ordinary text, so typing "dune 2021" never
 * turns into a release lookup: it needs dots or underscores as separators and a year, episode or
 * quality token that ends the title.
 */
export function parseReleaseName(raw: string): ReleaseNameQuery | null {
  const text = raw.trim();
  if (text.includes(" ") || !/[._]/.test(text)) return null;
  const tokens = text.replace(/\.(mkv|mp4|avi|nzb|torrent)$/i, "").split(/[._]+/).filter(Boolean);
  const episode = (token: string) =>
    /^s\d{1,2}(e\d{1,3})*$/i.test(token) || /^\d{1,2}x\d{2}$/i.test(token);
  let end = tokens.findIndex((token, i) => i > 0 && (QUALITY_TOKEN.test(token) || episode(token)));
  if (end === -1) end = tokens.length;
  const series = end < tokens.length && episode(tokens[end]!);
  let titleTokens = tokens.slice(0, end);
  let year: number | null = null;
  // the release year is the last year before the quality tokens ("Blade.Runner.2049.2017")
  const last = titleTokens.at(-1);
  if (titleTokens.length > 1 && last && /^(19|20)\d{2}$/.test(last)) {
    year = Number(last);
    titleTokens = titleTokens.slice(0, -1);
  }
  if ((end === tokens.length && year === null) || titleTokens.length === 0) return null;
  return { title: titleTokens.join(" "), year, series };
}

/**
 * SN050: a typed search may end in a year or a season ("dune 2021", "breaking bad s02",
 * "the bear seizoen 3"). The title is what the library search looks for; the year narrows the
 * hits, the season is understood so it does not spoil the title match. A lone year stays a title
 * ("1917"). A year that belongs to the title ("blade runner 2049") still finds it: the shorter
 * title matches, and narrowing keeps every hit when none carries that year.
 */
export interface TypedTerms {
  title: string;
  year: number | null;
  season: number | null;
}

export function splitYearAndSeason(raw: string): TypedTerms {
  let title = raw.trim().replace(/\s+/g, " ");
  let season: number | null = null;
  const seasonMatch = /\s+(?:s(\d{1,2})|(?:season|seizoen)\s+(\d{1,2}))$/i.exec(title);
  if (seasonMatch && seasonMatch.index > 0) {
    season = Number(seasonMatch[1] ?? seasonMatch[2]);
    title = title.slice(0, seasonMatch.index).trim();
  }
  let year: number | null = null;
  const yearMatch = /\s+\(?((?:19|20)\d{2})\)?$/.exec(title);
  if (yearMatch && yearMatch.index > 0) {
    year = Number(yearMatch[1]);
    title = title.slice(0, yearMatch.index).trim();
  }
  return { title, year, season };
}

/** Hits of the typed year first-class: when some hits carry that year, only those are kept. */
export function narrowByYear<T extends { year?: number | null }>(hits: readonly T[], year: number | null): T[] {
  if (year === null) return [...hits];
  const matching = hits.filter((hit) => hit.year === year);
  return matching.length > 0 ? matching : [...hits];
}

