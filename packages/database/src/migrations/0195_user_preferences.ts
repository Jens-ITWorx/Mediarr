import type { Kysely } from "kysely";

/**
 * SN004: small per-account presentation preferences (for example the order and hidden blocks of
 * Start), so phone and desktop show the same layout. Values are bounded JSON written only by the
 * account itself; nothing here influences automation, media or files.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("user_preferences")
    .addColumn("user_id", "text", (column) => column.notNull())
    .addColumn("key", "text", (column) => column.notNull())
    .addColumn("value", "text", (column) => column.notNull())
    .addColumn("updated_at", "text", (column) => column.notNull())
    .addPrimaryKeyConstraint("user_preferences_pk", ["user_id", "key"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("user_preferences").execute();
}
