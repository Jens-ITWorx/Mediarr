import { sql, PostgresAdapter, type Kysely } from "kysely";

/**
 * Ledger #279 / #42 — explicit, file-exact release of a Music rendition ownership hold.
 *
 * A prepared `music_representation_files` mapping is an ownership HOLD in the canonical deletion
 * journal (`hasMusicRepresentationClaim`). A reviewed per-slot replacement or a reviewed rendition
 * retirement needs that hold lifted for exactly the reviewed files of exactly one journaled
 * deletion plan, and for nothing else. A grant:
 *
 * - belongs to ONE deletion plan (`plan_id`, unique) and ONE rendition (`representation_id`);
 * - lists every released mapping (`representation_id`, `track_id`, `file_asset_id`) together with
 *   the reviewed physical identity (path, device, inode, size, mtime);
 * - only lifts the hold while `status = 'active'` and only for a caller that names this exact
 *   grant AND plan; a mapping whose current file row no longer matches the recorded identity stays
 *   held (fail closed).
 *
 * Consumed/revoked grants stay as audit evidence. Additive only; existing rows are untouched.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("music_representation_release_grants")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("plan_id", "text", (c) => c.notNull().unique())
    .addColumn("album_id", "text", (c) => c.notNull())
    .addColumn("edition_id", "text", (c) => c.notNull())
    // audit evidence: no foreign key, so a later album removal is never blocked by history
    .addColumn("representation_id", "text", (c) => c.notNull())
    .addColumn("purpose", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("reason", "text")
    .addColumn("created_by", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("closed_at", "text")
    .addCheckConstraint(
      "music_representation_release_grant_status",
      sql`status in ('active', 'consumed', 'revoked')`
    )
    .addCheckConstraint(
      "music_representation_release_grant_purpose",
      sql`purpose in ('replace', 'upgrade', 'retire')`
    )
    .execute();
  await db.schema
    .createTable("music_representation_release_files")
    .addColumn("grant_id", "text", (c) =>
      c.notNull().references("music_representation_release_grants.id").onDelete("restrict")
    )
    .addColumn("representation_id", "text", (c) => c.notNull())
    .addColumn("track_id", "text", (c) => c.notNull())
    .addColumn("file_asset_id", "text", (c) => c.notNull())
    .addColumn("path", "text", (c) => c.notNull())
    .addColumn("device_id", "text", (c) => c.notNull())
    .addColumn("inode", "text", (c) => c.notNull())
    .addColumn("size_bytes", "bigint", (c) => c.notNull())
    .addColumn("mtime", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("music_representation_release_file", ["grant_id", "track_id"])
    .execute();
  await db.schema
    .createIndex("music_representation_release_file_asset")
    .on("music_representation_release_files")
    .columns(["file_asset_id", "grant_id"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  if (!db.isTransaction) return db.transaction().execute(down);
  if (db.getExecutor().adapter instanceof PostgresAdapter)
    await sql`lock table music_representation_release_grants, music_representation_release_files in access exclusive mode nowait`.execute(
      db
    );
  // an active grant belongs to a deletion plan that may still be executing: never drop it
  const active = await sql<{
    present: number;
  }>`select 1 as present from music_representation_release_grants where status = 'active' limit 1`.execute(
    db
  );
  if (active.rows.length)
    throw new Error("Active music rendition release grants must be resolved before rollback");
  await db.schema.dropTable("music_representation_release_files").execute();
  await db.schema.dropTable("music_representation_release_grants").execute();
}
