import type { Kysely } from "kysely";

const fields = [
  ["detected_archive_format", "text"],
  ["observed_page_count", "integer"],
  ["observed_page_count_source", "text"],
  ["declared_page_count", "integer"],
  ["declared_page_count_source", "text"],
] as const;

/** One additive statement per column works on both SQLite and PostgreSQL. */
export async function up(db: Kysely<unknown>): Promise<void> {
  for (const [name, type] of fields)
    await db.schema.alterTable("comic_issues").addColumn(name, type).execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  for (const [name] of [...fields].reverse())
    await db.schema.alterTable("comic_issues").dropColumn(name).execute();
}
