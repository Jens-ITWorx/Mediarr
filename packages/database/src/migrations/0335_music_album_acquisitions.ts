import type { Kysely } from "kysely";

/**
 * Music wanted sweep (Lidarr parity): one row per album the scheduled sweep has worked on. A round
 * starts with an indexer search; `first_grab_at` is the round's first indexer grab, and when the
 * album is still missing six hours later (or no indexer offered an acceptable release) the round
 * hands over to Soulseek once (`soulseek_requested_at`). `next_attempt_at` is the per-album
 * cooldown the sweep respects. Bookkeeping only: it grants no acquisition authority. Removing the
 * album removes its row. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("music_album_acquisitions")
    .addColumn("album_identity_id", "text", (c) =>
      c.primaryKey().references("album_groups.identity_id").onDelete("cascade")
    )
    .addColumn("round_started_at", "text")
    .addColumn("last_searched_at", "text")
    .addColumn("search_count", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("first_grab_at", "text")
    .addColumn("soulseek_requested_at", "text")
    .addColumn("next_attempt_at", "text")
    .addColumn("last_outcome", "text")
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("music_album_acquisitions_next_idx")
    .on("music_album_acquisitions")
    .column("next_attempt_at")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("music_album_acquisitions").execute();
}
