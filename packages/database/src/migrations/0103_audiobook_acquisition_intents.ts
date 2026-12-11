import { PostgresAdapter, sql, type Kysely } from "kysely";

/** Durable acquired authority, not inferred from legacy grabs or mutable profile names. */
export async function up(db: Kysely<unknown>): Promise<void> {
  const bytes =
    db.getExecutor().adapter instanceof PostgresAdapter
      ? sql`octet_length(payload)`
      : sql`length(cast(payload as blob))`;
  await db.schema
    .createTable("audiobook_acquisition_intents")
    .addColumn("grab_id", "text", (column) =>
      column.primaryKey().notNull().references("grabs.id").onDelete("restrict")
    )
    .addColumn("edition_identity_id", "text", (column) => column.notNull())
    .addColumn("payload", "text", (column) => column.notNull())
    .addColumn("status", "text", (column) => column.notNull())
    .addColumn("plan_id", "text", (column) =>
      column.references("import_plans.id").onDelete("restrict")
    )
    .addColumn("representation_id", "text")
    .addColumn("created_at", "text", (column) => column.notNull())
    .addColumn("updated_at", "text", (column) => column.notNull())
    .addColumn("completed_at", "text")
    .addUniqueConstraint("audiobook_acquisition_one_plan", ["plan_id"])
    .addCheckConstraint("audiobook_acquisition_payload_bytes", sql`${bytes} <= 16384`)
    .addCheckConstraint(
      "audiobook_acquisition_state",
      sql`(status = 'pending' and plan_id is null and representation_id is null and completed_at is null) or (status = 'journaled' and plan_id is not null and representation_id is null and completed_at is null) or (status = 'completed' and plan_id is not null and representation_id is not null and completed_at is not null)`
    )
    .execute();
  await db.schema
    .createIndex("audiobook_acquisition_edition_status")
    .on("audiobook_acquisition_intents")
    .columns(["edition_identity_id", "status"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const postgres = db.getExecutor().adapter instanceof PostgresAdapter;
  if (!db.isTransaction) {
    const transaction = db.transaction();
    return (postgres ? transaction.setIsolationLevel("read committed") : transaction).execute(down);
  }
  if (postgres) {
    const isolation = await sql<{
      transaction_isolation: string;
    }>`show transaction_isolation`.execute(db);
    if (isolation.rows[0]?.transaction_isolation !== "read committed")
      throw new Error(
        "Audio intent downgrade requires a fresh read-committed transaction to preserve retained evidence"
      );
    await sql`lock table audiobook_acquisition_intents in access exclusive mode nowait`.execute(db);
  }
  const retained = await sql`select 1 from audiobook_acquisition_intents limit 1`.execute(db);
  if (retained.rows.length)
    throw new Error(
      "Audio acquisition intents retain original authority and recovery evidence; downgrade requires a pre-intent backup"
    );
  await db.schema.dropTable("audiobook_acquisition_intents").execute();
}
