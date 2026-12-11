import type { Kysely } from "kysely";

/** FS106: alternative numbering remains separate from canonical episode identities and attachments. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("series_episode_order_selections")
    .addColumn("series_identity_id", "text", c => c.primaryKey().references("series.identity_id").onDelete("cascade"))
    .addColumn("kind", "text", c => c.notNull())
    .addColumn("provider", "text")
    .addColumn("provider_order_id", "text")
    .addColumn("provider_series_id", "text")
    .addColumn("revision", "text", c => c.notNull())
    .addColumn("catalog_revision", "text", c => c.notNull())
    .addColumn("provider_revision", "text")
    .addColumn("selected_by", "text")
    .addColumn("updated_at", "text", c => c.notNull()).execute();
  await db.schema.createTable("series_episode_order_members")
    .addColumn("series_identity_id", "text", c => c.notNull().references("series_episode_order_selections.series_identity_id").onDelete("cascade"))
    // Preserve the selected identity witness when an episode disappears: drift must remain detectable.
    .addColumn("episode_identity_id", "text", c => c.notNull())
    .addColumn("provider_episode_id", "text", c => c.notNull())
    .addColumn("canonical_season", "integer", c => c.notNull())
    .addColumn("canonical_episode", "integer", c => c.notNull())
    .addColumn("ordered_season", "integer")
    .addColumn("ordered_episode", "integer", c => c.notNull())
    .addColumn("absolute_number", "integer")
    .addPrimaryKeyConstraint("series_episode_order_members_pk", ["series_identity_id", "episode_identity_id"])
    .addUniqueConstraint("series_episode_order_members_provider_unique", ["series_identity_id", "provider_episode_id"])
    .addUniqueConstraint("series_episode_order_members_position_unique", ["series_identity_id", "ordered_season", "ordered_episode"])
    .addUniqueConstraint("series_episode_order_members_absolute_unique", ["series_identity_id", "absolute_number"]).execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("series_episode_order_members").ifExists().execute();
  await db.schema.dropTable("series_episode_order_selections").ifExists().execute();
}
