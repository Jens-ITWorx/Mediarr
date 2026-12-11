import { type Kysely } from "kysely";

/**
 * First-class movie/series/anime collections. Collection membership is a durable relationship,
 * not a copy of a provider response: members keep canonical resource refs when known, and a
 * provider refresh can safely remove a relationship without deleting the underlying media.
 * Changes retain a before-image so collection configuration and membership have a real undo path.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("media_collections")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("domain", "text", (c) => c.notNull()) // movie|series|anime
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("sort_title", "text", (c) => c.notNull())
    .addColumn("description", "text")
    .addColumn("provider", "text")
    .addColumn("external_ref", "text")
    .addColumn("monitored", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("monitor_mode", "text", (c) => c.notNull().defaultTo("all"))
    .addColumn("policy", "text", (c) => c.notNull().defaultTo("{}"))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("deleted_at", "text")
    .addColumn("deleted_by", "text")
    .addColumn("last_refresh_at", "text")
    .addColumn("last_refresh_error", "text")
    .execute();
  await db.schema
    .createIndex("media_collections_domain_idx")
    .on("media_collections")
    .columns(["deleted_at", "domain", "sort_title"])
    .execute();
  await db.schema
    .createIndex("media_collections_external_idx")
    .on("media_collections")
    .columns(["provider", "external_ref"])
    .execute();

  await db.schema
    .createTable("media_collection_members")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("collection_identity_id", "text", (c) => c.notNull().references("media_collections.identity_id").onDelete("cascade"))
    .addColumn("position", "integer", (c) => c.notNull())
    .addColumn("resource_ref", "text", (c) => c.notNull())
    .addColumn("member_identity_id", "text", (c) => c.references("media_identities.id").onDelete("set null"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("year", "integer")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addUniqueConstraint("media_collection_members_ref_key", ["collection_identity_id", "resource_ref"])
    .addUniqueConstraint("media_collection_members_position_key", ["collection_identity_id", "position"])
    .execute();
  await db.schema
    .createIndex("media_collection_members_collection_idx")
    .on("media_collection_members")
    .columns(["collection_identity_id", "position"])
    .execute();
  await db.schema
    .createIndex("media_collection_members_identity_idx")
    .on("media_collection_members")
    .column("member_identity_id")
    .execute();

  await db.schema
    .createTable("media_collection_changes")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("collection_identity_id", "text", (c) => c.notNull().references("media_collections.identity_id").onDelete("cascade"))
    .addColumn("operation", "text", (c) => c.notNull())
    .addColumn("before_collection", "text", (c) => c.notNull())
    .addColumn("before_members", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("created_by", "text")
    .addColumn("undone_at", "text")
    .addColumn("undone_by", "text")
    .execute();
  await db.schema
    .createIndex("media_collection_changes_latest_idx")
    .on("media_collection_changes")
    .columns(["collection_identity_id", "undone_at", "created_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("media_collection_changes").execute();
  await db.schema.dropTable("media_collection_members").execute();
  await db.schema.dropTable("media_collections").execute();
}
