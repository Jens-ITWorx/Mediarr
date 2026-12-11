import { PostgresAdapter, sql, type Kysely } from "kysely";

/** Verified Add is additive. Legacy identities, jobs and adoption remain unchanged. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("music_add_requests")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("actor_user_id", "text", (c) =>
      c.notNull().references("users.id").onDelete("restrict")
    )
    .addColumn("input_json", "text", (c) => c.notNull())
    .addColumn("input_hash", "text", (c) => c.notNull())
    .addColumn("revision", "integer", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("cursor", "integer", (c) => c.notNull())
    .addColumn("total", "integer", (c) => c.notNull())
    .addColumn("reverify_rounds", "integer", (c) => c.notNull())
    .addColumn("current_job_id", "text", (c) => c.references("jobs.id").onDelete("restrict"))
    .addColumn("error", "text")
    .addColumn("result_json", "text")
    .addColumn("result_hash", "text")
    .addColumn("correlation_id", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addCheckConstraint(
      "music_add_request_status",
      sql`status in ('queued','verifying','failed','cancelled','applied')`
    )
    .addCheckConstraint(
      "music_add_request_bounds",
      sql`revision between 1 and 2147483647 and total between 0 and 500 and cursor between 0 and total and reverify_rounds between 0 and 3`
    )
    .execute();
  await db.schema
    .createIndex("music_add_active_selection")
    .on("music_add_requests")
    .columns(["actor_user_id", "input_hash"])
    .unique()
    .where(sql<boolean>`status in ('queued','verifying')`)
    .execute();
  await db.schema
    .createTable("music_add_witnesses")
    .addColumn("request_id", "text", (c) =>
      c.notNull().references("music_add_requests.id").onDelete("restrict")
    )
    .addColumn("revision", "integer", (c) => c.notNull())
    .addColumn("group_index", "integer", (c) => c.notNull())
    .addColumn("evidence_json", "text", (c) => c.notNull())
    .addColumn("evidence_hash", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("music_add_witness_key", ["request_id", "revision", "group_index"])
    .addCheckConstraint(
      "music_add_witness_bounds",
      sql`revision between 1 and 2147483647 and group_index between 0 and 499`
    )
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  if (!db.isTransaction) return db.transaction().execute(down);
  if (db.getExecutor().adapter instanceof PostgresAdapter)
    await sql`lock table music_add_requests, music_add_witnesses in access exclusive mode nowait`.execute(
      db
    );
  const rows = await sql`select 1 from music_add_requests limit 1`.execute(db);
  if (rows.rows.length)
    throw new Error("Verified Music Add receipts require a pre-migration backup for rollback");
  await db.schema.dropTable("music_add_witnesses").execute();
  await db.schema.dropTable("music_add_requests").execute();
}
