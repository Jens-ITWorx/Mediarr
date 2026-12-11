import { type Kysely } from "kysely";

/**
 * Storage/import/file-safety core (M04): import plans, the durable file-operation journal,
 * space reservations, recycle bin, deterministic download identity (grabs), and file-identity
 * columns on the inventory.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("import_plans")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("status", "text", (c) => c.notNull()) // planned|executing|completed|failed|needs_review|cancelled
    .addColumn("plan", "text", (c) => c.notNull()) // serialized ImportPlan JSON (drives dry-run AND execution)
    .addColumn("correlation_id", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("completed_at", "text")
    .addColumn("error", "text")
    .execute();
  await db.schema.createIndex("import_plans_status_idx").on("import_plans").column("status").execute();

  await db.schema
    .createTable("file_operations")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("plan_id", "text", (c) =>
      c.notNull().references("import_plans.id").onDelete("cascade")
    )
    .addColumn("step_index", "integer", (c) => c.notNull())
    .addColumn("kind", "text", (c) => c.notNull()) // mkdir|hardlink|reflink|copy|place|verify|unlink|recycle
    .addColumn("source_path", "text")
    .addColumn("target_path", "text")
    .addColumn("expected", "text", (c) => c.notNull()) // JSON pre/postcondition data (sizes, devices)
    .addColumn("state", "text", (c) => c.notNull()) // pending|in_progress|done|failed|needs_review
    .addColumn("attempt", "integer", (c) => c.notNull())
    .addColumn("started_at", "text")
    .addColumn("finished_at", "text")
    .addColumn("error", "text")
    .addUniqueConstraint("file_operations_plan_step_key", ["plan_id", "step_index"])
    .execute();
  await db.schema.createIndex("file_operations_plan_idx").on("file_operations").column("plan_id").execute();

  await db.schema
    .createTable("space_reservations")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("plan_id", "text", (c) => c.notNull())
    .addColumn("volume_root", "text", (c) => c.notNull())
    .addColumn("bytes", "bigint", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("released_at", "text")
    .execute();
  await db.schema
    .createIndex("space_reservations_active_idx")
    .on("space_reservations")
    .columns(["volume_root", "released_at"])
    .execute();

  await db.schema
    .createTable("recycle_items")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("original_path", "text", (c) => c.notNull())
    .addColumn("recycle_path", "text", (c) => c.notNull())
    .addColumn("size_bytes", "bigint", (c) => c.notNull())
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("deleted_at", "text", (c) => c.notNull())
    .addColumn("retention_until", "text", (c) => c.notNull())
    .addColumn("restored_at", "text")
    .addColumn("purged_at", "text")
    .execute();

  // Deterministic acquisition identity chain anchor (adapters arrive in M05).
  await db.schema
    .createTable("grabs")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("release_title", "text", (c) => c.notNull())
    .addColumn("resource_ref", "text") // e.g. "episode:<uuid>" — what this grab intends to satisfy
    .addColumn("indexer_id", "text")
    .addColumn("download_client_id", "text")
    .addColumn("external_client_job_id", "text") // torrent hash / NZO id — THE import identity
    .addColumn("status", "text", (c) => c.notNull()) // pending|sent|downloading|completed|imported|failed|abandoned
    .addColumn("grabbed_at", "text", (c) => c.notNull())
    .addColumn("completed_at", "text")
    .addColumn("import_plan_id", "text")
    .addColumn("correlation_id", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("grabs_client_job_idx")
    .on("grabs")
    .columns(["download_client_id", "external_client_job_id"])
    .execute();

  // File-identity columns for inventory reconciliation (device/inode/nlink where meaningful).
  await db.schema.alterTable("file_assets").addColumn("device_id", "text").execute();
  await db.schema.alterTable("file_assets").addColumn("inode", "text").execute();
  await db.schema.alterTable("file_assets").addColumn("link_count", "integer").execute();
  await db.schema.alterTable("file_assets").addColumn("quick_hash", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const col of ["device_id", "inode", "link_count", "quick_hash"]) {
    await db.schema.alterTable("file_assets").dropColumn(col).execute();
  }
  for (const t of ["grabs", "recycle_items", "space_reservations", "file_operations", "import_plans"]) {
    await db.schema.dropTable(t).execute();
  }
}
