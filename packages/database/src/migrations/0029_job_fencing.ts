import { type Kysely, sql } from "kysely";

/**
 * Job linearizability & fencing (R1). Adds a durable per-job EXECUTION GENERATION so a stale worker
 * (whose lease was reclaimed by another worker) is structurally unable to heartbeat/complete/fail/
 * cancel-finalize a NEWER execution — every execution-state write is now fenced by the generation it
 * claimed. Adds a DB-enforced ACTIVE-IDEMPOTENCY unique index so two concurrent enqueues with the same
 * key produce exactly one active logical job (no process mutex, works on SQLite + PostgreSQL).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("jobs").addColumn("execution_generation", "integer", (c) => c.notNull().defaultTo(0)).execute();

  // exactly one ACTIVE (queued|running) job per (type, idempotency_key); completed jobs drop out so a
  // later enqueue of the same key is allowed. Partial unique index — supported by both dialects.
  await sql`create unique index jobs_active_idempotency on jobs (type, idempotency_key) where idempotency_key is not null and status in ('queued','running')`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists jobs_active_idempotency`.execute(db);
  await db.schema.alterTable("jobs").dropColumn("execution_generation").execute();
}
