/**
 * ST017: assigning a quality profile to many titles at once from the profile editor. Titles reach a
 * quality profile through a setup (representation profile), so the operator picks a setup that
 * uses this profile and filters the titles; the change then runs through the previewed,
 * revision-checked /library/mass-edit in batches.
 */
export interface BulkAssignFilters {
  domain: "movie" | "series";
  /** "any", "none" or a setup id */
  currentSetup: string;
  tagId: string;
  yearFrom: string;
  yearTo: string;
}

export interface BulkAssignCandidates {
  setups: { id: string; name: string; updatedAt: string }[];
  allSetups: { id: string; name: string }[];
  titles: { id: string; title: string; year: number | null; currentSetupId: string | null }[];
  total: number;
  truncated: boolean;
}

const YEAR = /^\d{4}$/;

/** Year fields are empty or four digits, and a range is not reversed. */
export function bulkAssignYearProblem(filters: Pick<BulkAssignFilters, "yearFrom" | "yearTo">): boolean {
  const from = filters.yearFrom.trim();
  const to = filters.yearTo.trim();
  if ((from && !YEAR.test(from)) || (to && !YEAR.test(to))) return true;
  return Boolean(from && to && Number(from) > Number(to));
}

export function bulkAssignQueryString(filters: BulkAssignFilters): string {
  const params = new URLSearchParams({ domain: filters.domain, currentSetup: filters.currentSetup || "any" });
  if (filters.tagId) params.set("tagId", filters.tagId);
  if (filters.yearFrom.trim()) params.set("yearFrom", filters.yearFrom.trim());
  if (filters.yearTo.trim()) params.set("yearTo", filters.yearTo.trim());
  return params.toString();
}

/** Titles that would actually move: those not already on the chosen setup. */
export function titlesToMove(candidates: BulkAssignCandidates, setupId: string): string[] {
  return candidates.titles.filter((title) => title.currentSetupId !== setupId).map((title) => title.id);
}

export function parseBulkAssignCandidates(value: unknown): BulkAssignCandidates | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.setups) || !Array.isArray(raw.allSetups) || !Array.isArray(raw.titles)) return null;
  if (typeof raw.total !== "number" || typeof raw.truncated !== "boolean") return null;
  const setups = raw.setups.filter(
    (row): row is BulkAssignCandidates["setups"][number] =>
      !!row && typeof row.id === "string" && typeof row.name === "string" && typeof row.updatedAt === "string"
  );
  const allSetups = raw.allSetups.filter(
    (row): row is BulkAssignCandidates["allSetups"][number] => !!row && typeof row.id === "string" && typeof row.name === "string"
  );
  const titles = raw.titles.filter(
    (row): row is BulkAssignCandidates["titles"][number] =>
      !!row &&
      typeof row.id === "string" &&
      typeof row.title === "string" &&
      (row.year === null || typeof row.year === "number") &&
      (row.currentSetupId === null || typeof row.currentSetupId === "string")
  );
  if (setups.length !== raw.setups.length || allSetups.length !== raw.allSetups.length || titles.length !== raw.titles.length) return null;
  return { setups, allSetups, titles, total: raw.total, truncated: raw.truncated };
}
