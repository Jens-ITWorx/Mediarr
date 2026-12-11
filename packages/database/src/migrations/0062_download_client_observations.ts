import { type Kysely } from "kysely";

/**
 * P0E — observed download-client truth. Two read-only observation tables:
 *
 *  - `download_client_health`: the durable outcome of the last connection test per client, so the
 *    UI can say `untested | healthy | failed` from evidence instead of assuming a configured client
 *    works;
 *  - `download_client_observed_jobs`: every job the client itself reports (Mediarr-owned or not),
 *    keyed by client + external id, with an ownership classification (`mediarr` = a Mediarr grab
 *    owns it, `donor` = carries a known donor category/label, `unknown`) and first/last-seen /
 *    gone timestamps so queue adoption and history can be reasoned about without ever mutating
 *    the client. Rows are never deleted by the observer; a job that disappeared is marked `gone_at`.
 */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema
    .createTable("download_client_health")
    .addColumn("client_id", "text", (c) => c.primaryKey())
    .addColumn("state", "text", (c) => c.notNull()) // untested|healthy|failed
    .addColumn("version", "text")
    .addColumn("last_test_at", "text")
    .addColumn("last_ok_at", "text")
    .addColumn("last_error", "text")
    .addColumn("job_count", "integer")
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("download_client_observed_jobs")
    .addColumn("id", "text", (c) => c.primaryKey()) // `${client_id}:${external_id}`
    .addColumn("client_id", "text", (c) => c.notNull())
    .addColumn("external_id", "text", (c) => c.notNull())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("state", "text", (c) => c.notNull()) // queued|downloading|paused|completed|failed
    .addColumn("progress", "real", (c) => c.notNull())
    .addColumn("size_bytes", "bigint")
    .addColumn("downloaded_bytes", "bigint")
    .addColumn("uploaded_bytes", "bigint")
    .addColumn("ratio", "real")
    .addColumn("seeding", "integer", (c) => c.notNull())
    .addColumn("category", "text")
    .addColumn("tags", "text") // JSON string[]
    .addColumn("save_path", "text")
    .addColumn("content_path", "text")
    .addColumn("error_message", "text")
    .addColumn("ownership", "text", (c) => c.notNull()) // mediarr|donor|unknown
    .addColumn("grab_id", "text")
    .addColumn("first_seen_at", "text", (c) => c.notNull())
    .addColumn("last_seen_at", "text", (c) => c.notNull())
    .addColumn("gone_at", "text")
    .execute();
  await db.schema
    .createIndex("download_client_observed_jobs_client_idx")
    .on("download_client_observed_jobs")
    .columns(["client_id", "gone_at"])
    .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.dropTable("download_client_observed_jobs").execute();
  await db.schema.dropTable("download_client_health").execute();
}
