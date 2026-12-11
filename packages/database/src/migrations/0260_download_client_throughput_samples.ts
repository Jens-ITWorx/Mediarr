import type { Kysely } from "kysely";

/**
 * VI011: the total download speed a client reported at each observation pass, kept for the last
 * hour only, so the Downloads client strip can draw a sparkline. Evidence of what the client said;
 * null when no job reported a speed. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("download_client_throughput_samples")
    .addColumn("client_id", "text", (c) =>
      c.notNull().references("download_clients.id").onDelete("cascade")
    )
    .addColumn("sampled_at", "text", (c) => c.notNull())
    .addColumn("download_bps", "bigint")
    .addPrimaryKeyConstraint("download_client_throughput_samples_pk", ["client_id", "sampled_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("download_client_throughput_samples").ifExists().execute();
}
