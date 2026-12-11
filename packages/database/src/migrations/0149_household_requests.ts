import type { Kysely } from "kysely";

/**
 * Household features (owner approval 2026-11-06).
 *
 * - `jobs.actor_user_id` / `grabs.actor_user_id`: the signed-in person whose action created the
 *   row. Null means the system did it (schedules, RSS, follow-up work). Plain text, no foreign key:
 *   history must survive a user being removed, and the projection shows "a removed user" then.
 * - `media_requests`: a household member asks for a film or series. The row records who asked,
 *   what, the decision (by whom, or `auto`), the library item once there is one, and when the
 *   requester was told it is ready.
 * - `user_request_policies`: per person and media type, whether a request is approved without an
 *   administrator, with an optional ceiling in GB the active quality profile may grab.
 *
 * Every statement is portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("jobs").addColumn("actor_user_id", "text").execute();
  await db.schema.alterTable("grabs").addColumn("actor_user_id", "text").execute();

  await db.schema
    .createTable("media_requests")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("user_id", "text", (c) => c.notNull().references("users.id").onDelete("cascade"))
    .addColumn("domain", "text", (c) => c.notNull()) // movie | series
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("year", "integer")
    .addColumn("tmdb_id", "text")
    .addColumn("note", "text")
    .addColumn("status", "text", (c) => c.notNull()) // pending | approved | declined | available
    .addColumn("entity_id", "text")
    .addColumn("decided_by", "text") // user id, or "auto"
    .addColumn("decided_at", "text")
    .addColumn("decision_reason", "text")
    .addColumn("available_at", "text")
    .addColumn("notified_at", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("media_requests_user_idx")
    .on("media_requests")
    .columns(["user_id", "created_at"])
    .execute();
  await db.schema
    .createIndex("media_requests_status_idx")
    .on("media_requests")
    .column("status")
    .execute();
  await db.schema
    .createIndex("media_requests_entity_idx")
    .on("media_requests")
    .column("entity_id")
    .execute();

  await db.schema
    .createTable("user_request_policies")
    .addColumn("user_id", "text", (c) => c.notNull().references("users.id").onDelete("cascade"))
    .addColumn("domain", "text", (c) => c.notNull())
    .addColumn("auto_approve", "integer", (c) => c.notNull())
    .addColumn("max_gb", "real")
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("user_request_policies_pk", ["user_id", "domain"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("user_request_policies").ifExists().execute();
  await db.schema.dropTable("media_requests").ifExists().execute();
  await db.schema.alterTable("grabs").dropColumn("actor_user_id").execute();
  await db.schema.alterTable("jobs").dropColumn("actor_user_id").execute();
}
