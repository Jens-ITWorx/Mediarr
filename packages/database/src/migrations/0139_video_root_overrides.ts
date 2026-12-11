import { sql, type Kysely } from "kysely";

/** Explicit item/slot policy; realized representation roots remain durable bindings. */
export async function up(db: Kysely<unknown>): Promise<void> {
  for (const [table, owner, column] of [
    ["movie_representation_root_overrides", "movies", "movie_identity_id"],
    ["series_representation_root_overrides", "series", "series_identity_id"],
  ] as const) {
    await db.schema
      .createTable(table)
      .addColumn(column, "text", (c) =>
        c.notNull().references(`${owner}.identity_id`).onDelete("cascade")
      )
      .addColumn("slot_key", "text", (c) => c.notNull())
      .addColumn("root_folder_id", "text", (c) =>
        c.references("root_folders.id").onDelete("restrict")
      )
      .addColumn("revision", "integer", (c) => c.notNull().check(sql`revision > 0`))
      .addColumn("pending_move_token", "text")
      .addColumn("previous_root_folder_id", "text", (c) =>
        c.references("root_folders.id").onDelete("restrict")
      )
      .addColumn("updated_at", "text", (c) => c.notNull())
      .addPrimaryKeyConstraint(`${table}_pk`, [column, "slot_key"])
      .execute();
  }
  await db.schema.alterTable("rename_operations").addColumn("root_move_token", "text").execute();
  await db.schema
    .createIndex("rename_operations_root_move_idx")
    .on("rename_operations")
    .columns(["resource_ref", "root_move_token"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of [
    "movie_representation_root_overrides",
    "series_representation_root_overrides",
  ] as const) {
    const result = await sql<{
      count: number;
    }>`select count(*) as count from ${sql.table(table)}`.execute(db);
    if (Number(result.rows[0]?.count ?? 0) !== 0)
      throw new Error("Cannot remove persisted video root override revisions");
  }
  const pending = await sql<{
    count: number;
  }>`select count(*) as count from rename_operations where root_move_token is not null and status not in ('completed','cancelled')`.execute(
    db
  );
  if (Number(pending.rows[0]?.count ?? 0))
    throw new Error("Cannot remove pending video root journals");
  await db.schema.dropIndex("rename_operations_root_move_idx").execute();
  await db.schema.alterTable("rename_operations").dropColumn("root_move_token").execute();
  await db.schema.dropTable("series_representation_root_overrides").execute();
  await db.schema.dropTable("movie_representation_root_overrides").execute();
}
