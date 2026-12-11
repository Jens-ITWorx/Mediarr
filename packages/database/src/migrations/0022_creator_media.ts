import { type Kysely } from "kysely";

/**
 * Creator / Web Media (M28, YouTube first). Composes the shared platform (MonitorableSource,
 * Identity, Representation, Job, Download, Media Truth, Naming, Journal). A creator is keyed by the
 * stable PROVIDER id (channel id), not its name/handle. A media item has ONE canonical identity per
 * provider media id even when discovered through a channel AND multiple playlists — memberships are
 * recorded separately so it is never downloaded twice. Immutable extraction snapshots reconstruct a
 * decision later even after provider metadata changes. Durable failure state stops the monitor from
 * hammering deleted/private items forever.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("creators")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("provider", "text", (c) => c.notNull().defaultTo("youtube"))
    .addColumn("provider_channel_id", "text", (c) => c.notNull())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("handle", "text")
    .addColumn("description", "text")
    .addColumn("image_url", "text")
    .addColumn("monitored", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("root_folder", "text")
    .addColumn("representation_profile_id", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema.createIndex("creators_provider_idx").on("creators").columns(["provider", "provider_channel_id"]).unique().execute();

  await db.schema
    .createTable("creator_media")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("creator_identity_id", "text", (c) => c.references("creators.identity_id").onDelete("set null"))
    .addColumn("provider", "text", (c) => c.notNull().defaultTo("youtube"))
    .addColumn("provider_media_id", "text", (c) => c.notNull())
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("url", "text", (c) => c.notNull())
    .addColumn("content_kind", "text", (c) => c.notNull().defaultTo("video")) // video|short|livestream|vod|premiere|audio|clip|unknown
    .addColumn("live_status", "text")
    .addColumn("published_at", "text")
    .addColumn("duration_seconds", "integer")
    .addColumn("description", "text")
    .addColumn("language", "text")
    .addColumn("monitored", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("wanted", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("file_asset_id", "text", (c) => c.references("file_assets.id").onDelete("set null"))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  // ONE canonical media identity per (provider, provider media id) — dedupe across sources.
  await db.schema.createIndex("creator_media_provider_idx").on("creator_media").columns(["provider", "provider_media_id"]).unique().execute();

  // Source membership + provenance: the SAME media may belong to a channel + many playlists.
  await db.schema
    .createTable("creator_source_memberships")
    .addColumn("media_identity_id", "text", (c) => c.notNull().references("creator_media.identity_id").onDelete("cascade"))
    .addColumn("source_id", "text", (c) => c.notNull()) // monitorable_sources.id
    .addColumn("source_kind", "text", (c) => c.notNull()) // channel|playlist|manual
    .addColumn("position", "integer") // playlist order where useful
    .addColumn("observed_at", "text", (c) => c.notNull())
    .addColumn("removed_at", "text") // membership disappearance is EVIDENCE, not a delete command
    .addPrimaryKeyConstraint("creator_source_memberships_pk", ["media_identity_id", "source_id"])
    .execute();

  // Immutable extraction snapshot (decision evidence — never mutated).
  await db.schema
    .createTable("creator_extraction_snapshots")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("media_identity_id", "text", (c) => c.notNull().references("creator_media.identity_id").onDelete("cascade"))
    .addColumn("provider_media_id", "text", (c) => c.notNull())
    .addColumn("channel_id", "text")
    .addColumn("playlist_ids", "text", (c) => c.notNull().defaultTo("[]"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("published_at", "text")
    .addColumn("extractor_version", "text")
    .addColumn("format_candidates", "text", (c) => c.notNull().defaultTo("[]"))
    .addColumn("selected_format", "text")
    .addColumn("subtitles", "text", (c) => c.notNull().defaultTo("[]"))
    .addColumn("assets", "text", (c) => c.notNull().defaultTo("[]"))
    .addColumn("source_url", "text", (c) => c.notNull())
    .addColumn("policy_version", "text")
    .addColumn("effective_policy", "text") // JSON: the resolved effective policy + why
    .addColumn("captured_at", "text", (c) => c.notNull())
    .execute();

  // Durable per-item failure state so permanent errors are not re-attempted forever.
  await db.schema
    .createTable("creator_media_failures")
    .addColumn("media_identity_id", "text", (c) => c.primaryKey().references("creator_media.identity_id").onDelete("cascade"))
    .addColumn("kind", "text", (c) => c.notNull())
    .addColumn("permanent", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("attempts", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("last_error", "text")
    .addColumn("next_retry_at", "text")
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("creator_media_failures").execute();
  await db.schema.dropTable("creator_extraction_snapshots").execute();
  await db.schema.dropTable("creator_source_memberships").execute();
  await db.schema.dropTable("creator_media").execute();
  await db.schema.dropTable("creators").execute();
}
