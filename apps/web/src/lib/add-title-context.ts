import { t } from "../i18n/messages.js";

/**
 * FS059: a working title such as "Untitled Annabelle Film" or "Project X (TBA)". Such a name tends
 * to change before release, which later breaks folder names and searches, so the add flow warns.
 */
export function isProvisionalTitle(title: string): boolean {
  const value = title.trim();
  return (
    /\buntitled\b/i.test(value) ||
    /\b(tba|tbd|tbc)\b/i.test(value) ||
    /\b(working title|naamloos|zonder titel)\b/i.test(value) ||
    /^(project|projet)\s+\S+$/i.test(value)
  );
}

interface HitLike {
  tmdbId: string;
  title: string;
  originalTitle: string | null;
  year: number | null;
  language: string | null;
  date?: string | null | undefined;
  originCountry?: string[] | undefined;
}

const key = (title: string) => title.trim().toLocaleLowerCase();

/**
 * FS053: candidates with the same (or same original) title get a context line — release date,
 * original language and country — so Dune (1984) and Dune (2021) are chosen on facts, not on feel.
 * Only what the search returned is shown; a hit without a namesake gets nothing.
 */
export function namesakeContext(hits: readonly HitLike[], kind: "movie" | "series"): Map<string, string> {
  const counts = new Map<string, number>();
  for (const hit of hits) counts.set(key(hit.title), (counts.get(key(hit.title)) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const hit of hits) {
    if ((counts.get(key(hit.title)) ?? 0) < 2) continue;
    const parts = [t(kind === "movie" ? "addContext.movie" : "addContext.series")];
    if (hit.date && /^\d{4}-\d{2}-\d{2}/.test(hit.date)) parts.push(hit.date.slice(0, 10));
    else if (hit.year) parts.push(String(hit.year));
    if (hit.language) parts.push(t("addContext.language", { language: hit.language.toUpperCase() }));
    if (hit.originCountry?.length) parts.push(hit.originCountry.join(", "));
    if (hit.originalTitle && key(hit.originalTitle) !== key(hit.title)) parts.push(hit.originalTitle);
    out.set(hit.tmdbId, parts.join(" · "));
  }
  return out;
}
