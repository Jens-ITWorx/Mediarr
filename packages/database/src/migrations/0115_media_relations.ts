import type { Kysely } from "kysely";

/**
 * Related Media Graph (master TODO 356): operator-curated links between library items across
 * domains (a movie and its soundtrack album, a book and its adaptation, a manga and its anime, a
 * game and its soundtrack, an audiobook and its book). Links are metadata only.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("media_relations")
    .addColumn("id", "text", (c) => c.primaryKey().notNull())
    .addColumn("from_ref", "text", (c) => c.notNull())
    .addColumn("to_ref", "text", (c) => c.notNull())
    .addColumn("kind", "text", (c) => c.notNull())
    .addColumn("created_by", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("media_relations_unique")
    .on("media_relations")
    .columns(["from_ref", "to_ref", "kind"])
    .unique()
    .execute();
  await db.schema
    .createIndex("media_relations_to")
    .on("media_relations")
    .column("to_ref")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("media_relations").ifExists().execute();
}
