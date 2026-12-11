import type { Kysely } from "kysely";

/**
 * FE072: when the client's own API reports when the paid account ends (Real-Debrid premium), the
 * observation stores that date next to the health evidence. Null means the client does not say.
 * Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("download_client_health")
    .addColumn("account_expires_at", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("download_client_health").dropColumn("account_expires_at").execute();
}
