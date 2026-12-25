import type { Kysely } from "kysely";

/**
 * An administrator's decision on a source file whose episode no provider can prove: keep its links
 * as they are, or keep it unlinked. It holds only while the source names the same episodes, the file
 * has the same size and Mediarr has the same links; any change puts the file back under review.
 * Additive only. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("source_link_decisions")
    .addColumn("source_app", "text", (c) => c.notNull())
    .addColumn("path", "text", (c) => c.notNull())
    .addColumn("source_episodes", "text", (c) => c.notNull())
    .addColumn("episode_ids", "text", (c) => c.notNull())
    .addColumn("size_bytes", "bigint", (c) => c.notNull())
    .addColumn("decided_at", "text", (c) => c.notNull())
    .addColumn("decided_by", "text")
    .addPrimaryKeyConstraint("source_link_decisions_pk", ["source_app", "path"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("source_link_decisions").ifExists().execute();
}
