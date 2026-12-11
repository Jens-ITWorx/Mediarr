/**
 * OM105 — a periodical's issues as a cover grid per year (jaargang). Each tile carries one state:
 * downloaded, wanted, skipped (not followed) or not wanted (followed but not wanted). Issues
 * without a publication date are grouped last under an "unknown year" heading.
 */
export type PeriodicalIssueState = "downloaded" | "wanted" | "skipped" | "notWanted";

export interface CoverGridIssue {
  identityId: string;
  publishedAt: string | null;
  fileAssetId: string | null;
  wanted: boolean;
  monitored: boolean;
}

export function periodicalIssueState(issue: Pick<CoverGridIssue, "fileAssetId" | "wanted" | "monitored">): PeriodicalIssueState {
  if (issue.fileAssetId) return "downloaded";
  if (issue.wanted) return "wanted";
  return issue.monitored ? "notWanted" : "skipped";
}

export function issueYear(publishedAt: string | null): number | null {
  const year = publishedAt ? Number(publishedAt.slice(0, 4)) : Number.NaN;
  return Number.isInteger(year) && year > 0 ? year : null;
}

export function coverGridByYear<T extends CoverGridIssue>(issues: readonly T[]): { year: number | null; issues: T[] }[] {
  const groups = new Map<number | null, T[]>();
  for (const issue of issues) {
    const year = issueYear(issue.publishedAt);
    groups.set(year, [...(groups.get(year) ?? []), issue]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : b - a))
    .map(([year, list]) => ({
      year,
      // newest first within a year; undated issues keep their listed order
      issues: [...list].sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "")),
    }));
}
