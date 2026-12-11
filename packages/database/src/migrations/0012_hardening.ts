import { type Kysely } from "kysely";

/** Hardening (M15): Tdarr post-processing hold marker + persistent login lockouts. */
export async function up(db: Kysely<unknown>): Promise<void> {
  // While set (and in the future), the upgrade path must not replace/recycle this file —
  // an external post-processor (Tdarr) may legitimately be rewriting it.
  await db.schema
    .alterTable("file_assets")
    .addColumn("post_processing_until", "text")
    .execute();

  // Login lockouts survive restarts (M01 review finding: in-memory lockout resets on reboot).
  await db.schema
    .createTable("login_lockouts")
    .addColumn("lock_key", "text", (c) => c.primaryKey()) // "ip username"
    .addColumn("failures", "integer", (c) => c.notNull())
    .addColumn("locked_until", "text")
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("login_lockouts").execute();
  await db.schema.alterTable("file_assets").dropColumn("post_processing_until").execute();
}
