import type { Kysely } from "kysely";

/** Target-only retry ledger: never persists credential-bearing release URLs. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema
    .createTable("acquisition_delays")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("resource_ref", "text", (c) => c.notNull())
    .addColumn("slot_id", "text")
    .addColumn("slot_key", "text")
    .addColumn("representation_tag", "text")
    .addColumn("profile_id", "text", (c) => c.notNull())
    .addColumn("policy_fingerprint", "text", (c) => c.notNull())
    .addColumn("state", "text", (c) => c.notNull())
    .addColumn("next_at", "text", (c) => c.notNull())
    .addColumn("lease_until", "text")
    .addColumn("generation", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("attempts", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("correlation_id", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("acquisition_delays_due")
    .on("acquisition_delays")
    .columns(["state", "next_at"])
    .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.dropTable("acquisition_delays").execute();
}
