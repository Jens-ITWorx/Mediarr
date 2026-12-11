import type { Kysely } from "kysely";
/** Peer IP paired with existing once-per-minute successful-use metadata; no credential backfill. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("api_tokens").addColumn("last_used_ip", "text").execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("api_tokens").dropColumn("last_used_ip").execute();
}
