import type { Kysely } from "kysely";

/** FS106: a durable download intent must retain the numbering interpretation it was admitted under. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("grabs").addColumn("episode_order_revision", "text").execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("grabs").dropColumn("episode_order_revision").execute();
}
