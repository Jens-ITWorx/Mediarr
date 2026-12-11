import type { Kysely } from "kysely";

/** OP059: absence of a native upstream category observation is unknown, never a label guess. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("download_client_observed_jobs")
    .addColumn("native_category_evidence", "text").execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("download_client_observed_jobs")
    .dropColumn("native_category_evidence").execute();
}
