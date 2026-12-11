import { type Kysely } from "kysely";

/**
 * V3-H10a — durable acquisition outbox for MonitorableSource. Previously a monitor tick inserted a
 * discovered item and THEN called onAcquire; a crash between the two lost the acquisition forever (the
 * item sat "accepted" with nothing to re-drive it). Now materialization persists a durable
 * `monitor_acquisitions` intent in the SAME transaction as the discovered item, and a dispatcher
 * consumes it. `UNIQUE(discovered_item_id)` makes the handoff exactly-once.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("monitor_acquisitions")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("discovered_item_id", "text", (c) => c.notNull().unique())
    .addColumn("source_id", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull().defaultTo("pending")) // pending | dispatching | done | failed
    .addColumn("reason", "text")
    .addColumn("attempts", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema.createIndex("monitor_acquisitions_status").on("monitor_acquisitions").columns(["status"]).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("monitor_acquisitions").execute();
}
