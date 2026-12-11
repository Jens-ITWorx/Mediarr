import type { Kysely } from "kysely";

/**
 * FE007: "try season 1, then follow". The operator opts a series in; once the media server reports
 * enough of the first regular season watched, a scheduled job reapplies the series' monitoring to
 * "all" through the reviewed reapply path. A row records the intent and the switch, never a file.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("series_trial_follows")
    .addColumn("series_identity_id", "text", (c) =>
      c.primaryKey().references("series.identity_id").onDelete("cascade")
    )
    // episodes of the first regular season that must be watched before following the rest
    .addColumn("watched_threshold", "integer", (c) => c.notNull())
    .addColumn("state", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("created_by", "text")
    .addColumn("followed_at", "text")
    .addColumn("last_checked_at", "text")
    .addColumn("last_error", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("series_trial_follows").ifExists().execute();
}
