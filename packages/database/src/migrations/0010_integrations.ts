import { type Kysely } from "kysely";

/**
 * External integrations (M13): compat-gateway numeric id mapping, integration instances
 * (Seerr/Tdarr/media servers), notification targets, compat tags.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // Stable numeric ids presented to Sonarr/Radarr-compatibility consumers (Seerr stores them
  // as externalServiceId — they must never change once handed out).
  await db.schema
    .createTable("compat_numeric_ids")
    .addColumn("numeric_id", "integer", (c) => c.primaryKey()) // app-allocated, monotonic
    .addColumn("resource_ref", "text", (c) => c.notNull().unique())
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("compat_tags")
    .addColumn("id", "integer", (c) => c.primaryKey()) // app-allocated
    .addColumn("label", "text", (c) => c.notNull().unique())
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("resource_tags")
    .addColumn("resource_ref", "text", (c) => c.notNull())
    .addColumn("tag_id", "integer", (c) => c.notNull().references("compat_tags.id").onDelete("cascade"))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("resource_tags_pk", ["resource_ref", "tag_id"])
    .execute();

  // One row per configured external system instance (seerr|tdarr|plex|jellyfin|emby|...).
  await db.schema
    .createTable("integrations")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("kind", "text", (c) => c.notNull())
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("settings", "text", (c) => c.notNull()) // JSON url/credentials/options
    .addColumn("enabled", "integer", (c) => c.notNull())
    .addColumn("last_health", "text") // JSON {ok, version?, detail?} from last test/poll
    .addColumn("last_health_at", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("notification_targets")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("kind", "text", (c) => c.notNull()) // webhook|discord|slack|telegram|pushover|gotify|ntfy|smtp
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("settings", "text", (c) => c.notNull()) // JSON per-kind delivery config
    .addColumn("events", "text", (c) => c.notNull()) // JSON event-type patterns, e.g. ["grab.*","import.*"]
    .addColumn("enabled", "integer", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("notification_targets").execute();
  await db.schema.dropTable("integrations").execute();
  await db.schema.dropTable("resource_tags").execute();
  await db.schema.dropTable("compat_tags").execute();
  await db.schema.dropTable("compat_numeric_ids").execute();
}
