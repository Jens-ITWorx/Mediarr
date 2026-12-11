import { type Kysely, sql } from "kysely";

/**
 * Cryptographically bind every newly reviewed Workbench item to all source bytes.
 *
 * The column is nullable solely so existing installations can migrate without inventing evidence
 * that was never reviewed. Every legacy non-terminal plan is made stale, and the runtime repeats
 * the same fail-closed check if a null digest is ever encountered. Operators must build a new plan;
 * an old approval is never silently transferred to current file contents.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("workbench_plan_items")
    .addColumn("source_content_sha256", "text")
    .execute();

  await invalidateLegacyWorkbenchPlans(db);
}

/** Exported for a dialect-matrix regression of the irreversible legacy safety sweep. */
export async function invalidateLegacyWorkbenchPlans<DB>(db: Kysely<DB>): Promise<void> {
  const now = new Date().toISOString();
  const conflicts = JSON.stringify([
    {
      code: "PLAN_STALE",
      itemId: null,
      sourcePath: null,
      message: "the reviewed plan predates the required full source-content digest",
      remediation: "Build and review a new plan so every source is cryptographically bound.",
    },
  ]);
  await sql`
    update workbench_plans
    set status = 'stale',
        conflicts = ${conflicts},
        updated_at = ${now}
    where status in ('draft', 'reviewed', 'executing')
      and exists (
        select 1 from workbench_plan_items
        where workbench_plan_items.plan_id = workbench_plans.id
          and workbench_plan_items.source_content_sha256 is null
      )
  `.execute(db);
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  // A rollback removes evidence from plans created after this migration too. Stale every plan that
  // could otherwise execute before dropping the column; approval must never survive loss of its
  // cryptographic source binding.
  const now = new Date().toISOString();
  const conflicts = JSON.stringify([
    {
      code: "PLAN_STALE",
      itemId: null,
      sourcePath: null,
      message: "schema rollback removed the required full source-content digest",
      remediation: "Upgrade and build a new reviewed plan before executing any Workbench effect.",
    },
  ]);
  await sql`
    update workbench_plans
    set status = 'stale',
        conflicts = ${conflicts},
        updated_at = ${now}
    where status in ('draft', 'reviewed', 'executing')
  `.execute(db);
  await db.schema.alterTable("workbench_plan_items").dropColumn("source_content_sha256").execute();
}
