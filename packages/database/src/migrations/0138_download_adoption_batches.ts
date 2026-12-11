import { sql, type Kysely } from "kysely";

/**
 * Ledger #219 — batch adoption of existing torrent/queue jobs.
 *
 * A batch is a read-only proposal over the currently observed client jobs. Each item records the
 * exact evidence the proposal was classified from (candidates, reason codes, evidence hash) and,
 * once applied, the grab that now owns the job. `idempotency_key` is unique so an apply retried
 * after a crash or a concurrent second apply can never register the same item twice.
 *
 * Owner decision 2026-10-29: only video (movies, single episodes, season and multi-season packs)
 * is auto-proposed; book and audiobook jobs always go to operator review.
 *
 * `slot_key` records the representation slot key for pack items, which fan out to many episode
 * representations and therefore have no single `representation_slot_id`.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("download_adoption_batches")
    .ifNotExists()
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("created_by", "text")
    .addColumn("status", "text", (c) =>
      c.notNull().check(sql`status in ('proposed','applying','done','cancelled')`)
    )
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("evidence_hash", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createTable("download_adoption_batch_items")
    .ifNotExists()
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("batch_id", "text", (c) =>
      c.notNull().references("download_adoption_batches.id").onDelete("cascade")
    )
    .addColumn("observation_id", "text", (c) => c.notNull())
    .addColumn("client_id", "text", (c) => c.notNull())
    .addColumn("external_id", "text", (c) => c.notNull())
    .addColumn("state", "text", (c) =>
      c
        .notNull()
        .check(
          sql`state in ('proposed','needs_review','approved','adopted','failed','dismissed','released')`
        )
    )
    .addColumn("resource_ref", "text")
    .addColumn("representation_slot_id", "text")
    .addColumn("slot_key", "text")
    .addColumn("candidates_json", "text", (c) => c.notNull())
    .addColumn("reason_codes", "text", (c) => c.notNull())
    .addColumn("evidence_hash", "text")
    .addColumn("grab_id", "text")
    .addColumn("idempotency_key", "text", (c) => c.notNull().unique())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("download_adoption_batch_items_batch_idx")
    .ifNotExists()
    .on("download_adoption_batch_items")
    .columns(["batch_id", "state"])
    .execute();
  await db.schema
    .createIndex("download_adoption_batch_items_grab_idx")
    .ifNotExists()
    .on("download_adoption_batch_items")
    .columns(["grab_id"])
    .execute();
  await db.schema
    .createIndex("download_adoption_batches_status_idx")
    .ifNotExists()
    .on("download_adoption_batches")
    .columns(["status"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("download_adoption_batches_status_idx").ifExists().execute();
  await db.schema.dropIndex("download_adoption_batch_items_grab_idx").ifExists().execute();
  await db.schema.dropIndex("download_adoption_batch_items_batch_idx").ifExists().execute();
  await db.schema.dropTable("download_adoption_batch_items").ifExists().execute();
  await db.schema.dropTable("download_adoption_batches").ifExists().execute();
}
