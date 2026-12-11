import type { Kysely } from "kysely";

/** Native archive policy is explicit and opt-in; existing series keep their previous policy. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("quality_profiles").addColumn("comic_policy", "text").execute();
  await db.schema.alterTable("comic_series")
    .addColumn("quality_profile_id", "text", c => c.references("quality_profiles.id").onDelete("restrict"))
    .execute();
  await db.schema.createIndex("comic_series_quality_profile").on("comic_series").column("quality_profile_id").execute();
  // Batched physical-alias visibility checks must not scan the entire asset catalogue per source.
  await db.schema.createIndex("file_assets_native_namespace").on("file_assets").columns(["device_id", "inode"]).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("file_assets_native_namespace").ifExists().execute();
  await db.schema.dropIndex("comic_series_quality_profile").ifExists().execute();
  await db.schema.alterTable("comic_series").dropColumn("quality_profile_id").execute();
  await db.schema.alterTable("quality_profiles").dropColumn("comic_policy").execute();
}
