/**
 * OM108/OM113: how often a publication appears, when the next issue is due, and per year how many
 * of the listed issues are in, read only from the issue dates the detail page already loads.
 */

export type Cadence = "weekly" | "biweekly" | "monthly" | "bimonthly" | "quarterly";

const DAY = 86_400_000;

function sortedTimes(dates: readonly (string | null)[]): number[] {
  return dates
    .map((date) => (date ? Date.parse(date) : Number.NaN))
    .filter((at) => Number.isFinite(at))
    .sort((a, b) => a - b);
}

/** The median gap in days between consecutive issues; null with fewer than three dated issues. */
export function medianIssueGapDays(dates: readonly (string | null)[]): number | null {
  const times = sortedTimes(dates);
  if (times.length < 3) return null;
  const gaps = times.slice(1).map((at, i) => (at - times[i]!) / DAY).filter((gap) => gap > 0.5).sort((a, b) => a - b);
  if (gaps.length < 2) return null;
  const middle = Math.floor(gaps.length / 2);
  return gaps.length % 2 ? gaps[middle]! : (gaps[middle - 1]! + gaps[middle]!) / 2;
}

/** A gap read as a named rhythm; an irregular publication has none. */
export function cadenceOf(gapDays: number | null): Cadence | null {
  if (gapDays === null) return null;
  if (gapDays >= 5 && gapDays <= 9) return "weekly";
  if (gapDays >= 12 && gapDays <= 17) return "biweekly";
  if (gapDays >= 26 && gapDays <= 35) return "monthly";
  if (gapDays >= 55 && gapDays <= 66) return "bimonthly";
  if (gapDays >= 84 && gapDays <= 100) return "quarterly";
  return null;
}

/**
 * The expected date of the next issue (newest issue plus the usual gap) and whether it is more than
 * five days overdue. Null for an irregular publication.
 */
export function nextIssueExpectation(
  dates: readonly (string | null)[],
  now: number = Date.now()
): { expectedAt: number; late: boolean; cadence: Cadence } | null {
  const gap = medianIssueGapDays(dates);
  const cadence = cadenceOf(gap);
  if (gap === null || cadence === null) return null;
  const times = sortedTimes(dates);
  const expectedAt = times[times.length - 1]! + Math.round(gap) * DAY;
  return { expectedAt, late: now > expectedAt + 5 * DAY, cadence };
}

/** Per publication year, how many of the listed issues have a file. Undated issues are left out. */
export function yearSummaries(
  issues: readonly { publishedAt: string | null; fileAssetId: string | null }[]
): Map<number, { have: number; total: number }> {
  const years = new Map<number, { have: number; total: number }>();
  for (const issue of issues) {
    const year = issue.publishedAt ? Number(issue.publishedAt.slice(0, 4)) : Number.NaN;
    if (!Number.isInteger(year)) continue;
    const entry = years.get(year) ?? { have: 0, total: 0 };
    entry.total += 1;
    if (issue.fileAssetId) entry.have += 1;
    years.set(year, entry);
  }
  return years;
}

/**
 * OM112: the rhythm label for a list card, from the newest dated issues the list returns. An older
 * server without the field, too few dates or an irregular rhythm all give null, so no label shows.
 */
export function publicationCadence(dates: unknown): Cadence | null {
  if (!Array.isArray(dates)) return null;
  const valid = dates.filter((date): date is string => typeof date === "string");
  return cadenceOf(medianIssueGapDays(valid));
}
