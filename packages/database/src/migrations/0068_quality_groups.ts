import type { Kysely } from "kysely";

/** Null keeps historical allowed lists from silently becoming a different quality order. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("quality_profiles").addColumn("quality_groups", "text", column => column.defaultTo(null)).execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("quality_profiles").dropColumn("quality_groups").execute();
}
