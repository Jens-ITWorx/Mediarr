import { sql, type Db } from "@mediarr/database";

/** Serialize Artist name evidence with reviewed canonical edits; never project provider values. */
export async function withArtistNameEvidenceWrite<T>(
  db: Db,
  identityId: string,
  edit: (trx: Db) => Promise<T>
): Promise<T> {
  const locked = async (trx: Db) => {
    await trx
      .updateTable("artists")
      .set({ name: sql.ref("name") })
      .where("identity_id", "=", identityId)
      .execute();
    return edit(trx);
  };
  return db.isTransaction ? locked(db) : db.transaction().execute(locked);
}
