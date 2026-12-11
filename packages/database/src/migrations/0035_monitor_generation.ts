import { type Kysely } from "kysely";

/**
 * Monitor execution fencing (H-monitor). A durable per-source `check_generation` that a tick bumps
 * when it CLAIMS the source. Every finalizing write (cursor / next_check_at / health / error) is
 * fenced by the generation captured at claim time, so a stale worker that overran its lease — after a
 * newer worker re-claimed the source under a higher generation — updates ZERO rows and cannot regress
 * the cursor or schedule.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("monitorable_sources").addColumn("check_generation", "integer", (c) => c.notNull().defaultTo(0)).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("monitorable_sources").dropColumn("check_generation").execute();
}
