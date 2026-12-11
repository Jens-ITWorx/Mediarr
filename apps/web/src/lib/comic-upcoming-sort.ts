/**
 * OM071: "Appearing soon" — series with an announced (future or today) store date come first,
 * soonest first; everything without one follows in title order.
 */
export function compareNextAppearance(
  a: { title: string; nextStoreDate?: string | null },
  b: { title: string; nextStoreDate?: string | null }
): number {
  const da = validDate(a.nextStoreDate);
  const db = validDate(b.nextStoreDate);
  if (da && db && da !== db) return da < db ? -1 : 1;
  if (da && !db) return -1;
  if (!da && db) return 1;
  return a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true });
}

function validDate(value: string | null | undefined): string | null {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
}

/** The YYYY-MM-DD of an announced issue, or null; the card shows it only under this sort. */
export function nextAppearanceDate(series: { nextStoreDate?: string | null }): string | null {
  return validDate(series.nextStoreDate);
}
