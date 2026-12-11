/** FE117 — the recycle bin as `GET /storage/recycle-bin` returns it. */
export interface RecycleBinEntry {
  id: string;
  name: string;
  sizeBytes: number;
  reason: string;
  deletedAt: string;
  purgeEligibleAt: string | null;
  needsReview: boolean;
}

export interface RecycleBinOverview {
  autoPurge: { enabled: boolean; days: number };
  purgeIntervalHours: number;
  totalBytes: number;
  count: number;
  oldestDeletedAt: string | null;
  items: RecycleBinEntry[];
  truncated: boolean;
}

export type RecycleCountdown =
  | { kind: "review" }
  | { kind: "kept" }
  | { kind: "nextRun" }
  | { kind: "days"; days: number };

const DAY_MS = 86_400_000;

/**
 * How long an item stays: waiting for review, kept (automatic purge off), gone at the next daily
 * run (already eligible), or whole days until it becomes eligible (rounded up, at least 1).
 */
export function recycleCountdown(entry: Pick<RecycleBinEntry, "purgeEligibleAt" | "needsReview">, now: number): RecycleCountdown {
  if (entry.needsReview) return { kind: "review" };
  if (!entry.purgeEligibleAt) return { kind: "kept" };
  const at = Date.parse(entry.purgeEligibleAt);
  if (!Number.isFinite(at)) return { kind: "kept" };
  if (at <= now) return { kind: "nextRun" };
  return { kind: "days", days: Math.max(1, Math.ceil((at - now) / DAY_MS)) };
}

/** Whole days since the oldest item was recycled (0 when empty). */
export function daysSince(iso: string | null, now: number): number {
  if (!iso) return 0;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / DAY_MS)) : 0;
}

/** Bytes that become free within `days` days through the existing automatic purge. */
export function bytesFreedWithin(items: readonly RecycleBinEntry[], days: number, now: number): number {
  const limit = now + days * DAY_MS;
  return items.reduce((sum, item) => {
    if (item.needsReview || !item.purgeEligibleAt) return sum;
    const at = Date.parse(item.purgeEligibleAt);
    return Number.isFinite(at) && at <= limit ? sum + item.sizeBytes : sum;
  }, 0);
}
