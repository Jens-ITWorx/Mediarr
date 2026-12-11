/**
 * OM063 — the comics "Fetch covers" job: its live state and its report, read from the durable
 * job. A report that does not have the expected shape is treated as unknown, never as zero.
 */
export interface ComicArtworkSweepReport {
  considered: number;
  covered: number;
  noCover: number;
  failed: number;
  remaining: number;
  skipped: "no-provider" | null;
}

export interface ComicArtworkSweepJob {
  id: string;
  status: string;
  progress: { current: number; total: number } | null;
  report: unknown;
  finishedAt: string | null;
}

const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function parseComicArtworkSweepReport(value: unknown): ComicArtworkSweepReport | null {
  if (!value || typeof value !== "object") return null;
  const report = value as Record<string, unknown>;
  if (!["considered", "covered", "noCover", "failed", "remaining"].every((key) => count(report[key]))) return null;
  if (report.skipped !== null && report.skipped !== "no-provider") return null;
  return report as unknown as ComicArtworkSweepReport;
}

export function comicArtworkSweepActive(job: Pick<ComicArtworkSweepJob, "status"> | null | undefined): boolean {
  return job?.status === "queued" || job?.status === "running";
}
