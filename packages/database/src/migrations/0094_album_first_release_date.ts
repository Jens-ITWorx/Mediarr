import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // Old unprojected provenance is evidence, not authority to backfill an album date.
  await db.schema.alterTable("album_groups").addColumn("first_release_date", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const known =
    await sql`select 1 from album_groups where first_release_date is not null limit 1`.execute(db);
  if (known.rows.length)
    throw new Error("Album dates retain reviewed precision; downgrade requires a pre-date backup");
  await db.schema.alterTable("album_groups").dropColumn("first_release_date").execute();
}
