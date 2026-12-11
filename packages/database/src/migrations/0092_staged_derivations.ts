import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("staged_derivations")
    .addColumn("id", "text", (c) => c.primaryKey().notNull())
    .addColumn("kind", "text", (c) => c.notNull())
    .addColumn("resource_ref", "text", (c) => c.notNull())
    .addColumn("request_key", "text", (c) => c.notNull().unique())
    // Historical IDs survive ordinary inventory removal; only live ownership retains an FK.
    .addColumn("source_file_asset_id", "text", (c) => c.notNull())
    .addColumn("active_source_file_asset_id", "text", (c) =>
      c.unique().references("file_assets.id").onDelete("restrict")
    )
    .addColumn("derived_file_asset_id", "text", (c) => c.unique())
    .addColumn("copy_plan_id", "text", (c) =>
      c.notNull().unique().references("import_plans.id").onDelete("restrict")
    )
    .addColumn("placement_plan_id", "text", (c) =>
      c.unique().references("import_plans.id").onDelete("restrict")
    )
    .addColumn("stage_path", "text", (c) => c.notNull().unique())
    .addColumn("target_path", "text", (c) => c.notNull())
    .addColumn("placement_plan", "text")
    .addColumn("intent", "text", (c) => c.notNull())
    .addColumn("phase", "text", (c) => c.notNull())
    .addColumn("revision", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("execution_job_id", "text")
    .addColumn("execution_owner", "text")
    .addColumn("execution_token", "text")
    .addColumn("execution_generation", "integer")
    .addColumn("created_identity", "text")
    .addColumn("copy_receipt", "text")
    .addColumn("sealed_evidence", "text")
    .addColumn("placement_receipt", "text")
    .addColumn("error", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("completed_at", "text")
    .addCheckConstraint(
      "staged_derivations_phase",
      sql`phase in ('planned', 'copying', 'copied', 'mutating', 'sealed', 'placing', 'metadata_pending', 'completed', 'needs_review', 'cancelled')`
    )
    .addCheckConstraint("staged_derivations_revision", sql`revision >= 0`)
    .addCheckConstraint(
      "staged_derivations_distinct_plan",
      sql`placement_plan_id is null or placement_plan_id <> copy_plan_id`
    )
    .addCheckConstraint(
      "staged_derivations_distinct_asset",
      sql`derived_file_asset_id is null or derived_file_asset_id <> source_file_asset_id`
    )
    .addCheckConstraint(
      "staged_derivations_source_claim",
      sql`(phase in ('completed', 'cancelled') and active_source_file_asset_id is null) or (phase not in ('completed', 'cancelled') and active_source_file_asset_id is not null and active_source_file_asset_id = source_file_asset_id)`
    )
    .addCheckConstraint(
      "staged_derivations_completed_asset",
      sql`phase <> 'completed' or derived_file_asset_id is not null`
    )
    .addCheckConstraint(
      "staged_derivations_execution_claim",
      sql`(execution_job_id is null and execution_owner is null and execution_token is null and execution_generation is null) or (execution_job_id is not null and execution_owner is not null and execution_token is not null and execution_generation is not null and execution_generation >= 0)`
    )
    .execute();
  await db.schema
    .createIndex("staged_derivations_resource_phase")
    .on("staged_derivations")
    .columns(["resource_ref", "phase"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("staged_derivations").execute();
}
