import { type Kysely } from "kysely";

/**
 * Metadata provider credentials (M24.gov). Keyed providers (TMDB, ComicVine, TheTVDB) are normal
 * Mediarr integrations: an instance owner configures the credential at runtime (Integration
 * Center), NOT only via a build-time env var. Credentials are stored here so they can be
 * configured without rebuilding the container; they are redacted on API read, merged on write,
 * and never re-exposed in plaintext, logged, or included in support bundles. Environment
 * variables remain a fallback for development / CI / bootstrap / automated live tests.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("metadata_provider_credentials")
    .addColumn("provider", "text", (c) => c.primaryKey()) // descriptor key, e.g. "tmdb"
    .addColumn("secrets", "text", (c) => c.notNull()) // JSON {credentialKey: value}; redacted on read
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("metadata_provider_credentials").execute();
}
