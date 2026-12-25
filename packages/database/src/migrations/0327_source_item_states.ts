import type { Kysely } from "kysely";

/**
 * What a kept source app last said about one item (owner decision 2026-12-16). The source sync
 * compares the donor's monitored flag with this baseline: an item nobody changed in Mediarr follows
 * the donor; an item edited in Mediarr becomes Mediarr's own (`mediarr_owned`) and never follows
 * again. An item the donor no longer lists gets `missing_since` and waits for an admin review
 * (`review`: kept / unmonitored); nothing is ever removed. Keyed by donor app + location so the
 * history survives forgetting and re-keeping a link. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("source_item_states")
    .addColumn("source_app", "text", (c) => c.notNull())
    .addColumn("source_location", "text", (c) => c.notNull())
    .addColumn("item_key", "text", (c) => c.notNull())
    .addColumn("kind", "text", (c) => c.notNull())
    .addColumn("resource_ref", "text", (c) => c.notNull())
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("donor_monitored", "integer", (c) => c.notNull())
    .addColumn("mediarr_owned", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("missing_since", "text")
    .addColumn("review", "text")
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("source_item_states_pk", ["source_app", "source_location", "item_key"])
    .execute();
  await db.schema
    .createIndex("source_item_states_missing")
    .on("source_item_states")
    .columns(["missing_since", "review"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("source_item_states").execute();
}
