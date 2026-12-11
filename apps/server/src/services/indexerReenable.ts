import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";

/**
 * ST051: switch on every indexer whose "disable for 24 hours / 7 days" moment has passed. Only
 * rows that are still off and still carry that moment are touched, so an indexer the operator
 * switched back on (or off indefinitely) in the meantime is left exactly as it is.
 */
export async function reenableExpiredIndexers(db: Db, now = new Date()): Promise<{ reenabled: string[] }> {
  const due = await db
    .selectFrom("indexers")
    .select(["id", "reenable_at"])
    .where("enabled", "=", 0)
    .where("reenable_at", "is not", null)
    .where("reenable_at", "<=", now.toISOString())
    .execute();
  const reenabled: string[] = [];
  for (const row of due) {
    const result = await db
      .updateTable("indexers")
      .set({ enabled: 1, reenable_at: null, updated_at: nowIso() })
      .where("id", "=", row.id)
      .where("enabled", "=", 0)
      .where("reenable_at", "=", row.reenable_at!)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) > 0) reenabled.push(row.id);
  }
  return { reenabled };
}
