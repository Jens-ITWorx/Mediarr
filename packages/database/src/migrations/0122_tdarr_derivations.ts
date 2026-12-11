import type { Kysely } from "kysely";

/**
 * Tdarr-generated secondary representations (master TODO 49). Mediarr stages a hardlink of the
 * primary file in a dedicated folder Tdarr converts folder-to-folder, then imports Tdarr's output
 * into the secondary slot through the journal. Tdarr never touches the library itself.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("tdarr_derivations")
    .addColumn("id", "text", (c) => c.primaryKey().notNull())
    .addColumn("integration_id", "text", (c) => c.notNull())
    .addColumn("movie_id", "text", (c) => c.notNull())
    .addColumn("slot_key", "text", (c) => c.notNull())
    .addColumn("source_file_asset_id", "text", (c) => c.notNull())
    .addColumn("stage_path", "text", (c) => c.notNull())
    .addColumn("state", "text", (c) => c.notNull())
    .addColumn("output_path", "text")
    .addColumn("output_size", "integer")
    .addColumn("output_seen_at", "text")
    .addColumn("imported_file_asset_id", "text")
    .addColumn("error", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("tdarr_derivations_target_idx")
    .on("tdarr_derivations")
    .columns(["movie_id", "slot_key", "state"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("tdarr_derivations").ifExists().execute();
}
