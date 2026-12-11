import type { Kysely } from "kysely";

/** Bind new resource leases to the exact job execution. Legacy rows stay conservatively occupied
 * while their owning job's execution lease is live; no running ownership is guessed during upgrade. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("resource_leases")
    .addColumn("execution_generation", "integer")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("resource_leases").dropColumn("execution_generation").execute();
}
