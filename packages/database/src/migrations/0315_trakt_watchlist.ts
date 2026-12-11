import type { Kysely } from "kysely";

/** Linked-account policy and durable outgoing addition receipts; no identity/token/media ownership. */
export async function up(db: Kysely<unknown>) {
  await db.schema.createTable("trakt_watchlist_settings")
    .addColumn("id", "text", c => c.primaryKey())
    .addColumn("revision", "text", c => c.notNull())
    .addColumn("account_uuid", "text", c => c.notNull())
    .addColumn("link_revision", "text", c => c.notNull())
    .addColumn("actor_user_id", "text", c => c.notNull())
    .addColumn("incoming_enabled", "integer", c => c.notNull().defaultTo(0))
    .addColumn("outgoing_enabled", "integer", c => c.notNull().defaultTo(0))
    .addColumn("enabled_at", "text", c => c.notNull())
    .addColumn("updated_at", "text", c => c.notNull())
    .addColumn("movie_source_id", "text", c => c.references("list_sources.id").onDelete("set null"))
    .addColumn("series_source_id", "text", c => c.references("list_sources.id").onDelete("set null"))
    .execute();
  await db.schema.createTable("trakt_watchlist_operations")
    .addColumn("id", "text", c => c.primaryKey())
    .addColumn("settings_revision", "text", c => c.notNull())
    .addColumn("account_uuid", "text", c => c.notNull())
    .addColumn("link_revision", "text", c => c.notNull())
    .addColumn("identity_id", "text", c => c.notNull())
    .addColumn("kind", "text", c => c.notNull())
    .addColumn("provider_id", "text", c => c.notNull())
    .addColumn("status", "text", c => c.notNull())
    .addColumn("job_id", "text", c => c.references("jobs.id").onDelete("set null"))
    .addColumn("reason_code", "text")
    .addColumn("dispatched_at", "text")
    .addColumn("completed_at", "text")
    .addColumn("created_at", "text", c => c.notNull())
    .addColumn("updated_at", "text", c => c.notNull())
    .addUniqueConstraint("trakt_watchlist_operations_policy_identity", ["settings_revision", "identity_id"])
    .execute();
  await db.schema.createIndex("list_items_resolved_source").on("list_items").columns(["resolved_identity_id", "source_id"]).execute();
  await db.schema.createIndex("trakt_watchlist_operations_identity_account").on("trakt_watchlist_operations").columns(["identity_id", "account_uuid", "link_revision", "provider_id"]).execute();
  await db.schema.createIndex("trakt_watchlist_operations_status").on("trakt_watchlist_operations").columns(["status", "created_at"]).execute();
}
export async function down(db: Kysely<unknown>) {
  await db.schema.dropIndex("list_items_resolved_source").execute();
  await db.schema.dropTable("trakt_watchlist_operations").execute();
  await db.schema.dropTable("trakt_watchlist_settings").execute();
}
