import type { Kysely } from "kysely";

/**
 * Download Recovery (§28) and Quarantine (§29).
 *
 * `release_strikes` is deliberately keyed on an EXACT release fingerprint, not a release group or an
 * indexer: repeated failure of one release is evidence about that release. Banning a group because one
 * of its releases failed punishes everything else it ever published, which is how automation quietly
 * starves a library.
 *
 * `quarantine_items` records provenance for anything moved out of the completed area, so a
 * containment decision is always reviewable and never anonymous.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("release_strikes")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("fingerprint", "text", (c) => c.notNull().unique())
    .addColumn("resource_ref", "text")
    .addColumn("release_title", "text", (c) => c.notNull())
    .addColumn("indexer_id", "text")
    .addColumn("strikes", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("last_reason", "text")
    .addColumn("last_category", "text")
    .addColumn("evidence", "text")
    .addColumn("blocked", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("blocked_at", "text")
    .addColumn("first_seen_at", "text", (c) => c.notNull())
    .addColumn("last_seen_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("release_strikes_resource")
    .on("release_strikes")
    .columns(["resource_ref", "blocked"])
    .execute();

  await db.schema
    .createTable("quarantine_items")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("grab_id", "text")
    .addColumn("original_path", "text", (c) => c.notNull())
    .addColumn("quarantine_path", "text", (c) => c.notNull())
    .addColumn("size_bytes", "bigint", (c) => c.notNull().defaultTo(0))
    .addColumn("device_id", "text", (c) => c.notNull())
    .addColumn("inode", "text", (c) => c.notNull())
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("classification", "text", (c) => c.notNull())
    .addColumn("evidence", "text", (c) => c.notNull())
    .addColumn("quarantined_at", "text", (c) => c.notNull())
    .addColumn("released_at", "text")
    .addColumn("released_reason", "text")
    .execute();
  await db.schema
    .createIndex("quarantine_items_open")
    .on("quarantine_items")
    .columns(["released_at", "quarantined_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("quarantine_items").execute();
  await db.schema.dropTable("release_strikes").execute();
}
