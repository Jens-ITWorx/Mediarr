/**
 * VI048: a periodical issue is recognised by its month, "Nov 2026", not by a file name.
 * Only a real YYYY-MM date gives a label; anything else gives null and the caller shows its fallback.
 */
export function periodicalIssueMonth(publishedAt: string | null | undefined, locale = "en"): string | null {
  const m = /^(\d{4})-(\d{2})/.exec(publishedAt ?? "");
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  try {
    return new Intl.DateTimeFormat(locale, { month: "short", year: "numeric", timeZone: "UTC" }).format(
      new Date(Date.UTC(year, month - 1, 1))
    );
  } catch {
    return `${m[1]}-${m[2]}`;
  }
}
