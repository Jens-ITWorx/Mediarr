import { sql, type Kysely } from "kysely";

/** Arbitration only: existing ISBN columns and conflicting alias evidence are unchanged. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("book_isbn_write_guard")
    .addColumn("id", "integer", (c) => c.primaryKey())
    .addCheckConstraint("book_isbn_write_guard_singleton", sql`id = 1`)
    .execute();
  await sql`insert into book_isbn_write_guard (id) values (1)`.execute(db);
}

/** Stop material writers before downgrade; older code does not participate in admission. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("book_isbn_write_guard").execute();
}
