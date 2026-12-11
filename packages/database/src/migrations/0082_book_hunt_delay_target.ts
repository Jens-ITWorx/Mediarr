import type { Kysely } from "kysely";
/** Nullable historical intent binding; never guess a target for a legacy delay. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("acquisition_delays").addColumn("book_target_id", "text").execute();
}
export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("acquisition_delays").dropColumn("book_target_id").execute();
}
