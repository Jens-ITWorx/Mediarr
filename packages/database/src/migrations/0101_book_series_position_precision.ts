import { PostgresAdapter, sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  if (!(db.getExecutor().adapter instanceof PostgresAdapter)) return;
  // Preserve the numeric wire spelling used by JS and immutable receipt JSON, not extra binary32
  // digits exposed by a direct real-to-double cast. SQLite REAL is already binary64.
  await sql`alter table works alter column series_position type double precision
    using series_position::text::double precision`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  if (!(db.getExecutor().adapter instanceof PostgresAdapter)) return;
  if (
    (await sql`select 1 from works where series_position is not null limit 1`.execute(db)).rows
      .length
  )
    throw new Error(
      "Book series positions retain reviewed precision; downgrade requires a pre-precision backup"
    );
  await sql`alter table works alter column series_position type real`.execute(db);
}
