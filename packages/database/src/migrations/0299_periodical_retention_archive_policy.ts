import type { Kysely } from "kysely";

/** OM109: existing retention keeps its recycle default. Archive is an explicit reviewed opt-in,
 * bound to a current administrator and a new revision whenever the retention choice changes. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("periodical_publications")
    .addColumn("retention_action", "text", (c) => c.notNull().defaultTo("recycle"))
    .execute();
  await db.schema
    .alterTable("periodical_publications")
    .addColumn("archive_root_folder_id", "text")
    .execute();
  await db.schema
    .alterTable("periodical_publications")
    .addColumn("archive_actor_id", "text")
    .execute();
  await db.schema
    .alterTable("periodical_publications")
    .addColumn("retention_revision", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("periodical_publications").dropColumn("retention_revision").execute();
  await db.schema.alterTable("periodical_publications").dropColumn("archive_actor_id").execute();
  await db.schema
    .alterTable("periodical_publications")
    .dropColumn("archive_root_folder_id")
    .execute();
  await db.schema.alterTable("periodical_publications").dropColumn("retention_action").execute();
}
