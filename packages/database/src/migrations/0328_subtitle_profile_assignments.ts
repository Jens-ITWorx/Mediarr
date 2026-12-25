import type { Kysely } from "kysely";

/**
 * Per-item subtitle language profile (owner decision 2026-12-16, slice 6). A movie or series can
 * name its own language profile; it comes before the slot profile and the domain default in the
 * shared resolution order. `resource_ref` is `movie:<identity>` or `series:<identity>`; episodes
 * follow their series. `source` says who set it: "bazarr" rows follow a kept Bazarr source, any
 * other source is Mediarr's own choice and a sync never overwrites it. The profile id is not a
 * foreign key: a restore point may rewrite language profiles, and a missing profile is skipped
 * at resolution time. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("subtitle_profile_assignments")
    .addColumn("resource_ref", "text", (c) => c.primaryKey())
    .addColumn("language_profile_id", "text", (c) => c.notNull())
    .addColumn("source", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("subtitle_profile_assignments").execute();
}
