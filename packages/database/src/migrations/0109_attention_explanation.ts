import type { Kysely } from "kysely";

/**
 * Attention incidents carry a structured explanation (what, why, impact, data safety, what
 * Mediarr attempted, recommended action). Nullable: older incidents fall back to their kind.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("attention_incidents").addColumn("explanation", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("attention_incidents").dropColumn("explanation").execute();
}
