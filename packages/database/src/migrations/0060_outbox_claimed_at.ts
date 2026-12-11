import { type Kysely } from "kysely";

/**
 * Outbox crash recovery: `claimed_at` timestamps the moment a dispatcher flips a row to
 * "delivering". A process that dies between claim and outcome previously stranded the row in
 * "delivering" forever (the pickup query only selects "pending"); with a claim timestamp, stale
 * claims can be detected after a lease window and recovered. Pre-existing "delivering" rows
 * (claimed before this column existed) keep a NULL claimed_at and are treated as stale.
 */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("outbox").addColumn("claimed_at", "text").execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("outbox").dropColumn("claimed_at").execute();
}
