import type { Kysely } from "kysely";

/**
 * OP102: a source folder the operator never wants to import ("ignore this folder from now on").
 * One row per registered root + root-relative folder path. The import browser marks such folders
 * and the Workbench lists them with a way back. It only hides suggestions: nothing on disk is
 * touched and no media is deleted. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("workbench_ignored_folders")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("root_id", "text", (column) => column.notNull())
    .addColumn("relative_path", "text", (column) => column.notNull())
    .addColumn("created_at", "text", (column) => column.notNull())
    .addUniqueConstraint("workbench_ignored_folders_root_path_uq", ["root_id", "relative_path"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("workbench_ignored_folders").execute();
}
