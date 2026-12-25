import { sql, PostgresAdapter, type Kysely } from "kysely";

/**
 * Same defect class as 0061: byte counts in 4-byte PostgreSQL `integer` columns. Jobs report
 * progress in bytes (`progress_current` / `progress_total`, from 0003) and Tdarr derivations record
 * the size of their output file (`output_size`, from 0122); both exceed 2 GiB for ordinary video and
 * failed with "integer out of range" on PostgreSQL. SQLite's INTEGER is already 8 bytes, so only
 * PostgreSQL columns are widened, in place and without data loss. `down` is deliberately a no-op:
 * narrowing back could destroy real values.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  if (!(db.getExecutor().adapter instanceof PostgresAdapter)) return;
  await sql`alter table jobs alter column progress_current type bigint`.execute(db);
  await sql`alter table jobs alter column progress_total type bigint`.execute(db);
  await sql`alter table tdarr_derivations alter column output_size type bigint`.execute(db);
}

export async function down(): Promise<void> {
  // Intentionally empty: the widened columns remain valid for every earlier schema version.
}
