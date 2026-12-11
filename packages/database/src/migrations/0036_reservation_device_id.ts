import { sql, type Kysely } from "kysely";

/**
 * V3-H11 — multi-filesystem reservations keyed on the FILESYSTEM (device_id), not a path string.
 * `volume_root` stays as human-readable metadata, but capacity is accounted per device. A partial
 * UNIQUE(plan_id, device_id) over ACTIVE rows guarantees a plan holds at most ONE live reservation per
 * filesystem, so the atomic reservation set cannot be double-inserted or partially duplicated.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("space_reservations").addColumn("device_id", "text", (c) => c.notNull().defaultTo("")).execute();
  // Reservations are ephemeral; release any pre-existing active rows so the new unique index is safe.
  await sql`update space_reservations set released_at = ${sql.lit(new Date().toISOString())} where released_at is null`.execute(db);
  await sql`create unique index if not exists space_reservations_plan_device_active on space_reservations (plan_id, device_id) where released_at is null`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists space_reservations_plan_device_active`.execute(db);
  await db.schema.alterTable("space_reservations").dropColumn("device_id").execute();
}
