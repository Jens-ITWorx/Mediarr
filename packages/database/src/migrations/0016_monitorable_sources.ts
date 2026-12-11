import { type Kysely } from "kysely";

/**
 * MonitorableSource (M26): the ONE durable machinery every recurring domain reuses — series,
 * artists, authors, comic series, podcasts, YouTube channels, playlists, feeds, lists,
 * collections. A source carries its monitoring mode, policy, filters, and a durable cursor;
 * discovered items are recorded in a dedupe ledger so re-discovery is idempotent and downtime
 * catch-up is possible. No domain-specific scheduler loops — one monitor.tick drives them all.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("monitorable_sources")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("kind", "text", (c) => c.notNull()) // series|artist|author|comic-series|podcast|youtube-channel|playlist|feed|list|collection
    .addColumn("provider", "text", (c) => c.notNull()) // MonitorProvider key
    .addColumn("locator", "text", (c) => c.notNull()) // URL / feed / channel id / list id
    .addColumn("label", "text", (c) => c.notNull())
    .addColumn("identity_ref", "text") // linked Mediarr identity, when the source maps to one
    .addColumn("mode", "text", (c) => c.notNull()) // MonitoringMode (future behavior)
    .addColumn("filter", "text", (c) => c.notNull()) // JSON MonitorFilter
    .addColumn("policy", "text", (c) => c.notNull()) // JSON acquisition/representation/retention policy refs
    .addColumn("cursor", "text") // JSON durable checkpoint (last GUID + last published date)
    .addColumn("backfill_state", "text") // JSON backfill request + progress (separate from future)
    .addColumn("paused", "integer", (c) => c.notNull())
    .addColumn("poll_interval_seconds", "integer", (c) => c.notNull())
    .addColumn("next_check_at", "text", (c) => c.notNull())
    .addColumn("last_check_at", "text")
    .addColumn("last_success_at", "text")
    .addColumn("last_change_at", "text")
    .addColumn("last_error", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("monitorable_sources_due_idx")
    .on("monitorable_sources")
    .columns(["paused", "next_check_at"])
    .execute();

  // durable discovery ledger: one row per (source, stable external item id). Makes re-discovery
  // idempotent and records the action taken (review/acquire/skip) with a reason.
  await db.schema
    .createTable("discovered_items")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("source_id", "text", (c) => c.notNull().references("monitorable_sources.id").onDelete("cascade"))
    .addColumn("external_id", "text", (c) => c.notNull()) // stable GUID / enclosure / video id
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("published_at", "text")
    .addColumn("metadata", "text", (c) => c.notNull()) // JSON provider item payload
    .addColumn("state", "text", (c) => c.notNull()) // discovered|review|accepted|acquiring|acquired|skipped|ignored
    .addColumn("reason", "text")
    .addColumn("discovered_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addUniqueConstraint("discovered_items_source_ext_key", ["source_id", "external_id"])
    .execute();
  await db.schema
    .createIndex("discovered_items_source_state_idx")
    .on("discovered_items")
    .columns(["source_id", "state"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("discovered_items").execute();
  await db.schema.dropTable("monitorable_sources").execute();
}
