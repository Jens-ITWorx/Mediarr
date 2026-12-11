import { z } from "zod";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";

const name = z
  .string()
  .min(1)
  .max(1000)
  .refine((value) => !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value));
const uuid = z.string().uuid();

/** Naming evidence and its existing binding witness must come from the same snapshot. */
export async function readMusicImportEditionName(
  db: Db,
  scope: { albumIdentityId: string; editionId: string },
  assertBinding: (snapshot: Db) => Promise<void>
): Promise<string | null> {
  const read = async (trx: Db) => {
    if (!uuid.safeParse(scope.albumIdentityId).success || !uuid.safeParse(scope.editionId).success)
      throw new Error("Music edition naming scope requires review");
    await assertBinding(trx);
    const size = isPostgresDb(trx) ? sql`octet_length(name)` : sql`length(cast(name as blob))`;
    const edition = await trx
      .selectFrom("album_editions")
      .select([
        sql<string | null>`case when ${size} <= 4000 then name else null end`.as("name"),
        sql<number>`case when name is null then 0 else 1 end`.as("hasName"),
      ])
      .where("id", "=", scope.editionId)
      .where("album_group_identity_id", "=", scope.albumIdentityId)
      .executeTakeFirst();
    if (!edition) throw new Error("Music edition naming scope changed; review the target");
    if (!edition.hasName) return null;
    const parsed = name.safeParse(edition.name);
    if (!parsed.success)
      throw new Error("Music edition name is invalid or exceeds the naming limit");
    return parsed.data;
  };
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db)))
      throw new Error("Music edition naming requires a consistent snapshot");
    return read(db);
  }
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}
