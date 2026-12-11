import { type Kysely } from "kysely";

/**
 * V3-H10b — backfill execution fencing. A durable per-source `backfill_generation` that a backfill run
 * bumps when it CLAIMS the source's history walk. Every finalizing backfill write (cursor / processed /
 * done) is fenced by the generation captured at claim time, so a stale backfill worker (its source
 * since re-claimed under a higher generation) updates ZERO rows and cannot regress the backfill cursor
 * or mark it done. Independent of the future-tick `check_generation` (0035).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("monitorable_sources").addColumn("backfill_generation", "integer", (c) => c.notNull().defaultTo(0)).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("monitorable_sources").dropColumn("backfill_generation").execute();
}
