import { sql, type Kysely } from "kysely";

/** Null for legacy/unqualified entries. Zero holds an explicit non-year volume for review. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("comic_reading_list_items")
    .addColumn("cbl_volume_year", "integer", column => column.check(
      sql`cbl_volume_year is null or cbl_volume_year = 0 or
          (cbl_volume_year between 1000 and 9999 and cbl_volume_year = cast(cbl_volume_year as integer))`
    )).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const entries = await sql`select 1 from comic_reading_list_items where cbl_volume_year is not null limit 1`.execute(db);
  if (entries.rows.length) throw new Error("Cannot discard CBL volume identity. Restore the pre-upgrade backup.");
  await db.schema.alterTable("comic_reading_list_items").dropColumn("cbl_volume_year").execute();
}
