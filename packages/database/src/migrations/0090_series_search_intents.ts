import { sql, type Kysely } from "kysely";

/** Add and its follow-up intent share a commit; each target survives job-history pruning. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("series_search_requests")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("series_identity_id", "text", (c) =>
      c.notNull().references("series.identity_id").onDelete("cascade")
    )
    .addColumn("tmdb_id", "text")
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("sync_job_id", "text")
    .addColumn("job_id", "text")
    .addColumn("scan_cursor", "text")
    .addColumn("targets_registered", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("error", "text")
    .addColumn("correlation_id", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await sql`create unique index series_search_requests_active on series_search_requests (series_identity_id)
    where status in ('pending', 'syncing', 'ready', 'searching')`.execute(db);
  await db.schema
    .createIndex("series_search_requests_status")
    .on("series_search_requests")
    .columns(["status", "updated_at", "id"])
    .execute();
  await db.schema
    .createIndex("series_search_requests_series")
    .on("series_search_requests")
    .columns(["series_identity_id", "created_at", "id"])
    .execute();
  await db.schema
    .createTable("series_search_targets")
    .addColumn("request_id", "text", (c) =>
      c.notNull().references("series_search_requests.id").onDelete("cascade")
    )
    .addColumn("cursor_key", "text", (c) => c.notNull())
    .addColumn("resource_ref", "text", (c) => c.notNull())
    .addColumn("representation_slot", "text")
    .addColumn("job_id", "text", (c) => c.notNull().unique())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("series_search_targets_pk", ["request_id", "cursor_key"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("series_search_targets").execute();
  await db.schema.dropTable("series_search_requests").execute();
}
