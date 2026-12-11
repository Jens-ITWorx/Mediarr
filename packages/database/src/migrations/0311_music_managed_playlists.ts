import type { Kysely } from "kysely";

/** Managed native playlists and durable mutation phases; integration/job removal preserves history. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("music_managed_playlists")
    .addColumn("id", "text", c => c.primaryKey())
    .addColumn("integration_id", "text", c => c.references("integrations.id").onDelete("set null"))
    .addColumn("template", "text", c => c.notNull())
    .addColumn("scope_json", "text", c => c.notNull())
    .addColumn("title", "text", c => c.notNull())
    .addColumn("actor_user_id", "text", c => c.notNull())
    .addColumn("revision", "text", c => c.notNull())
    .addColumn("config_revision", "text", c => c.notNull())
    .addColumn("account_id", "text", c => c.notNull())
    .addColumn("remote_playlist_id", "text")
    .addColumn("ownership_json", "text")
    .addColumn("status", "text", c => c.notNull())
    .addColumn("auto_enabled", "integer", c => c.notNull().defaultTo(0))
    .addColumn("policy_revision", "text", c => c.notNull())
    .addColumn("created_at", "text", c => c.notNull())
    .addColumn("updated_at", "text", c => c.notNull())
    .addUniqueConstraint("music_managed_playlists_remote", ["integration_id", "remote_playlist_id"])
    .execute();
  await db.schema.createIndex("music_managed_playlists_auto").on("music_managed_playlists").columns(["auto_enabled", "id"]).execute();
  await db.schema.createTable("music_playlist_operations")
    .addColumn("id", "text", c => c.primaryKey())
    .addColumn("playlist_id", "text", c => c.notNull().references("music_managed_playlists.id").onDelete("restrict"))
    .addColumn("actor_user_id", "text", c => c.notNull())
    .addColumn("policy_revision", "text", c => c.notNull())
    .addColumn("expected_playlist_revision", "text", c => c.notNull())
    .addColumn("config_revision", "text", c => c.notNull())
    .addColumn("selection_json", "text", c => c.notNull())
    .addColumn("native_before_json", "text")
    .addColumn("native_after_json", "text")
    .addColumn("status", "text", c => c.notNull())
    .addColumn("phase", "text", c => c.notNull())
    .addColumn("job_id", "text", c => c.references("jobs.id").onDelete("set null"))
    .addColumn("reason_code", "text")
    .addColumn("created_at", "text", c => c.notNull())
    .addColumn("updated_at", "text", c => c.notNull())
    .addColumn("dispatched_at", "text")
    .addColumn("completed_at", "text")
    .execute();
  await db.schema.createIndex("music_playlist_operations_history").on("music_playlist_operations").columns(["playlist_id", "created_at"]).execute();
  await db.schema.createIndex("music_playlist_operations_job").on("music_playlist_operations").column("job_id").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("music_playlist_operations").ifExists().execute();
  await db.schema.dropTable("music_managed_playlists").ifExists().execute();
}
