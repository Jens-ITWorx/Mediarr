import type { Kysely } from "kysely";

/** ST057: a native client observation, separate from Mediarr host filesystem capacity. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("download_client_health")
    .addColumn("storage_evidence", "text").execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("download_client_health")
    .dropColumn("storage_evidence").execute();
}
