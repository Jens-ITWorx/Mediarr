import { type Kysely } from "kysely";

/** Indexer platform: configs, imported definitions (with provenance), stats, attempt ledger. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("indexers")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("protocol", "text", (c) => c.notNull()) // torznab|newznab|rss|definition
    .addColumn("enabled", "integer", (c) => c.notNull())
    .addColumn("priority", "integer", (c) => c.notNull())
    .addColumn("url", "text", (c) => c.notNull())
    .addColumn("api_key", "text")
    .addColumn("categories", "text", (c) => c.notNull()) // JSON number[]
    .addColumn("definition_id", "text") // for protocol=definition
    .addColumn("settings", "text", (c) => c.notNull()) // JSON per-definition field values (secrets included)
    .addColumn("request_delay_ms", "integer") // minimum spacing between requests
    .addColumn("rate_limit_per_hour", "integer")
    .addColumn("query_limit_per_day", "integer")
    .addColumn("grab_limit_per_day", "integer")
    .addColumn("minimum_seeders", "integer")
    .addColumn("seed_ratio", "real") // seed policy metadata → seed contracts
    .addColumn("seed_time_minutes", "integer")
    .addColumn("pack_seed_time_minutes", "integer")
    .addColumn("proxy", "text") // JSON {kind:"none"|"flaresolverr"|"socks", url?}
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("indexer_definitions")
    .addColumn("id", "text", (c) => c.primaryKey()) // definition file id (e.g. "mytracker")
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("yaml", "text", (c) => c.notNull())
    .addColumn("source_url", "text") // null = locally authored/uploaded
    .addColumn("sha256", "text", (c) => c.notNull())
    .addColumn("imported_at", "text", (c) => c.notNull())
    .addColumn("schema_valid", "integer", (c) => c.notNull())
    .addColumn("validation_errors", "text")
    .execute();

  // per-indexer counters/latency samples; the Observatory reads + aggregates
  await db.schema
    .createTable("indexer_events")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("indexer_id", "text", (c) => c.notNull())
    .addColumn("kind", "text", (c) => c.notNull()) // search|grab
    .addColumn("ok", "integer", (c) => c.notNull())
    .addColumn("status_code", "integer")
    .addColumn("duration_ms", "integer", (c) => c.notNull())
    .addColumn("result_count", "integer")
    .addColumn("error", "text")
    .addColumn("occurred_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("indexer_events_indexer_idx")
    .on("indexer_events")
    .columns(["indexer_id", "occurred_at"])
    .execute();

  // the search attempt ledger — answers "why is this still missing?" without logs
  await db.schema
    .createTable("search_attempts")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("intent", "text", (c) => c.notNull()) // JSON SearchIntent
    .addColumn("intent_hash", "text", (c) => c.notNull())
    .addColumn("trigger", "text", (c) => c.notNull()) // interactive|campaign|rss|auto
    .addColumn("resource_ref", "text")
    .addColumn("plan", "text", (c) => c.notNull()) // JSON per-indexer queries incl. skips + reasons
    .addColumn("dispatched_count", "integer", (c) => c.notNull())
    .addColumn("skipped_count", "integer", (c) => c.notNull())
    .addColumn("result_count", "integer", (c) => c.notNull())
    .addColumn("group_count", "integer", (c) => c.notNull())
    .addColumn("duration_ms", "integer", (c) => c.notNull())
    .addColumn("outcome", "text", (c) => c.notNull()) // completed|cancelled|failed
    .addColumn("started_at", "text", (c) => c.notNull())
    .addColumn("correlation_id", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("search_attempts_resource_idx")
    .on("search_attempts")
    .columns(["resource_ref", "started_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const t of ["search_attempts", "indexer_events", "indexer_definitions", "indexers"]) {
    await db.schema.dropTable(t).execute();
  }
}
