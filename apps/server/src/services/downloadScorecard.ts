import type { Db } from "@mediarr/database";
import { hideAdultRef, hidePrivateCorrelation } from "./adultScope.js";

/**
 * FE055: per download client and per tracker (indexer), how the grabs of the last 30 days went:
 * how many imported, how many failed, the typical time from grab to finished download and, where
 * the client reported the size, the average speed. Read-only and local; nothing calls a client.
 */

const DAY = 86_400_000;
export const SCORECARD_WINDOW_DAYS = 30;
const MAX_GRABS = 5000;
const FAILED = new Set(["failed", "abandoned", "reconciliation_required"]);
const DONE = new Set(["completed", "imported"]);

export interface ScorecardGrab {
  id: string;
  status: string;
  grabbed_at: string;
  completed_at: string | null;
  failure_reason: string | null;
  sizeBytes: number | null;
}

export interface ScorecardRow {
  id: string;
  name: string;
  grabs: number;
  imported: number;
  failed: number;
  /** failures whose reason names the import step */
  importFailures: number;
  /** grabs still on their way (not imported, not failed) */
  open: number;
  /** imported / (imported + failed); null while nothing settled */
  successRate: number | null;
  medianMinutes: number | null;
  /** total bytes / total download time over grabs with a known size; null when no size was reported */
  averageBytesPerSecond: number | null;
  sizedSamples: number;
}

const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** The figures of one group of grabs. */
export function scoreGrabs(id: string, name: string, grabs: readonly ScorecardGrab[]): ScorecardRow {
  let imported = 0;
  let failed = 0;
  let importFailures = 0;
  const minutes: number[] = [];
  let bytes = 0;
  let seconds = 0;
  let sizedSamples = 0;
  for (const grab of grabs) {
    if (grab.status === "imported") imported++;
    if (FAILED.has(grab.status)) {
      failed++;
      if (grab.failure_reason && /import/i.test(grab.failure_reason)) importFailures++;
    }
    if (DONE.has(grab.status) && grab.completed_at) {
      const took = Date.parse(grab.completed_at) - Date.parse(grab.grabbed_at);
      if (Number.isFinite(took) && took > 0) {
        minutes.push(took / 60_000);
        if (grab.sizeBytes && grab.sizeBytes > 0) {
          bytes += grab.sizeBytes;
          seconds += took / 1000;
          sizedSamples++;
        }
      }
    }
  }
  const settled = imported + failed;
  const middle = median(minutes);
  return {
    id,
    name,
    grabs: grabs.length,
    imported,
    failed,
    importFailures,
    open: grabs.filter((grab) => grab.status !== "imported" && !FAILED.has(grab.status)).length,
    successRate: settled > 0 ? Math.round((imported / settled) * 1000) / 1000 : null,
    medianMinutes: middle === null ? null : Math.round(middle * 10) / 10,
    averageBytesPerSecond: seconds > 0 ? Math.round(bytes / seconds) : null,
    sizedSamples,
  };
}

export interface DownloadScorecard {
  version: 1;
  windowDays: number;
  grabsExamined: number;
  truncated: boolean;
  clients: ScorecardRow[];
  trackers: ScorecardRow[];
}

export async function downloadScorecard(db: Db, adult: boolean, now = new Date()): Promise<DownloadScorecard> {
  const since = new Date(now.getTime() - SCORECARD_WINDOW_DAYS * DAY).toISOString();
  let query = db
    .selectFrom("grabs")
    .select([
      "grabs.id",
      "grabs.status",
      "grabs.grabbed_at",
      "grabs.completed_at",
      "grabs.failure_reason",
      "grabs.download_client_id",
      "grabs.indexer_id",
    ])
    .where("grabs.grabbed_at", ">=", since);
  if (!adult) query = query.where(hideAdultRef("grabs.resource_ref")).where(hidePrivateCorrelation("grabs.correlation_id"));
  const rows = await query.orderBy("grabs.grabbed_at", "desc").limit(MAX_GRABS + 1).execute();
  const truncated = rows.length > MAX_GRABS;
  const grabs = rows.slice(0, MAX_GRABS);
  const sizes = new Map<string, number>();
  for (let index = 0; index < grabs.length; index += 500) {
    const ids = grabs.slice(index, index + 500).map((grab) => grab.id);
    if (ids.length === 0) continue;
    const observed = await db
      .selectFrom("download_client_observed_jobs")
      .select(["grab_id", "size_bytes"])
      .where("grab_id", "in", ids)
      .execute();
    for (const job of observed) {
      const size = job.size_bytes === null ? NaN : Number(job.size_bytes);
      if (job.grab_id && Number.isFinite(size) && size > 0) sizes.set(job.grab_id, Math.max(sizes.get(job.grab_id) ?? 0, size));
    }
  }
  const clientNames = new Map((await db.selectFrom("download_clients").select(["id", "name"]).execute()).map((row) => [row.id, row.name]));
  const indexerNames = new Map((await db.selectFrom("indexers").select(["id", "name"]).execute()).map((row) => [row.id, row.name]));
  const byClient = new Map<string, ScorecardGrab[]>();
  const byTracker = new Map<string, ScorecardGrab[]>();
  for (const grab of grabs) {
    const entry: ScorecardGrab = { ...grab, sizeBytes: sizes.get(grab.id) ?? null };
    if (grab.download_client_id) byClient.set(grab.download_client_id, [...(byClient.get(grab.download_client_id) ?? []), entry]);
    if (grab.indexer_id) byTracker.set(grab.indexer_id, [...(byTracker.get(grab.indexer_id) ?? []), entry]);
  }
  const rank = (a: ScorecardRow, b: ScorecardRow) => b.grabs - a.grabs || a.name.localeCompare(b.name);
  return {
    version: 1,
    windowDays: SCORECARD_WINDOW_DAYS,
    grabsExamined: grabs.length,
    truncated,
    // a removed client or indexer keeps its row, named by what is still known
    clients: [...byClient].map(([id, list]) => scoreGrabs(id, clientNames.get(id) ?? "", list)).sort(rank),
    trackers: [...byTracker].map(([id, list]) => scoreGrabs(id, indexerNames.get(id) ?? "", list)).sort(rank),
  };
}
