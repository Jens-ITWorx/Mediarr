import { sql, type Kysely } from "kysely";

/** Exact-target external retirement receipts. No payload/file deletion authority. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("torrent_retirements")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("torrent_id", "text", (c) => c.notNull())
    .addColumn("is_current", "integer", (c) =>
      c
        .notNull()
        .defaultTo(1)
        .check(sql`is_current in (0,1)`)
    )
    .addColumn("supersedes_id", "text")
    .addColumn("review_revision", "text", (c) => c.notNull())
    .addColumn("client_id", "text", (c) => c.notNull())
    .addColumn("external_id", "text", (c) => c.notNull())
    .addColumn("grab_id", "text", (c) => c.notNull())
    .addColumn("evidence_hash", "text", (c) => c.notNull())
    .addColumn("config_hash", "text", (c) => c.notNull())
    .addColumn("snapshot_ids", "text", (c) => c.notNull())
    .addColumn("evidence_json", "text")
    .addColumn("requested_by", "text", (c) => c.notNull())
    .addColumn("private_scope", "text", (c) =>
      c.check(sql`private_scope is null or private_scope = 'adult'`)
    )
    .addColumn("status", "text", (c) =>
      c
        .notNull()
        .check(sql`status in ('queued','dispatching','uncertain','needs_review','retired')`)
    )
    .addColumn("job_id", "text")
    .addColumn("reason", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("torrent_retirements_current_idx")
    .on("torrent_retirements")
    .column("torrent_id")
    .unique()
    .where(sql<boolean>`is_current = 1`)
    .execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  const result = await sql<{ n: number }>`select count(*) n from torrent_retirements`.execute(db);
  if (Number(result.rows[0]?.n))
    throw new Error("Cannot discard durable torrent retirement receipts");
  await db.schema.dropTable("torrent_retirements").execute();
}
