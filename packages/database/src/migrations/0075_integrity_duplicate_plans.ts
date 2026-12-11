import type { Kysely } from "kysely";

/**
 * Durable, review-only evidence for generic exact decoded-audio duplicate clusters. The serialized
 * plan deliberately stays separate from import/file-operation journals: this slice never schedules
 * a filesystem effect and a future handoff must create its own independently reviewed journal.
 */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema
    .createTable("integrity_duplicate_plans")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("status", "text", (column) => column.notNull())
    .addColumn("plan_hash", "text", (column) => column.notNull())
    // Raw plan evidence contains registered-root paths and audio fingerprints. It is server-only;
    // routes expose a root-relative, fingerprint-free projection instead.
    .addColumn("plan", "text", (column) => column.notNull())
    .addColumn("created_by", "text", (column) => column.notNull())
    .addColumn("created_at", "text", (column) => column.notNull())
    .addColumn("updated_at", "text", (column) => column.notNull())
    .addColumn("reviewed_by", "text")
    .addColumn("reviewed_at", "text")
    .addColumn("last_revalidated_at", "text")
    // Sanitized revalidation status only: mismatch asset IDs and field codes, never paths/digests.
    .addColumn("revalidation", "text")
    .execute();
  await db.schema
    .createIndex("integrity_duplicate_plans_status_updated_idx")
    .on("integrity_duplicate_plans")
    .columns(["status", "updated_at", "id"])
    .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.dropTable("integrity_duplicate_plans").execute();
}
