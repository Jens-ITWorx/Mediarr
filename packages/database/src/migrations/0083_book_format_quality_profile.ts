import type { Kysely } from "kysely";

/** Historical NULL targets follow the current shared default policy. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema
    .alterTable("book_format_targets")
    .addColumn("quality_profile_id", "text", (column) =>
      column.references("quality_profiles.id").onDelete("restrict").defaultTo(null)
    )
    .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("book_format_targets").dropColumn("quality_profile_id").execute();
}
