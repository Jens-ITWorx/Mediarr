import { sql, type Kysely } from "kysely";

/**
 * ST092: when a stored secret (indexer, download-client or integration credential) was last SET.
 * Only the owner, the time and the actor are kept; never the value, a hash or its length.
 * `secrets.trackingSince` marks when recording began, so a secret older than that is reported as
 * a date range instead of a guessed date. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("secret_set_events")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("owner_kind", "text", (column) => column.notNull())
    .addColumn("owner_id", "text", (column) => column.notNull())
    .addColumn("actor_id", "text")
    .addColumn("set_at", "text", (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex("secret_set_events_owner_idx")
    .on("secret_set_events")
    .columns(["owner_kind", "owner_id", "set_at"])
    .execute();
  const now = new Date().toISOString();
  await sql`insert into app_settings (key, value, updated_at) values ('secrets.trackingSince', ${JSON.stringify(now)}, ${now}) on conflict (key) do nothing`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("secret_set_events").execute();
  await sql`delete from app_settings where key = 'secrets.trackingSince'`.execute(db);
}
