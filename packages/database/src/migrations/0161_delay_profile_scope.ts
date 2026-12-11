import type { Kysely } from "kysely";

/**
 * ST040: a delay profile may be scoped to media domains and/or tags. Both columns hold a JSON
 * array or null; null (every existing row) means "applies everywhere", so behaviour is unchanged.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("delay_profiles").addColumn("media_domains", "text").execute();
  await db.schema.alterTable("delay_profiles").addColumn("tag_ids", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("delay_profiles").dropColumn("tag_ids").execute();
  await db.schema.alterTable("delay_profiles").dropColumn("media_domains").execute();
}
