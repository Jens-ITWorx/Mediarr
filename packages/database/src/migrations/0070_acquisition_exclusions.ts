import type { Kysely } from "kysely";

/**
 * Durable acquisition fences (P0): an operator can stop automatic and manual acquisition at a
 * global, domain, item or representation scope without deleting library truth. Clearing a row is
 * a reversible undo; the event log records who made the change.
 */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema
    .createTable("acquisition_exclusions")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("scope_type", "text", (c) => c.notNull())
    .addColumn("domain", "text")
    .addColumn("resource_ref", "text")
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("detail", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("created_by", "text")
    .addColumn("cleared_at", "text")
    .addColumn("cleared_by", "text")
    .execute();

  await db.schema
    .createIndex("acquisition_exclusions_active_scope")
    .on("acquisition_exclusions")
    .columns(["cleared_at", "scope_type", "domain"])
    .execute();
  await db.schema
    .createIndex("acquisition_exclusions_active_resource")
    .on("acquisition_exclusions")
    .columns(["cleared_at", "resource_ref"])
    .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.dropTable("acquisition_exclusions").execute();
}
