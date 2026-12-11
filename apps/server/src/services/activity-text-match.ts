/**
 * OP023: the Activity search box understands an episode code (S01E03, 1x03) and a year ("(2021)")
 * instead of only free text. Release names write the same thing many ways — "Show.S01E03",
 * "show 1x03", "Dune (2021)", "Dune.2021.2160p" — so both sides are normalised before comparing.
 */

const EPISODE = /\b(?:s(\d{1,2})\s*e(\d{1,3})|(\d{1,2})x(\d{1,3}))\b/gi;
const YEAR = /\(?\b((?:19|20)\d{2})\b\)?/g;

/** Lower-case, dots/underscores/dashes become spaces, and every episode form becomes `s01e03`. */
export function normaliseActivityText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[._\-[\]]+/g, " ")
    .replace(EPISODE, (_match, s1?: string, e1?: string, s2?: string, e2?: string) => {
      const season = Number(s1 ?? s2);
      const episode = Number(e1 ?? e2);
      return `s${String(season).padStart(2, "0")}e${String(episode).padStart(2, "0")}`;
    })
    .replace(/\s+/g, " ")
    .trim();
}

interface ParsedNeedle {
  episodes: string[];
  years: string[];
  words: string[];
}

export function parseActivityNeedle(needle: string): ParsedNeedle {
  const normalised = normaliseActivityText(needle);
  const episodes = [...normalised.matchAll(/\bs\d{2}e\d{2,3}\b/g)].map((match) => match[0]);
  const withoutEpisodes = normalised.replace(/\bs\d{2}e\d{2,3}\b/g, " ");
  const years = [...withoutEpisodes.matchAll(YEAR)].map((match) => match[1]!);
  const words = withoutEpisodes
    .replace(YEAR, " ")
    .replace(/[()]/g, " ")
    .split(" ")
    .filter(Boolean);
  return { episodes, years, words };
}

/**
 * True when every part of the needle is in the haystack: each episode code and year as its own
 * token, the remaining words as one phrase (so "the office" does not match "office the").
 * A needle without episode or year falls back to the plain substring rule used before.
 */
export function activityTextMatches(haystack: string, needle: string): boolean {
  const plain = needle.trim().toLowerCase();
  if (!plain) return true;
  const parsed = parseActivityNeedle(needle);
  if (parsed.episodes.length === 0 && parsed.years.length === 0)
    return haystack.toLowerCase().includes(plain) || normaliseActivityText(haystack).includes(normaliseActivityText(needle));
  const hay = ` ${normaliseActivityText(haystack).replace(/[()]/g, " ")} `;
  for (const episode of parsed.episodes) if (!hay.includes(` ${episode} `)) return false;
  for (const year of parsed.years) if (!hay.includes(` ${year} `)) return false;
  const phrase = parsed.words.join(" ");
  return phrase === "" || hay.includes(phrase);
}
