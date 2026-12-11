import type { Kysely } from "kysely";

/**
 * FE051: transcodes the media server itself reported while someone read the live-session view.
 * One row per server, Mediarr file path and six-hour window, so a file that transcodes on several
 * evenings stands out without a single long session counting many times. Only the server's own
 * facts are kept (cause codes, source codecs, title); rows older than 120 days are pruned by the
 * writer. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("transcode_observations")
    .addColumn("integration_id", "text", (column) => column.notNull())
    .addColumn("local_path", "text", (column) => column.notNull())
    .addColumn("bucket", "text", (column) => column.notNull())
    .addColumn("title", "text")
    .addColumn("causes", "text", (column) => column.notNull())
    .addColumn("video_from", "text")
    .addColumn("audio_from", "text")
    .addColumn("observed_at", "text", (column) => column.notNull())
    .addPrimaryKeyConstraint("transcode_observations_pk", ["integration_id", "local_path", "bucket"])
    .execute();
  await db.schema
    .createIndex("transcode_observations_observed_idx")
    .on("transcode_observations")
    .column("observed_at")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("transcode_observations").execute();
}
