import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // Library ownership and old flattened metadata do not prove edition-specific credits.
  await db.schema.alterTable("album_editions").addColumn("artist_credits", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const known =
    await sql`select 1 from album_editions where artist_credits is not null limit 1`.execute(db);
  if (known.rows.length)
    throw new Error(
      "Edition credits retain provider evidence; downgrade requires a pre-credit backup"
    );
  await db.schema.alterTable("album_editions").dropColumn("artist_credits").execute();
}
