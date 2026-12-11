import { type Kysely } from "kysely";

/** Persist the canonical representation slot of an automated search attempt (P0 Hunt isolation). */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("search_attempts").addColumn("representation_slot", "text").execute();
  await db.schema
    .createIndex("search_attempts_resource_slot_idx")
    .on("search_attempts")
    .columns(["resource_ref", "representation_slot", "started_at"])
    .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.dropIndex("search_attempts_resource_slot_idx").execute();
  await db.schema.alterTable("search_attempts").dropColumn("representation_slot").execute();
}
