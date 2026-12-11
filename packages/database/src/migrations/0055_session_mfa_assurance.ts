import type { Kysely } from "kysely";

/** Persist when a session most recently proved a second factor; legacy sessions are unassured. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("sessions").addColumn("mfa_verified_at", "text").execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("sessions").dropColumn("mfa_verified_at").execute();
}
