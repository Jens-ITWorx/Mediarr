/**
 * VI067: one storage pool as a stacked bar — the bytes of each media domain's library files, the
 * rest of the used space ("other") and free space, as shares of the pool's total. Fails closed: with
 * an unknown total, free space or usage there is no bar at all, never an invented one.
 */
export interface StorageSegment {
  key: string;
  domain: string | null;
  kind: "domain" | "other" | "free";
  bytes: number;
  /** share of the total, 0–100 */
  percent: number;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export function storageSegments(pool: {
  totalBytes: number | null;
  freeBytes: number | null;
  usage?: readonly { domain: string | null; bytes: number }[] | undefined;
}): StorageSegment[] {
  if (!finite(pool.totalBytes) || pool.totalBytes === 0 || !finite(pool.freeBytes) || !Array.isArray(pool.usage)) return [];
  const total = pool.totalBytes;
  const free = Math.min(pool.freeBytes, total);
  const domains = pool.usage.filter((entry) => finite(entry.bytes) && entry.bytes > 0);
  const tracked = domains.reduce((sum, entry) => sum + entry.bytes, 0);
  // A shared pool may report less used space than Mediarr's files claim (pooled filesystems); scale down
  const room = total - free;
  const scale = tracked > room && tracked > 0 ? room / tracked : 1;
  const segments: StorageSegment[] = domains.map((entry) => ({
    key: `domain:${entry.domain ?? "unassigned"}`,
    domain: entry.domain,
    kind: "domain",
    bytes: entry.bytes,
    percent: ((entry.bytes * scale) / total) * 100,
  }));
  const other = Math.max(0, room - tracked * scale);
  if (other > 0) segments.push({ key: "other", domain: null, kind: "other", bytes: other, percent: (other / total) * 100 });
  segments.push({ key: "free", domain: null, kind: "free", bytes: free, percent: (free / total) * 100 });
  return segments;
}

/** VI068: the local date a pool is expected to be full, from its days-until-full forecast. */
export function expectedFullDate(daysUntilFull: unknown, now: Date): Date | null {
  if (typeof daysUntilFull !== "number" || !Number.isInteger(daysUntilFull) || daysUntilFull < 0 || daysUntilFull > 3650) return null;
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysUntilFull, 12);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "early", "mid" or "late" in the month, so a forecast reads "around mid-December", not a false exact day. */
export function monthPart(date: Date): "early" | "mid" | "late" {
  const day = date.getDate();
  return day <= 10 ? "early" : day <= 20 ? "mid" : "late";
}
