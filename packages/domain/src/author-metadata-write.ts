import type { Db } from "@mediarr/database";

/** Serialize Author evidence writes with reviewed edits; never project provider evidence. */
export async function withAuthorMetadataWrite<T>(
  db: Db,
  identityId: string,
  edit: (trx: Db) => Promise<T>
): Promise<T> {
  const locked = async (trx: Db) => {
    // SQLite acquires its writer before reads; PostgreSQL locks an existing Author row.
    await trx
      .updateTable("authors")
      .set({ identity_id: identityId })
      .where("identity_id", "=", identityId)
      .execute();
    return edit(trx);
  };
  return db.isTransaction ? locked(db) : db.transaction().execute(locked);
}
