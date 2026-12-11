import { sql, type Kysely } from "kysely";
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("series_native_monitor_revisions")
    .addColumn("series_identity_id", "text", (c) =>
      c.notNull().primaryKey().references("series.identity_id").onDelete("cascade")
    )
    .addColumn("revision", "integer", (c) => c.notNull().check(sql`revision > 0`))
    .execute();
  await db.schema
    .createTable("episode_monitor_origins")
    .addColumn("episode_identity_id", "text", (c) =>
      c.notNull().primaryKey().references("episodes.identity_id").onDelete("cascade")
    )
    .addColumn("origin", "text", (c) =>
      c.notNull().check(sql`origin in ('metadata','native-episode','native-season','reapply')`)
    )
    .execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of ["series_native_monitor_revisions", "episode_monitor_origins"]) {
    const result = await sql<{ n: number }>`select count(*) n from ${sql.table(table)}`.execute(db);
    if (Number(result.rows[0]?.n))
      throw new Error("Cannot remove persisted native monitoring evidence");
  }
  await db.schema.dropTable("episode_monitor_origins").execute();
  await db.schema.dropTable("series_native_monitor_revisions").execute();
}
