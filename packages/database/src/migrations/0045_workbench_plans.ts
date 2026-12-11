import type { Kysely } from "kysely";

/**
 * Durable, immutable Manual-Import/Repair Workbench plans (M30). The operator reviews a SPECIFIC set
 * of effects; execution must replay exactly that plan or fail closed. A client-supplied mapping list
 * plus a hash of itself proves nothing, so the reviewed plan — including the evidence it was judged
 * against (source dev/inode/type/size, target topology, ownership expectation, identity revision,
 * representation target, strategy, operation count) — is persisted server-side and execution
 * addresses it by id alone.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("workbench_plans")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("plan_hash", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("origin", "text", (c) => c.notNull())
    .addColumn("origin_ref", "text")
    .addColumn("operation_count", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("total_storage_delta_bytes", "bigint", (c) => c.notNull().defaultTo(0))
    .addColumn("safe_mode_at_review", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("conflicts", "text")
    .addColumn("created_by", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("executed_at", "text")
    .addColumn("job_id", "text")
    .execute();
  await db.schema
    .createIndex("workbench_plans_status")
    .on("workbench_plans")
    .columns(["status", "updated_at"])
    .execute();

  await db.schema
    .createTable("workbench_plan_items")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("plan_id", "text", (c) =>
      c.notNull().references("workbench_plans.id").onDelete("cascade")
    )
    .addColumn("position", "integer", (c) => c.notNull())
    .addColumn("source_path", "text", (c) => c.notNull())
    .addColumn("source_device_id", "text", (c) => c.notNull())
    .addColumn("source_inode", "text", (c) => c.notNull())
    .addColumn("source_type", "text", (c) => c.notNull())
    .addColumn("source_size_bytes", "bigint", (c) => c.notNull().defaultTo(0))
    .addColumn("target_path", "text", (c) => c.notNull())
    .addColumn("target_device_id", "text")
    .addColumn("target_root", "text", (c) => c.notNull())
    .addColumn("domain", "text", (c) => c.notNull())
    .addColumn("strategy", "text", (c) => c.notNull())
    .addColumn("preserve_source", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("ownership_expectation", "text", (c) => c.notNull())
    .addColumn("identity_revision", "text")
    .addColumn("representation_target", "text")
    .addColumn("episode_targets", "text")
    .addColumn("storage_delta_bytes", "bigint", (c) => c.notNull().defaultTo(0))
    .addColumn("ops", "text", (c) => c.notNull())
    .addColumn("warnings", "text")
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("result_reason", "text")
    .addColumn("import_plan_id", "text")
    .execute();
  await db.schema
    .createIndex("workbench_plan_items_plan")
    .on("workbench_plan_items")
    .columns(["plan_id", "position"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("workbench_plan_items").execute();
  await db.schema.dropTable("workbench_plans").execute();
}
