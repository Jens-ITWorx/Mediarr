/**
 * FS050 — propose a series type from TMDB search facts, with the reason in words. Only a
 * suggestion: the operator keeps the select and can change it before adding.
 */
export type SeriesType = "standard" | "daily" | "anime";

export interface SeriesTypeFacts {
  genreIds?: readonly number[] | null | undefined;
  originCountry?: readonly string[] | null | undefined;
  language?: string | null | undefined;
}

/** TMDB TV genre ids. */
const ANIMATION = 16;
const NEWS = 10763;
const TALK = 10767;
const SOAP = 10766;

export type SeriesTypeReason = "animationJapan" | "talkOrNews" | "soap";

export function suggestSeriesType(
  facts: SeriesTypeFacts
): { type: Exclude<SeriesType, "standard">; reason: SeriesTypeReason } | null {
  const genres = new Set(facts.genreIds ?? []);
  const japanese =
    (facts.originCountry ?? []).includes("JP") || facts.language?.toLowerCase() === "ja";
  if (genres.has(ANIMATION) && japanese) return { type: "anime", reason: "animationJapan" };
  if (genres.has(TALK) || genres.has(NEWS)) return { type: "daily", reason: "talkOrNews" };
  if (genres.has(SOAP)) return { type: "daily", reason: "soap" };
  return null;
}
