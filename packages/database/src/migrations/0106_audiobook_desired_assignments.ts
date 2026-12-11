import { PostgresAdapter, sql, type Kysely } from "kysely";

/** Operational wishes are separate from immutable Edition/import/generation recipes. */
export async function up(db: Kysely<unknown>): Promise<void> {
  const bytes =
    db.getExecutor().adapter instanceof PostgresAdapter
      ? sql`octet_length(audio_target)`
      : sql`length(cast(audio_target as blob))`;
  await db.schema
    .createTable("audiobook_desired_assignments")
    .addColumn("edition_identity_id", "text", (c) =>
      c.primaryKey().notNull().references("audiobook_editions.identity_id").onDelete("restrict")
    )
    .addColumn("quality_profile_id", "text", (c) =>
      c.references("quality_profiles.id").onDelete("restrict")
    )
    .addColumn("root_folder_id", "text", (c) =>
      c.references("root_folders.id").onDelete("restrict")
    )
    .addColumn("audio_target", "text")
    .addColumn("revision", "integer", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addCheckConstraint("audiobook_desired_target_bytes", sql`${bytes} <= 256`)
    .addCheckConstraint(
      "audiobook_desired_revision",
      sql`revision >= 1 and revision <= 2147483647 and revision = cast(revision as integer)`
    )
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const postgres = db.getExecutor().adapter instanceof PostgresAdapter;
  const rollback = async (transaction: Kysely<unknown>) => {
    if (postgres) {
      const isolation = await sql<{
        transaction_isolation: string;
      }>`show transaction_isolation`.execute(transaction);
      if (isolation.rows[0]?.transaction_isolation !== "read committed")
        throw new Error(
          "Audio desired-assignment downgrade requires a fresh read-committed transaction"
        );
      await sql`lock table audiobook_desired_assignments in access exclusive mode nowait`.execute(
        transaction
      );
    }
    const retained = await sql`select 1 from audiobook_desired_assignments limit 1`.execute(
      transaction
    );
    if (retained.rows.length)
      throw new Error(
        "Retained Audio desired assignments require a pre-assignment backup before downgrade"
      );
    await transaction.schema.dropTable("audiobook_desired_assignments").execute();
  };
  if (db.isTransaction) await rollback(db);
  else {
    const transaction = db.transaction();
    await (postgres ? transaction.setIsolationLevel("read committed") : transaction).execute(
      rollback
    );
  }
}
