import type { Kysely } from "kysely";

/**
 * OP038 / OP125: what the download client itself reports beyond state and sizes — the tracker's
 * status message (Deluge tracker_status, a Transmission tracker warning/error), the job's current
 * download speed and its position in the client's own queue. All nullable: a client that cannot
 * report one leaves it empty and the UI says "onbekend" instead of guessing.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("download_client_observed_jobs").addColumn("tracker_state", "text").execute();
  await db.schema.alterTable("download_client_observed_jobs").addColumn("download_speed", "bigint").execute();
  await db.schema.alterTable("download_client_observed_jobs").addColumn("queue_position", "integer").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("download_client_observed_jobs").dropColumn("queue_position").execute();
  await db.schema.alterTable("download_client_observed_jobs").dropColumn("download_speed").execute();
  await db.schema.alterTable("download_client_observed_jobs").dropColumn("tracker_state").execute();
}
