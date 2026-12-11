import type { Kysely } from "kysely";

/** Explicit private-chat admin delegation and short-lived one-use failed-download actions. */
export async function up(db: Kysely<unknown>) {
  await db.schema.createTable("telegram_admin_links")
    .addColumn("target_id", "text", c => c.primaryKey().references("notification_targets.id").onDelete("cascade"))
    .addColumn("actor_user_id", "text", c => c.notNull().references("users.id").onDelete("cascade"))
    .addColumn("telegram_user_id", "text", c => c.notNull())
    .addColumn("chat_id", "text", c => c.notNull())
    .addColumn("enabled", "integer", c => c.notNull().defaultTo(0))
    .addColumn("revision", "text", c => c.notNull())
    .addColumn("target_binding", "text", c => c.notNull())
    .addColumn("webhook_url", "text", c => c.notNull())
    .addColumn("webhook_secret", "text", c => c.notNull())
    .addColumn("webhook_state", "text", c => c.notNull().defaultTo("pending"))
    .addColumn("created_at", "text", c => c.notNull())
    .addColumn("updated_at", "text", c => c.notNull()).execute();
  await db.schema.createTable("telegram_download_actions")
    .addColumn("id", "text", c => c.primaryKey())
    .addColumn("nonce_hash", "text", c => c.notNull().unique())
    .addColumn("target_id", "text", c => c.notNull().references("telegram_admin_links.target_id").onDelete("cascade"))
    .addColumn("actor_user_id", "text", c => c.notNull().references("users.id").onDelete("cascade"))
    .addColumn("link_revision", "text", c => c.notNull())
    .addColumn("incident_id", "text", c => c.notNull().references("notification_incidents.id").onDelete("cascade"))
    .addColumn("grab_id", "text", c => c.notNull().references("grabs.id").onDelete("cascade"))
    .addColumn("source_binding", "text", c => c.notNull())
    .addColumn("action", "text", c => c.notNull())
    .addColumn("state", "text", c => c.notNull().defaultTo("ready"))
    .addColumn("job_id", "text", c => c.references("jobs.id").onDelete("set null"))
    .addColumn("reason", "text")
    .addColumn("created_at", "text", c => c.notNull())
    .addColumn("expires_at", "text", c => c.notNull())
    .addColumn("consumed_at", "text")
    .addUniqueConstraint("telegram_download_actions_delegation", ["target_id", "incident_id", "grab_id", "action", "link_revision", "source_binding"]).execute();
  await db.schema.createIndex("telegram_download_actions_expiry").on("telegram_download_actions").columns(["expires_at", "state"]).execute();
}
export async function down(db: Kysely<unknown>) {
  await db.schema.dropTable("telegram_download_actions").execute();
  await db.schema.dropTable("telegram_admin_links").execute();
}
