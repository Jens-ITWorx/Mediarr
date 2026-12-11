import type { Kysely } from "kysely";

/** Opt-in owned remote collection rules and durable, non-replayable publication receipts. */
export async function up(db: Kysely<unknown>) {
  await db.schema.createTable("media_server_collection_rules")
    .addColumn("id", "text", c => c.primaryKey())
    .addColumn("integration_id", "text", c => c.references("integrations.id").onDelete("set null"))
    .addColumn("source_kind", "text", c => c.notNull())
    .addColumn("source_id", "text", c => c.notNull())
    .addColumn("domain", "text", c => c.notNull())
    .addColumn("library_id", "text", c => c.notNull())
    .addColumn("title", "text", c => c.notNull())
    .addColumn("actor_user_id", "text", c => c.notNull())
    .addColumn("revision", "text", c => c.notNull())
    .addColumn("config_revision", "text", c => c.notNull())
    .addColumn("policy_revision", "text", c => c.notNull())
    .addColumn("context_json", "text", c => c.notNull())
    .addColumn("status", "text", c => c.notNull())
    .addColumn("remote_collection_id", "text")
    .addColumn("ownership_json", "text")
    .addColumn("auto_enabled", "integer", c => c.notNull().defaultTo(0))
    .addColumn("created_at", "text", c => c.notNull())
    .addColumn("updated_at", "text", c => c.notNull())
    .addUniqueConstraint("media_server_collection_rules_remote", ["integration_id", "remote_collection_id"]).execute();
  await db.schema.createIndex("media_server_collection_rules_auto").on("media_server_collection_rules").columns(["auto_enabled", "id"]).execute();
  await db.schema.createTable("media_server_collection_operations")
    .addColumn("id", "text", c => c.primaryKey())
    .addColumn("rule_id", "text", c => c.notNull().references("media_server_collection_rules.id").onDelete("restrict"))
    .addColumn("actor_user_id", "text", c => c.notNull())
    .addColumn("policy_revision", "text", c => c.notNull())
    .addColumn("expected_rule_revision", "text", c => c.notNull())
    .addColumn("config_revision", "text", c => c.notNull())
    .addColumn("source_revision", "text", c => c.notNull())
    .addColumn("selection_json", "text", c => c.notNull())
    .addColumn("status", "text", c => c.notNull())
    .addColumn("phase", "text", c => c.notNull())
    .addColumn("native_before_json", "text")
    .addColumn("native_after_json", "text")
    .addColumn("job_id", "text", c => c.references("jobs.id").onDelete("set null"))
    .addColumn("reason_code", "text")
    .addColumn("dispatched_at", "text")
    .addColumn("completed_at", "text")
    .addColumn("created_at", "text", c => c.notNull())
    .addColumn("updated_at", "text", c => c.notNull()).execute();
  await db.schema.createIndex("media_server_collection_operations_rule").on("media_server_collection_operations").columns(["rule_id", "created_at"]).execute();
  await db.schema.createIndex("media_server_collection_operations_job").on("media_server_collection_operations").column("job_id").execute();
}
export async function down(db: Kysely<unknown>) {
  await db.schema.dropTable("media_server_collection_operations").execute();
  await db.schema.dropTable("media_server_collection_rules").execute();
}
