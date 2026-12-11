import type { Kysely } from "kysely";

/**
 * FE075: an hourly tally of health checks per connection (download client, integration, metadata
 * provider), so System can show a 30-day strip of when a connection worked or failed. One row per
 * connection per UTC hour; only counts and a short error class are stored, never a credential or
 * URL. Rows older than 31 days are pruned by the writer. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("connection_health_samples")
    .addColumn("kind", "text", (column) => column.notNull())
    .addColumn("ref_id", "text", (column) => column.notNull())
    .addColumn("hour", "text", (column) => column.notNull())
    .addColumn("ok_count", "integer", (column) => column.notNull().defaultTo(0))
    .addColumn("fail_count", "integer", (column) => column.notNull().defaultTo(0))
    .addPrimaryKeyConstraint("connection_health_samples_pk", ["kind", "ref_id", "hour"])
    .execute();
  await db.schema
    .createIndex("connection_health_samples_hour_idx")
    .on("connection_health_samples")
    .column("hour")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("connection_health_samples").execute();
}
