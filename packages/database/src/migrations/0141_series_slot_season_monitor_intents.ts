import { sql, type Kysely } from "kysely";
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("series_slot_season_monitor_intents")
    .addColumn("series_identity_id", "text", (c) =>
      c.notNull().references("series.identity_id").onDelete("cascade")
    )
    .addColumn("slot_key", "text", (c) => c.notNull())
    .addColumn("season_number", "integer", (c) => c.notNull().check(sql`season_number >= 0`))
    .addColumn("monitored", "integer", (c) => c.notNull().check(sql`monitored in (0,1)`))
    .addPrimaryKeyConstraint("series_slot_season_monitor_intents_pk", [
      "series_identity_id",
      "slot_key",
      "season_number",
    ])
    .addForeignKeyConstraint(
      "series_slot_season_monitor_parent_fk",
      ["series_identity_id", "slot_key"],
      "series_slot_monitor_intents",
      ["series_identity_id", "slot_key"],
      (c) => c.onDelete("cascade")
    )
    .execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  const row = await sql<{
    n: number;
  }>`select count(*) n from series_slot_season_monitor_intents`.execute(db);
  if (Number(row.rows[0]?.n)) throw new Error("Cannot remove persisted Series slot season wishes");
  await db.schema.dropTable("series_slot_season_monitor_intents").execute();
}
