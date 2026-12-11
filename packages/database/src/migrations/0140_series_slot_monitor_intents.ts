import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("series_slot_monitor_intents")
    .addColumn("series_identity_id", "text", (c) =>
      c.notNull().references("series.identity_id").onDelete("cascade")
    )
    .addColumn("slot_key", "text", (c) => c.notNull())
    .addColumn("monitored", "integer", (c) => c.notNull().check(sql`monitored in (0,1)`))
    .addColumn("revision", "integer", (c) => c.notNull().check(sql`revision > 0`))
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("series_slot_monitor_intents_pk", ["series_identity_id", "slot_key"])
    .execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  const row = await sql<{ n: number }>`select count(*) n from series_slot_monitor_intents`.execute(
    db
  );
  if (Number(row.rows[0]?.n))
    throw new Error("Cannot remove persisted Series slot monitoring wishes");
  await db.schema.dropTable("series_slot_monitor_intents").execute();
}
