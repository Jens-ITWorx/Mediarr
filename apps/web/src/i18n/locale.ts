/** Interface language (master TODO 329), chosen per browser. English is the default catalog. */
export type UiLocale = "en" | "nl";
export const UI_LOCALES: readonly { id: UiLocale; label: string }[] = [
  { id: "en", label: "English" },
  { id: "nl", label: "Nederlands" },
];
const KEY = "mediarr.locale";

export function readUiLocale(): UiLocale {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === "nl" || stored === "en") return stored;
    // AU-K01: before anyone chose, a Dutch browser starts in Dutch (the first-run screen included)
    return typeof navigator !== "undefined" && /^nl/i.test(navigator.language ?? "") ? "nl" : "en";
  } catch {
    return "en";
  }
}

/** Persist the choice and reload: catalogs are resolved once per page load. */
export function setUiLocale(locale: UiLocale): boolean {
  try {
    localStorage.setItem(KEY, locale);
  } catch {
    return false;
  }
  if (typeof location !== "undefined") location.reload();
  return true;
}

/** BCP 47 tag for Intl formatting and the document language. */
export function intlLocale(locale: UiLocale): string {
  return locale === "nl" ? "nl-BE" : "en";
}
