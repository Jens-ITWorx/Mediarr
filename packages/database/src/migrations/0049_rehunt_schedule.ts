import type { Kysely } from "kysely";

/**
 * Bounded re-Hunt scheduling (§21).
 *
 * When an exact release fails deterministically the right move is to look for a DIFFERENT release —
 * but "look again" without a bound is how automation turns one bad night into a permanent loop
 * hammering indexers. Re-Hunt is therefore scheduled per RESOURCE (the entity that is still missing),
 * with an attempt count, exponential backoff and a hard ceiling. On exhaustion it stops and escalates
 * to the Attention Inbox instead of retrying forever.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("recovery_rehunts")
    .addColumn("resource_ref", "text", (c) => c.primaryKey())
    /** the representation/format this re-Hunt is for; null = the resource as a whole */
    .addColumn("representation", "text")
    .addColumn("attempts", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("last_reason", "text")
    .addColumn("last_category", "text")
    .addColumn("last_attempt_at", "text")
    /** when the next attempt becomes eligible — the backoff gate */
    .addColumn("next_attempt_at", "text")
    /** set once the ceiling is reached; the loop stops and Attention owns it */
    .addColumn("exhausted_at", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("recovery_rehunts_due")
    .on("recovery_rehunts")
    .columns(["exhausted_at", "next_attempt_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("recovery_rehunts").execute();
}
