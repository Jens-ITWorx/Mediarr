import type { Db } from "@mediarr/database";
import { readRecycleAutoPurge, type RecycleAutoPurge } from "./recycleAutoPurge.js";
import { undoSelectionVisible } from "./recyclePrivacy.js";

const DAY_MS = 86_400_000;

/**
 * FE117 — the moment the scheduled `recycle.purge` job may first remove an item, mirroring its own
 * eligibility: the per-item retention AND the owner's minimum age must both have passed. `null`
 * means it is never purged automatically (switch off, or the item waits for review).
 */
export function recyclePurgeEligibleAt(
  item: { deleted_at: string; retention_until: string },
  setting: RecycleAutoPurge,
  needsReview: boolean
): string | null {
  if (!setting.enabled || needsReview) return null;
  const deleted = Date.parse(item.deleted_at);
  const retention = Date.parse(item.retention_until);
  if (!Number.isFinite(deleted) || !Number.isFinite(retention)) return null;
  return new Date(Math.max(retention, deleted + setting.days * DAY_MS)).toISOString();
}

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
  autoPurge: RecycleAutoPurge;
  /** the purge job runs once a day, so an eligible item goes at the next daily run */
  purgeIntervalHours: number;
  totalBytes: number;
  count: number;
  oldestDeletedAt: string | null;
  items: RecycleBinEntry[];
  truncated: boolean;
}

const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/**
 * Read-only view of what is in the recycle bin now (not restored, not purged). Items outside the
 * caller's privacy scope are left out of the list AND the totals. Only the file name is shown,
 * never the full recycle path.
 */
export async function readRecycleBinOverview(
  db: Db,
  options: { adultRoot: string | null; adultAllowed: boolean; limit?: number }
): Promise<RecycleBinOverview> {
  const autoPurge = await readRecycleAutoPurge(db);
  const rows = await db
    .selectFrom("recycle_items as r")
    .leftJoin("recycle_intents as i", "i.id", "r.id")
    .select(["r.id", "r.original_path", "r.size_bytes", "r.reason", "r.deleted_at", "r.retention_until", "i.state"])
    .where("r.restored_at", "is", null)
    .where("r.purged_at", "is", null)
    .orderBy("r.deleted_at", "asc")
    .limit(5000)
    .execute();
  const visible = [];
  for (const row of rows) {
    if (await undoSelectionVisible(db, { kind: "recycle-item", id: row.id }, options.adultRoot, options.adultAllowed))
      visible.push(row);
  }
  const limit = options.limit ?? 200;
  const items = visible
    .map((row) => {
      const needsReview = row.state === "needs_review";
      return {
        id: row.id,
        name: basename(row.original_path),
        sizeBytes: Number(row.size_bytes),
        reason: row.reason,
        deletedAt: row.deleted_at,
        purgeEligibleAt: recyclePurgeEligibleAt(row, autoPurge, needsReview),
        needsReview,
      };
    })
    // soonest to go first; never-purged items last
    .sort((a, b) =>
      (a.purgeEligibleAt ?? "9999").localeCompare(b.purgeEligibleAt ?? "9999") || a.deletedAt.localeCompare(b.deletedAt)
    );
  return {
    autoPurge,
    purgeIntervalHours: 24,
    totalBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
    count: items.length,
    oldestDeletedAt: visible[0]?.deleted_at ?? null,
    items: items.slice(0, limit),
    truncated: items.length > limit || rows.length === 5000,
  };
}
