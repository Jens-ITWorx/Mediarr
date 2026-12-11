import { type Kysely, sql } from "kysely";

/**
 * Resource Governance (M31). A first-class admission layer over the durable Job Engine so heavy
 * archival/background work cannot starve interactive, time-sensitive automation. Each running job
 * holds a durable RESOURCE LEASE (workload + resource class + keys + heartbeat/expiry) so limits are
 * enforced from real state and never leak across worker restart/crash. Jobs record WHY they wait
 * (`waiting_reason`) for the Activity/Operations UI.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("jobs").addColumn("workload", "text").execute();
  await db.schema.alterTable("jobs").addColumn("waiting_reason", "text").execute();

  await db.schema
    .createTable("resource_leases")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("job_id", "text", (c) => c.notNull())
    .addColumn("workload", "text", (c) => c.notNull())
    .addColumn("resource_class", "text", (c) => c.notNull()) // cpu|disk|net|mixed
    .addColumn("keys", "text", (c) => c.notNull()) // JSON string[] of limit keys (client:x, indexer:y, ...)
    .addColumn("acquired_at", "text", (c) => c.notNull())
    .addColumn("heartbeat_at", "text", (c) => c.notNull())
    .addColumn("expires_at", "text", (c) => c.notNull())
    .addColumn("released_at", "text")
    .execute();

  // one live lease per job (releasing sets released_at; a job never double-holds)
  await db.schema.createIndex("resource_leases_job_active").on("resource_leases").columns(["job_id", "released_at"]).execute();

  // the configurable resource policy document lives in app_settings under "resource.policy"
  await sql`insert into app_settings (key, value, updated_at) values ('resource.policy', '{}', ${new Date().toISOString()}) on conflict (key) do nothing`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("resource_leases").execute();
  await db.schema.alterTable("jobs").dropColumn("waiting_reason").execute();
  await db.schema.alterTable("jobs").dropColumn("workload").execute();
  await sql`delete from app_settings where key = 'resource.policy'`.execute(db);
}
