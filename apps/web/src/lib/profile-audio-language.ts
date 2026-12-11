/**
 * ST022: a profile's preferred audio language, expressed with the existing scoring: a custom
 * format that is exactly one language condition ("Dutch", "Flemish" …) gets a positive score in
 * the profile. Release names name Dutch, French, German … but almost never English or "the
 * original language", so those cannot be preferred from a release title and are not offered.
 */
export interface ProfileFormatRef {
  id: string;
  name: string;
  /** set by the server when the format is a single language condition */
  language?: string[] | null | undefined;
}

export const languageFormats = (formats: readonly ProfileFormatRef[]) =>
  formats.filter((format) => Array.isArray(format.language) && format.language.length > 0);

/** The language format with the highest positive score in this profile, if any. */
export function preferredAudioLanguage(
  scores: Readonly<Record<string, number>>,
  formats: readonly ProfileFormatRef[]
): { format: ProfileFormatRef; score: number } | null {
  let best: { format: ProfileFormatRef; score: number } | null = null;
  for (const format of languageFormats(formats)) {
    const score = scores[format.id] ?? 0;
    if (score > 0 && (!best || score > best.score)) best = { format, score };
  }
  return best;
}

/**
 * Sets one language format as the preference with `score` and takes the positive score away from
 * the other language formats (a negative score — a deliberate penalty — is left alone). `null`
 * clears the preference.
 */
export function withAudioLanguage(
  scores: Readonly<Record<string, number>>,
  formats: readonly ProfileFormatRef[],
  formatId: string | null,
  score: number
): Record<string, number> {
  const next: Record<string, number> = { ...scores };
  for (const format of languageFormats(formats)) {
    if (format.id === formatId) continue;
    if ((next[format.id] ?? 0) > 0) delete next[format.id];
  }
  if (formatId !== null) next[formatId] = score;
  return next;
}
