import { sql, type Kysely } from "kysely";

/**
 * V3-H12 — a concurrency-safe, bulk-friendly allocator for Servarr compat numeric ids. The old
 * `max(numeric_id)+1` + one-insert-per-series is O(series) on cold start and RACES two personas
 * (/compat/sonarr and /compat/sonarr-4k first-syncing in parallel both read the same max → id
 * collisions). This durable counter lets a caller reserve a contiguous BLOCK of ids atomically, then
 * bulk-insert. Seeded past any ids already allocated so existing installs keep their stable ids.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("compat_id_sequence")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("next_value", "integer", (c) => c.notNull())
    .execute();
  // seed the counter one past the highest id already handed out (0 → starts at 1)
  await sql`insert into compat_id_sequence (id, next_value) select 'compat', coalesce(max(numeric_id), 0) + 1 from compat_numeric_ids`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("compat_id_sequence").execute();
}
