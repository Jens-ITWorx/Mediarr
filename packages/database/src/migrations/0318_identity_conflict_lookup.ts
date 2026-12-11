import type { Kysely } from "kysely";

/** Bounded exact-ID export checks share the canonical unresolved provider-conflict witness. */
export async function up(db: Kysely<unknown>) {
  await db.schema.createIndex("identity_conflicts_provider_scope_value").on("identity_conflicts")
    .columns(["provider", "namespace", "status", "value"]).execute();
}
export async function down(db: Kysely<unknown>) {
  await db.schema.dropIndex("identity_conflicts_provider_scope_value").execute();
}
