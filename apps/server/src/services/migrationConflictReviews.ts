import { createHash } from "node:crypto";
import { nowIso, type Db } from "@mediarr/database";

/**
 * ST119: review marks on migration "decision required" notes. A mark is bound to the source
 * instance and the exact note (area, name and the hash of its reason), so a changed note is open
 * again. "handled" closes the note for the cutover checklist; "later" keeps it open.
 */
export type ConflictReviewState = "handled" | "later";

export const reasonHash = (reason: string): string => createHash("sha256").update(reason).digest("hex").slice(0, 32);
export const reviewKey = (area: string, name: string, reason: string): string => `${area}\u0000${name}\u0000${reasonHash(reason)}`;

export async function readConflictReviews(db: Db, sourceLocation: string): Promise<Map<string, ConflictReviewState>> {
  const rows = await db
    .selectFrom("migration_conflict_reviews")
    .select(["area", "name", "reason_hash", "state"])
    .where("source_location", "=", sourceLocation)
    .execute();
  return new Map(rows.map((row) => [`${row.area}\u0000${row.name}\u0000${row.reason_hash}`, row.state]));
}

export async function writeConflictReviews(
  db: Db,
  sourceLocation: string,
  items: { area: string; name: string; reason: string }[],
  state: ConflictReviewState | null,
  actorId: string | null
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    for (const item of items) {
      const hash = reasonHash(item.reason);
      if (state === null) {
        await trx
          .deleteFrom("migration_conflict_reviews")
          .where("source_location", "=", sourceLocation)
          .where("area", "=", item.area)
          .where("name", "=", item.name)
          .where("reason_hash", "=", hash)
          .execute();
        continue;
      }
      const now = nowIso();
      await trx
        .insertInto("migration_conflict_reviews")
        .values({ source_location: sourceLocation, area: item.area, name: item.name, reason_hash: hash, state, actor_id: actorId, reviewed_at: now })
        .onConflict((conflict) =>
          conflict.columns(["source_location", "area", "name", "reason_hash"]).doUpdateSet({ state, actor_id: actorId, reviewed_at: now })
        )
        .execute();
    }
  });
}
