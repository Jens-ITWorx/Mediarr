import { type Kysely } from "kysely";

/**
 * Immutable migration preview/apply (R7). Persists a deterministic `plan_hash` on every preview so
 * apply can rebuild the plan from the source and execute it ONLY when the rebuilt plan's hash equals
 * the previewed hash. If the source drifted between preview and apply, the hashes differ and apply is
 * refused (re-preview required) — apply can never silently execute a plan the operator never saw.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("migration_reports").addColumn("plan_hash", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("migration_reports").dropColumn("plan_hash").execute();
}
