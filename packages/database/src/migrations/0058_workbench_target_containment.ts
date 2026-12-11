import { type Kysely, sql } from "kysely";

/** Bind reviewed Workbench destinations to a specific real root object and relative path. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("workbench_plan_items").addColumn("target_root_real_path", "text").execute();
  await db.schema.alterTable("workbench_plan_items").addColumn("target_root_device_id", "text").execute();
  await db.schema.alterTable("workbench_plan_items").addColumn("target_root_inode", "text").execute();
  await db.schema.alterTable("workbench_plan_items").addColumn("target_relative_path", "text").execute();

  // Legacy reviewed/executing plans have no root identity evidence and can never be guessed safely.
  await sql`
    update workbench_plans
    set status = 'stale',
        conflicts = '[{"code":"PLAN_STALE","itemId":null,"sourcePath":null,"message":"target containment evidence is missing after security upgrade","remediation":"Build and review a new Workbench plan."}]',
        updated_at = ${new Date().toISOString()}
    where status in ('reviewed', 'executing')
  `.execute(db);
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("workbench_plan_items").dropColumn("target_relative_path").execute();
  await db.schema.alterTable("workbench_plan_items").dropColumn("target_root_inode").execute();
  await db.schema.alterTable("workbench_plan_items").dropColumn("target_root_device_id").execute();
  await db.schema.alterTable("workbench_plan_items").dropColumn("target_root_real_path").execute();
}
