import type { Kysely } from "kysely";

/**
 * FE009: operator-defined if-then rules for newly added movies/series. A rule only ever performs an
 * action through an existing guarded setting path; every evaluation is recorded once per item so an
 * operator's later manual change is never re-overridden.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("new_item_rules")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("name", "text", (column) => column.notNull())
    .addColumn("enabled", "integer", (column) => column.notNull())
    .addColumn("definition", "text", (column) => column.notNull())
    .addColumn("created_at", "text", (column) => column.notNull())
    .addColumn("updated_at", "text", (column) => column.notNull())
    .execute();
  await db.schema
    .createTable("new_item_rule_applications")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("rule_id", "text", (column) => column.notNull())
    .addColumn("resource_ref", "text", (column) => column.notNull())
    .addColumn("outcome", "text", (column) => column.notNull())
    .addColumn("detail", "text")
    .addColumn("evaluated_at", "text", (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex("new_item_rule_applications_unique")
    .on("new_item_rule_applications")
    .columns(["rule_id", "resource_ref"])
    .unique()
    .execute();
  await db.schema
    .createIndex("new_item_rule_applications_recent_idx")
    .on("new_item_rule_applications")
    .column("evaluated_at")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("new_item_rule_applications").execute();
  await db.schema.dropTable("new_item_rules").execute();
}
