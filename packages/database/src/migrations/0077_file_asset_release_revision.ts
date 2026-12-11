import type { Kysely } from "kysely";

/** Null leaves legacy/imported-without-grab files explicitly unknown. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("file_assets").addColumn("import_revision", "text").execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("file_assets").dropColumn("import_revision").execute();
}
