import type { Db } from "@mediarr/database";
import { domainFromResourceRef } from "@mediarr/domain";
import { hideAdultRef, hidePrivateCorrelation, isAdultRef } from "./adultScope.js";

/**
 * Operational analytics (master TODO 361): how acquisition actually performs over a window —
 * time from grab to import, what each source and domain contributes, and how much work was wasted
 * on grabs that failed or were abandoned. Read-only; computed from the durable grab ledger.
 */
const MAX_ROWS = 50_000;
// reconciliation_required is unsettled work awaiting review, counted with in-flight grabs.
const IN_FLIGHT = new Set([
  "pending",
  "dispatching",
  "dispatch_unknown",
  "sent",
  "downloading",
  "completed",
  "reconciliation_required",
]);
const DOMAIN_LABELS: Record<string, string> = {
  movie: "Movies",
  series: "Series",
  music: "Music",
  book: "Books",
  audiobook: "Audiobooks",
  comic: "Comics",
  podcast: "Podcasts",
  creator: "Creators / web media",
  adult: "Adult",
  other: "Other",
};

export interface AnalyticsBucket {
  key: string;
  label: string;
  grabs: number;
  imported: number;
  failed: number;
  abandoned: number;
  inFlight: number;
  /** imported / settled (imported + failed + abandoned), null when nothing settled */
  successRate: number | null;
  medianHoursToImport: number | null;
}

const percentile = (sorted: number[], p: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))]! : null;
const hours = (ms: number) => Math.round((ms / 3_600_000) * 10) / 10;

function bucket(key: string, label: string, rows: GrabRow[]): AnalyticsBucket {
  const imported = rows.filter((row) => row.status === "imported");
  const failed = rows.filter((row) => row.status === "failed").length;
  const abandoned = rows.filter((row) => row.status === "abandoned").length;
  const durations = imported
    .map((row) =>
      row.completed_at ? Date.parse(row.completed_at) - Date.parse(row.grabbed_at) : NaN
    )
    .filter((ms) => Number.isFinite(ms) && ms >= 0)
    .sort((a, b) => a - b);
  const settled = imported.length + failed + abandoned;
  const median = percentile(durations, 0.5);
  return {
    key,
    label,
    grabs: rows.length,
    imported: imported.length,
    failed,
    abandoned,
    inFlight: rows.filter((row) => IN_FLIGHT.has(row.status)).length,
    successRate: settled ? Math.round((imported.length / settled) * 1000) / 1000 : null,
    medianHoursToImport: median === null ? null : hours(median),
  };
}

interface GrabRow {
  status: string;
  indexer_id: string | null;
  resource_ref: string | null;
  grabbed_at: string;
  completed_at: string | null;
}

/**
 * `scope.adult` (the caller's adult privacy scope) admits adult grabs; otherwise grabs for an adult
 * ref or a private correlation are not counted at all (defaults closed).
 */
export async function operationalAnalytics(
  db: Db,
  days: number,
  now: Date = new Date(),
  scope: { adult: boolean } = { adult: false }
) {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const rows = (await db
    .selectFrom("grabs")
    .select(["status", "indexer_id", "resource_ref", "grabbed_at", "completed_at"])
    .where("grabbed_at", ">=", since)
    .$if(!scope.adult, (q) =>
      q.where(hideAdultRef("grabs.resource_ref")).where(hidePrivateCorrelation("grabs.correlation_id"))
    )
    .orderBy("grabbed_at", "desc")
    .limit(MAX_ROWS + 1)
    .execute()) as GrabRow[];
  const truncated = rows.length > MAX_ROWS;
  const window = rows.slice(0, MAX_ROWS);
  const indexers = new Map(
    (await db.selectFrom("indexers").select(["id", "name"]).execute()).map((row) => [
      row.id,
      row.name,
    ])
  );
  const group = (keyOf: (row: GrabRow) => string) => {
    const groups = new Map<string, GrabRow[]>();
    for (const row of window) {
      const key = keyOf(row);
      let list = groups.get(key);
      if (!list) groups.set(key, (list = []));
      list.push(row);
    }
    return groups;
  };
  const imported = window.filter((row) => row.status === "imported");
  const durations = imported
    .map((row) =>
      row.completed_at ? Date.parse(row.completed_at) - Date.parse(row.grabbed_at) : NaN
    )
    .filter((ms) => Number.isFinite(ms) && ms >= 0)
    .sort((a, b) => a - b);
  const p90 = percentile(durations, 0.9);
  return {
    version: 1 as const,
    days,
    since,
    truncated,
    totals: {
      ...bucket("all", "All acquisitions", window),
      p90HoursToImport: p90 === null ? null : hours(p90),
      /** grabs that consumed bandwidth or client work without producing an import */
      wasted: window.filter((row) => row.status === "failed" || row.status === "abandoned").length,
    },
    byDomain: [
      ...group((row) =>
        isAdultRef(row.resource_ref) ? "adult" : (domainFromResourceRef(row.resource_ref) ?? "other")
      ),
    ]
      .map(([key, list]) => bucket(key, DOMAIN_LABELS[key] ?? key, list))
      .sort((a, b) => b.grabs - a.grabs),
    bySource: [...group((row) => row.indexer_id ?? "none")]
      .map(([key, list]) =>
        bucket(
          key,
          key === "none" ? "No indexer (direct/peer)" : (indexers.get(key) ?? "Removed indexer"),
          list
        )
      )
      .sort((a, b) => b.grabs - a.grabs),
  };
}
