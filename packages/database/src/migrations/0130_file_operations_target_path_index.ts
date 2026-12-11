import type { Kysely } from "kysely";

/**
 * Ledger #282 — general Book post-placement recovery reads journaled placements by target path
 * inside a Book library root on Workbench reads. `file_operations` was only indexed by `plan_id`, so
 * a sargable target-path range needs this index to stay bounded on large journals. Index only; no
 * data is rewritten.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createIndex("file_operations_target_path_idx")
    .ifNotExists()
    .on("file_operations")
    .column("target_path")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("file_operations_target_path_idx").ifExists().execute();
}
