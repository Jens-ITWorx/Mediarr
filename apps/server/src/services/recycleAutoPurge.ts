import { z } from "zod";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";

/**
 * S2 — owner switch for the scheduled permanent recycle purge. Owner decision 2026-10-29 (see
 * DECISION_LOG): ON by default after 30 days. When disabled, `recycle.purge` is a no-op. `days` is
 * the minimum age of a recycled item before purge; the per-item retention recorded at recycle time
 * is always honoured as well, and the job stays FILESYSTEM_DESTRUCTIVE (never under deny-all/Safe).
 */
export const RECYCLE_AUTO_PURGE_KEY = "recycle.autoPurge";

export const recycleAutoPurgeSchema = z.object({
  enabled: z.boolean(),
  days: z.number().int().min(1).max(3650),
});

export type RecycleAutoPurge = z.infer<typeof recycleAutoPurgeSchema>;

export const RECYCLE_AUTO_PURGE_DEFAULT: RecycleAutoPurge = { enabled: true, days: 30 };

export async function readRecycleAutoPurge(db: Db): Promise<RecycleAutoPurge> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", RECYCLE_AUTO_PURGE_KEY)
    .executeTakeFirst();
  if (!row) return { ...RECYCLE_AUTO_PURGE_DEFAULT };
  try {
    const parsed = recycleAutoPurgeSchema.safeParse(JSON.parse(row.value));
    // A corrupt value falls back to the owner-approved default.
    return parsed.success ? parsed.data : { ...RECYCLE_AUTO_PURGE_DEFAULT };
  } catch {
    return { ...RECYCLE_AUTO_PURGE_DEFAULT };
  }
}

export async function writeRecycleAutoPurge(db: Db, value: RecycleAutoPurge): Promise<void> {
  const valid = recycleAutoPurgeSchema.parse(value);
  const json = JSON.stringify(valid);
  const updatedAt = nowIso();
  await db
    .insertInto("app_settings")
    .values({ key: RECYCLE_AUTO_PURGE_KEY, value: json, updated_at: updatedAt })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: json, updated_at: updatedAt }))
    .execute();
}
