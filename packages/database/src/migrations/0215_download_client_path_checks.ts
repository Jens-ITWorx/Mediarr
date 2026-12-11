import type { Kysely } from "kysely";

/**
 * OP056: the outcome of the last read-only path check per download client (the verdict of
 * /download-clients/:id/path-validation), so the Downloads page can show it as a badge without
 * asking the client again. Evidence only — never a path, a setting or a file. Portable SQLite /
 * PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("download_client_path_checks")
    .addColumn("client_id", "text", (c) =>
      c.primaryKey().references("download_clients.id").onDelete("cascade")
    )
    // ok | problems | no_evidence | failed (the client could not be asked)
    .addColumn("verdict", "text", (c) => c.notNull())
    .addColumn("bad_folders", "integer", (c) => c.notNull())
    .addColumn("bad_mappings", "integer", (c) => c.notNull())
    .addColumn("checked_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("download_client_path_checks").ifExists().execute();
}
