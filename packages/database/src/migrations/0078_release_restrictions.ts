import type { Kysely } from "kysely";

/** Empty by default: indexed acquisition keeps its existing semantics until explicitly configured. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("release_restrictions")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("enabled", "integer", (c) => c.notNull())
    .addColumn("mode", "text", (c) => c.notNull())
    .addColumn("scope_type", "text", (c) => c.notNull())
    .addColumn("scope_id", "text")
    .addColumn("alternatives", "text", (c) => c.notNull())
    .addColumn("preference_score", "integer", (c) => c.notNull())
    .addColumn("version", "integer", (c) => c.notNull())
    .addColumn("provenance", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("release_restrictions_scope_idx")
    .on("release_restrictions")
    .columns(["enabled", "scope_type", "scope_id"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("release_restrictions").execute();
}
