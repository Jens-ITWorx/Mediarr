import { type Kysely } from "kysely";

/**
 * File Operation Journal atomicity (R2). `import_plans.op_count` records the COMPLETE number of file
 * operations a plan must contain. Combined with atomic (single-transaction) plan materialization, this
 * lets the executor refuse any plan whose operations are incomplete — a crash can never leave an
 * apparently-valid partial plan that a retry would execute.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("import_plans").addColumn("op_count", "integer").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("import_plans").dropColumn("op_count").execute();
}
