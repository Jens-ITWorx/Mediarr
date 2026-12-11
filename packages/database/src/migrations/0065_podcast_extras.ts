import { type Kysely } from "kysely";

/**
 * Podcasting 2.0 extras (master TODO 121/122): JSON documents kept next to the core rows so the
 * catalogue can show hosts/guests (`podcast:person`), funding links (`podcast:funding`), live
 * items (`podcast:liveItem`) and alternate enclosures (`podcast:alternateEnclosure`) without a
 * column per tag. Absent = the feed did not carry them.
 */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("podcast_shows").addColumn("extras", "text").execute();
  await db.schema.alterTable("podcast_episodes").addColumn("extras", "text").execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("podcast_shows").dropColumn("extras").execute();
  await db.schema.alterTable("podcast_episodes").dropColumn("extras").execute();
}
