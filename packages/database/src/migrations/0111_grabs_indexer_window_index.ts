import type { Kysely } from "kysely";

/** Indexer contribution reads grabs per indexer over a recent window (GET /indexers). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createIndex("grabs_indexer_grabbed_at_idx")
    .on("grabs")
    .columns(["indexer_id", "grabbed_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("grabs_indexer_grabbed_at_idx").ifExists().execute();
}
