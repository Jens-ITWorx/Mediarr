import { sql, PostgresAdapter, type Kysely } from "kysely";

/**
 * M02's schema convention is explicit: byte counts use `bigint` because PostgreSQL `integer` is
 * 4 bytes. Migration 0025 violated it for `physical_files.size_bytes` and
 * `torrent_content.size_bytes`, so any media file ≥ 2 GiB — routine for 1080p/4K video — overflowed
 * the column on PostgreSQL. SQLite masked the defect (its INTEGER affinity is 8 bytes), which is
 * exactly the dialect drift the dual-lane test matrix exists to catch.
 *
 * SQLite therefore needs no change (and does not support ALTER COLUMN TYPE); PostgreSQL columns are
 * widened in place. Widening never loses data, so `down` is deliberately a no-op — narrowing back
 * could destroy real sizes.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // Kysely's executor exposes the dialect adapter; instanceof is the only non-throwing probe that
  // does not poison an in-progress PostgreSQL migration transaction with a failed statement.
  if (!(db.getExecutor().adapter instanceof PostgresAdapter)) return;
  await sql`alter table physical_files alter column size_bytes type bigint`.execute(db);
  await sql`alter table torrent_content alter column size_bytes type bigint`.execute(db);
}

export async function down(): Promise<void> {
  // Intentionally empty: the widened column remains valid for every earlier schema version.
}
