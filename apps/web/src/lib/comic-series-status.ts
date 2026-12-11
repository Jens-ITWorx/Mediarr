import { t } from "../i18n/messages.js";

/** OM070: a comic series' run state in plain words; an unknown state says nothing. */
export function comicSeriesStatusLabel(status: string | null | undefined): string | null {
  if (status === "ongoing") return t("comicSeries.status.ongoing");
  if (status === "ended") return t("comicSeries.status.ended");
  if (status === "cancelled") return t("comicSeries.status.cancelled");
  return null;
}

/** OM070: the cover date of the newest issue, for "last issue 12 Oct 2026". */
export function latestIssueDate(issues: readonly { coverDate: string | null }[]): string | null {
  let latest: string | null = null;
  for (const { coverDate } of issues) {
    if (coverDate && /^\d{4}-\d{2}(-\d{2})?/.test(coverDate) && (latest === null || coverDate > latest)) latest = coverDate;
  }
  return latest;
}

/**
 * OM064: the main numbering first, then annuals, specials, one-shots and collections in their own
 * group under it. The order inside each group is kept.
 */
export function splitMainNumbering<T extends { issueKind: string }>(issues: readonly T[]): { main: T[]; extras: T[] } {
  const main: T[] = [];
  const extras: T[] = [];
  for (const issue of issues) (issue.issueKind === "numbered" || !issue.issueKind ? main : extras).push(issue);
  return { main, extras };
}
