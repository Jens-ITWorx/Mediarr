import { type Kysely, sql } from "kysely";

/**
 * Unified Operations Layer (M35). ONE coherent operational model answering "what requires attention,
 * why, and what can I safely do about it?": a deduplicated Attention Inbox (incidents, not raw events),
 * durable global runtime modes (Normal/Paused/Maintenance/Safe/Drain), and a Change Planner with config
 * version history + rollback. Safe Mode is a data-safety control: destructive automation refuses or
 * becomes plan-only.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // deduplicated operational incidents (fingerprint groups repeated occurrences into ONE item)
  await db.schema
    .createTable("attention_incidents")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("fingerprint", "text", (c) => c.notNull())
    .addColumn("kind", "text", (c) => c.notNull()) // integration-degraded | import-failed | path-mapping | ...
    .addColumn("severity", "text", (c) => c.notNull()) // critical | warning | info
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("detail", "text")
    .addColumn("source", "text", (c) => c.notNull())
    .addColumn("affected", "text") // JSON: affected object refs / counts
    .addColumn("actions", "text", (c) => c.notNull()) // JSON string[] of available action keys
    .addColumn("occurrences", "integer", (c) => c.notNull())
    .addColumn("first_seen_at", "text", (c) => c.notNull())
    .addColumn("last_seen_at", "text", (c) => c.notNull())
    .addColumn("state", "text", (c) => c.notNull()) // open | snoozed | resolved
    .addColumn("snoozed_until", "text")
    .addColumn("resolved_at", "text")
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  // one OPEN incident per fingerprint (a repeat increments it instead of creating a new row)
  await db.schema.createIndex("attention_fingerprint_state").on("attention_incidents").columns(["fingerprint", "state"]).execute();

  // config/policy change history — actor, before/after, version, rollback plan (Change Planner)
  await db.schema
    .createTable("config_changes")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("area", "text", (c) => c.notNull()) // root-folder | naming | retention | policy | path-mapping | ...
    .addColumn("actor", "text")
    .addColumn("before", "text", (c) => c.notNull())
    .addColumn("after", "text", (c) => c.notNull())
    .addColumn("reason", "text")
    .addColumn("config_version", "integer", (c) => c.notNull())
    .addColumn("rollback", "text") // JSON rollback plan (or a note when full rollback is impossible)
    .addColumn("status", "text", (c) => c.notNull()) // planned | applied | rolled-back
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("applied_at", "text")
    .execute();

  // durable global runtime mode (default: normal)
  await sql`insert into app_settings (key, value, updated_at) values ('runtime.mode', 'normal', ${new Date().toISOString()}) on conflict (key) do nothing`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("config_changes").execute();
  await db.schema.dropTable("attention_incidents").execute();
  await sql`delete from app_settings where key = 'runtime.mode'`.execute(db);
}
