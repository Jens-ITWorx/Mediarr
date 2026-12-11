import { type Kysely } from "kysely";

/**
 * Hardening wave 2 (audit S4/S6) — durable execution evidence for the import journal.
 *
 * - import_plan_executions: one row per plan while an executor owns it. The owner renews
 *   `lease_expires_at`; a plan left `executing` with an expired (or missing) lease was interrupted
 *   by a crash, so the interrupted-import sweep may release its space reservations and retire it.
 * - import_partial_artifacts: every `.mediarr-partial` the executor created, recorded by exact
 *   (dev, ino) before any byte is copied, plus the SHA-256 the copy streamed (S6). The sweep removes
 *   only a partial whose current identity equals this record; the unlink step of a cross-device
 *   move requires the placed object to read back to this digest.
 *
 * No foreign keys: both tables are bookkeeping that must never block plan retention.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("import_plan_executions")
    .ifNotExists()
    .addColumn("plan_id", "text", (c) => c.primaryKey())
    .addColumn("owner", "text", (c) => c.notNull())
    .addColumn("started_at", "text", (c) => c.notNull())
    .addColumn("lease_expires_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createTable("import_partial_artifacts")
    .ifNotExists()
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("plan_id", "text", (c) => c.notNull())
    .addColumn("step_index", "integer", (c) => c.notNull())
    .addColumn("path", "text", (c) => c.notNull())
    .addColumn("device_id", "text", (c) => c.notNull())
    .addColumn("inode", "text", (c) => c.notNull())
    .addColumn("sha256", "text")
    .addColumn("source_fence", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("removed_at", "text")
    .execute();
  await db.schema
    .createIndex("import_partial_artifacts_plan_idx")
    .ifNotExists()
    .on("import_partial_artifacts")
    .columns(["plan_id", "path"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("import_partial_artifacts_plan_idx").ifExists().execute();
  await db.schema.dropTable("import_partial_artifacts").ifExists().execute();
  await db.schema.dropTable("import_plan_executions").ifExists().execute();
}
