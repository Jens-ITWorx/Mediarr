import type { Kysely } from "kysely";
export async function up(db: Kysely<unknown>) {
  await db.schema.createTable("observe_action_intents")
    .addColumn("id", "text", c => c.primaryKey())
    .addColumn("actor_id", "text", c => c.notNull().references("users.id").onDelete("cascade"))
    .addColumn("action_json", "text", c => c.notNull())
    .addColumn("source_revision", "text", c => c.notNull())
    .addColumn("revision", "text", c => c.notNull())
    .addColumn("state", "text", c => c.notNull())
    .addColumn("reason", "text")
    .addColumn("created_at", "text", c => c.notNull())
    .addColumn("updated_at", "text", c => c.notNull())
    .addColumn("attempted_at", "text")
    .execute();
  await db.schema.createIndex("observe_action_intents_actor").on("observe_action_intents").columns(["actor_id", "updated_at", "id"]).execute();
}
export async function down(db: Kysely<unknown>) { await db.schema.dropTable("observe_action_intents").execute(); }
