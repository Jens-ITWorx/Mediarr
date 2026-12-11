/**
 * FS022 — the summary in the interface language when the provider has it; otherwise the English
 * text, marked as English so a Dutch reader knows it is not a missing translation of the UI.
 */
export function localizedOverview(
  locale: string,
  overview: string | null | undefined,
  overviewNl: string | null | undefined
): { text: string | null; englishFallback: boolean } {
  if (locale === "nl" && overviewNl) return { text: overviewNl, englishFallback: false };
  return { text: overview ?? null, englishFallback: locale === "nl" && Boolean(overview) };
}
