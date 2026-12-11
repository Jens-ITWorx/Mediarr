import { type Kysely } from "kysely";

/** Release intelligence & policy: profiles, custom formats, delays, decision snapshots,
 * hunt campaigns, desired-state config documents (M07). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("quality_profiles")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("items", "text", (c) => c.notNull()) // JSON ordered allowed quality names
    .addColumn("cutoff", "text", (c) => c.notNull()) // quality name — upgrade STOP, not grab ceiling
    .addColumn("upgrades_allowed", "integer", (c) => c.notNull())
    .addColumn("min_format_score", "integer", (c) => c.notNull())
    .addColumn("cutoff_format_score", "integer") // stop format upgrades at this score
    .addColumn("format_scores", "text", (c) => c.notNull()) // JSON {customFormatId: score}
    .addColumn("size_limits", "text", (c) => c.notNull()) // JSON {qualityName: {minGb?, maxGb?, prefGb?}}
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("custom_formats")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("spec", "text", (c) => c.notNull()) // JSON condition groups + optional test cases
    .addColumn("media_domains", "text") // JSON domain keys or null = all
    .addColumn("trash_id", "text") // provenance for TRaSH-synced formats
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("delay_profiles")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("preferred_protocol", "text", (c) => c.notNull()) // torrent|usenet|either
    .addColumn("torrent_delay_minutes", "integer", (c) => c.notNull())
    .addColumn("usenet_delay_minutes", "integer", (c) => c.notNull())
    .addColumn("bypass_above_format_score", "integer")
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();

  // persisted decision evidence — reproduces WHY a grab happened after configs change
  await db.schema
    .createTable("decision_snapshots")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("resource_ref", "text")
    .addColumn("search_attempt_id", "text")
    .addColumn("profile_id", "text")
    .addColumn("config_fingerprint", "text", (c) => c.notNull()) // hash of profile+formats+delay at decision time
    .addColumn("candidates", "text", (c) => c.notNull()) // JSON full evaluation incl. rejections
    .addColumn("winner_title", "text")
    .addColumn("decided_at", "text", (c) => c.notNull())
    .addColumn("correlation_id", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("decision_snapshots_resource_idx")
    .on("decision_snapshots")
    .columns(["resource_ref", "decided_at"])
    .execute();

  await db.schema
    .createTable("campaigns")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("type", "text", (c) => c.notNull()) // missing|cutoff|upgrade
    .addColumn("domain", "text") // restrict to a media domain, null = all registered
    .addColumn("state", "text", (c) => c.notNull()) // active|paused|completed|cancelled
    .addColumn("batch_size", "integer", (c) => c.notNull())
    .addColumn("cooldown_hours", "integer", (c) => c.notNull()) // after zero/all-rejected results
    .addColumn("max_queue_depth", "integer", (c) => c.notNull()) // backpressure: skip tick above this
    .addColumn("cursor", "text") // JSON durable position
    .addColumn("last_serviced_at", "text") // fairness rotation key
    .addColumn("items_searched", "integer", (c) => c.notNull())
    .addColumn("items_found", "integer", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  // desired-state configuration documents with versions/provenance (Config Studio)
  await db.schema
    .createTable("config_docs")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("kind", "text", (c) => c.notNull()) // custom-formats|quality-profiles|delay-profiles
    .addColumn("version", "integer", (c) => c.notNull())
    .addColumn("content", "text", (c) => c.notNull()) // JSON desired state
    .addColumn("source", "text", (c) => c.notNull()) // manual|trash|import|rollback
    .addColumn("source_detail", "text") // e.g. TRaSH ref/hash
    .addColumn("comment", "text")
    .addColumn("applied_at", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addUniqueConstraint("config_docs_kind_version_key", ["kind", "version"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const t of ["config_docs", "campaigns", "decision_snapshots", "delay_profiles", "custom_formats", "quality_profiles"]) {
    await db.schema.dropTable(t).execute();
  }
}
