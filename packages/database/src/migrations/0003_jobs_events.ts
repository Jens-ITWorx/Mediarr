import { type Kysely } from "kysely";

/** Durable jobs, schedules, domain events and integration outbox (M03). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("jobs")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("type", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull()) // queued|running|succeeded|failed|cancelled
    .addColumn("priority", "integer", (c) => c.notNull())
    .addColumn("resource_ref", "text") // e.g. "movie:<uuid>" — trace linkage
    .addColumn("payload", "text", (c) => c.notNull()) // JSON
    .addColumn("idempotency_key", "text")
    .addColumn("attempt", "integer", (c) => c.notNull())
    .addColumn("max_attempts", "integer", (c) => c.notNull())
    .addColumn("backoff_base_ms", "integer", (c) => c.notNull())
    .addColumn("run_at", "text", (c) => c.notNull()) // not-before time (delays/retries)
    .addColumn("timeout_ms", "integer")
    .addColumn("queued_at", "text", (c) => c.notNull())
    .addColumn("started_at", "text")
    .addColumn("finished_at", "text")
    .addColumn("lease_expires_at", "text")
    .addColumn("heartbeat_at", "text")
    .addColumn("worker_id", "text")
    .addColumn("cancel_requested", "integer", (c) => c.notNull())
    .addColumn("parent_job_id", "text")
    .addColumn("progress_current", "integer")
    .addColumn("progress_total", "integer")
    .addColumn("progress_unit", "text")
    .addColumn("phase", "text")
    .addColumn("result", "text") // JSON
    .addColumn("error", "text") // JSON {message, stack?, code?}
    .addColumn("correlation_id", "text", (c) => c.notNull())
    .execute();
  await db.schema.createIndex("jobs_claim_idx").on("jobs").columns(["status", "run_at", "priority"]).execute();
  await db.schema.createIndex("jobs_type_idx").on("jobs").columns(["type", "status"]).execute();
  await db.schema.createIndex("jobs_idem_idx").on("jobs").columns(["type", "idempotency_key", "status"]).execute();
  await db.schema.createIndex("jobs_parent_idx").on("jobs").column("parent_job_id").execute();
  await db.schema.createIndex("jobs_correlation_idx").on("jobs").column("correlation_id").execute();

  await db.schema
    .createTable("job_schedules")
    .addColumn("name", "text", (c) => c.primaryKey())
    .addColumn("job_type", "text", (c) => c.notNull())
    .addColumn("schedule", "text", (c) => c.notNull()) // JSON {kind:"interval", everyMs}
    .addColumn("payload", "text", (c) => c.notNull())
    .addColumn("enabled", "integer", (c) => c.notNull())
    .addColumn("next_run_at", "text", (c) => c.notNull())
    .addColumn("last_enqueued_at", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("events")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("type", "text", (c) => c.notNull())
    .addColumn("occurred_at", "text", (c) => c.notNull())
    .addColumn("correlation_id", "text")
    .addColumn("resource_ref", "text")
    .addColumn("job_id", "text")
    .addColumn("payload", "text", (c) => c.notNull())
    .execute();
  await db.schema.createIndex("events_correlation_idx").on("events").column("correlation_id").execute();
  await db.schema.createIndex("events_resource_idx").on("events").column("resource_ref").execute();
  await db.schema.createIndex("events_occurred_idx").on("events").column("occurred_at").execute();

  await db.schema
    .createTable("outbox")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("kind", "text", (c) => c.notNull()) // delivery adapter key (webhook, discord, ...)
    .addColumn("payload", "text", (c) => c.notNull())
    .addColumn("dedupe_key", "text")
    .addColumn("status", "text", (c) => c.notNull()) // pending|delivering|delivered|dead
    .addColumn("attempt", "integer", (c) => c.notNull())
    .addColumn("max_attempts", "integer", (c) => c.notNull())
    .addColumn("next_attempt_at", "text", (c) => c.notNull())
    .addColumn("last_error", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("delivered_at", "text")
    .execute();
  await db.schema.createIndex("outbox_dispatch_idx").on("outbox").columns(["status", "next_attempt_at"]).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const t of ["outbox", "events", "job_schedules", "jobs"]) {
    await db.schema.dropTable(t).execute();
  }
}
