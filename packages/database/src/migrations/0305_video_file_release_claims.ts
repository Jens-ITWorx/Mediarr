import type { Kysely } from "kysely";

/** FE063: append-only release statements bound to the physical result of an exact completed import. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("video_file_release_claims")
    .addColumn("file_asset_id", "text", c => c.notNull().references("file_assets.id").onDelete("cascade"))
    .addColumn("grab_id", "text", c => c.notNull())
    .addColumn("import_plan_id", "text", c => c.notNull())
    .addColumn("source_digest", "text", c => c.notNull())
    .addColumn("release_digest", "text", c => c.notNull())
    .addColumn("resource_ref", "text", c => c.notNull())
    .addColumn("claimed_language", "text")
    .addColumn("claim_reason", "text", c => c.notNull())
    .addColumn("source_identity", "text", c => c.notNull())
    .addColumn("recorded_at", "text", c => c.notNull())
    .addPrimaryKeyConstraint("video_file_release_claims_pk", ["file_asset_id", "grab_id", "import_plan_id"]).execute();
  await db.schema.createIndex("video_file_release_claims_source_idx").on("video_file_release_claims").columns(["file_asset_id", "source_digest"]).execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("video_file_release_claims").ifExists().execute();
}
