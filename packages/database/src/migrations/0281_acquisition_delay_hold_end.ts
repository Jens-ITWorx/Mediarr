import type { Kysely } from "kysely";

/**
 * ST041: an operator may end a delay-profile hold early ("Grab now"). The durable delayed intent
 * records who ended the hold and when; the next sweep then runs the normal acquisition path with
 * the delay window treated as elapsed for that one intent. A genuinely new trigger that reopens the
 * intent clears it again. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("acquisition_delays").addColumn("hold_ended_at", "text").execute();
  await db.schema.alterTable("acquisition_delays").addColumn("hold_ended_by", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("acquisition_delays").dropColumn("hold_ended_by").execute();
  await db.schema.alterTable("acquisition_delays").dropColumn("hold_ended_at").execute();
}
