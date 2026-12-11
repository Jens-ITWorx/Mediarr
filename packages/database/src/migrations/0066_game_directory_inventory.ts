import type { Kysely } from "kysely";

/** PC releases are directories, not regular file assets. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("game_editions").addColumn("directory_path", "text").execute();
  await db.schema.alterTable("game_editions").addColumn("directory_size_bytes", "bigint").execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("game_editions").dropColumn("directory_size_bytes").execute();
  await db.schema.alterTable("game_editions").dropColumn("directory_path").execute();
}
