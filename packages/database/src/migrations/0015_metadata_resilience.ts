import { type Kysely } from "kysely";

/**
 * Metadata provider resilience (M24): a durable cache of provider responses (so an outage
 * serves last-known values and NEVER corrupts identity) and per-provider health/circuit-breaker
 * telemetry. This is the canonical resilient-contract foundation every metadata adapter inherits.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("metadata_cache")
    .addColumn("cache_key", "text", (c) => c.primaryKey()) // provider|domain|lookup-hash
    .addColumn("provider", "text", (c) => c.notNull())
    .addColumn("domain", "text", (c) => c.notNull())
    .addColumn("payload", "text", (c) => c.notNull()) // JSON ProviderFieldValues
    .addColumn("fetched_at", "text", (c) => c.notNull())
    .addColumn("expires_at", "text", (c) => c.notNull())
    .execute();
  await db.schema.createIndex("metadata_cache_provider_idx").on("metadata_cache").column("provider").execute();

  await db.schema
    .createTable("metadata_provider_health")
    .addColumn("provider", "text", (c) => c.primaryKey())
    .addColumn("ok_count", "integer", (c) => c.notNull())
    .addColumn("fail_count", "integer", (c) => c.notNull())
    .addColumn("consecutive_failures", "integer", (c) => c.notNull())
    .addColumn("last_ok_at", "text")
    .addColumn("last_fail_at", "text")
    .addColumn("last_error", "text")
    .addColumn("last_latency_ms", "integer")
    .addColumn("breaker_open_until", "text") // circuit-breaker cooldown deadline
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("metadata_provider_health").execute();
  await db.schema.dropTable("metadata_cache").execute();
}
