import { sql } from "kysely";
import type { Db } from "./connect.js";

export class BookIsbnWriteError extends Error {
  constructor() {
    super("ISBN write guard is unavailable; review database compatibility before writing.");
    this.name = "BookIsbnWriteError";
  }
}

/** All participating material ISBN writers hold this row through their complete transaction. */
export async function lockBookIsbnWrite(db: Db): Promise<void> {
  if (!db.isTransaction) throw new Error("ISBN write admission requires a transaction");
  const row = await db
    .updateTable("book_isbn_write_guard")
    .set({ id: sql.ref("id") })
    .where("id", "=", 1)
    .returning("id")
    .executeTakeFirst();
  if (row?.id !== 1) throw new BookIsbnWriteError();
}
