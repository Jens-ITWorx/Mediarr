import type { Kysely } from "kysely";

/**
 * Web Push (master TODO 330, DECISION_LOG 2026-10-28). Mediarr holds its own VAPID key pair (the
 * private key sealed at rest) and one row per subscribed browser/device. A subscription belongs to
 * the user who subscribed it; the push endpoint (a bearer capability URL) and the client keys are
 * sealed, and only `endpoint_hash` (SHA-256) is used for uniqueness.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("web_push_vapid")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("public_key", "text", (c) => c.notNull())
    .addColumn("private_key", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("web_push_subscriptions")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("user_id", "text", (c) => c.notNull().references("users.id").onDelete("cascade"))
    .addColumn("endpoint_hash", "text", (c) => c.notNull().unique())
    .addColumn("endpoint", "text", (c) => c.notNull())
    .addColumn("endpoint_origin", "text", (c) => c.notNull())
    .addColumn("keys", "text", (c) => c.notNull())
    .addColumn("label", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("last_success_at", "text")
    .addColumn("last_error_at", "text")
    .addColumn("last_error", "text")
    .execute();
  await db.schema
    .createIndex("web_push_subscriptions_user_idx")
    .on("web_push_subscriptions")
    .column("user_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("web_push_subscriptions").ifExists().execute();
  await db.schema.dropTable("web_push_vapid").ifExists().execute();
}
