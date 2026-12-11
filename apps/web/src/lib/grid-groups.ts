import { t } from "../i18n/messages.js";

/**
 * VI041: a library grid sorted by year reads in decades, and one sorted by date added in "this
 * week" and then months. Other sorts get no headings (a title sort follows stored sort names that
 * may differ from the visible title, so letter headings would lie).
 */
export interface GridGroup {
  key: string;
  label: string;
}

export function gridGroup(
  sort: string | undefined,
  row: { year?: number | null | undefined; addedAt?: string | null | undefined },
  locale: string,
  now: number = Date.now()
): GridGroup | null {
  if (sort === "year") {
    if (typeof row.year !== "number" || !Number.isInteger(row.year)) return { key: "none", label: t("gridGroups.noYear") };
    const decade = Math.floor(row.year / 10) * 10;
    return { key: `d${decade}`, label: t("gridGroups.decade", { decade }) };
  }
  if (sort === "added") {
    const at = row.addedAt ? Date.parse(row.addedAt) : Number.NaN;
    if (!Number.isFinite(at)) return { key: "none", label: t("gridGroups.noDate") };
    if (now - at >= 0 && now - at < 7 * 86_400_000) return { key: "week", label: t("gridGroups.thisWeek") };
    const date = new Date(at);
    const label = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(date);
    return { key: `m${date.getFullYear()}-${date.getMonth()}`, label: label.charAt(0).toUpperCase() + label.slice(1) };
  }
  return null;
}

/** The ids of the rows that start a new group, with the heading to draw above each. */
export function groupStarts<T extends { id: string }>(
  rows: readonly T[],
  groupOf: (row: T) => GridGroup | null
): Map<string, string> {
  const starts = new Map<string, string>();
  let previous: string | null = null;
  for (const row of rows) {
    const group = groupOf(row);
    if (!group) return new Map();
    if (group.key !== previous) starts.set(row.id, group.label);
    previous = group.key;
  }
  return starts;
}
