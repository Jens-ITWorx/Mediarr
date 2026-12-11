import { PostgresAdapter, sql, type Kysely } from "kysely";

/** Preserve prepared rendition rows, ownership and every historical import binding. */
export async function up(db: Kysely<unknown>): Promise<void> {
  const bytes =
    db.getExecutor().adapter instanceof PostgresAdapter
      ? sql`octet_length(audio_target)`
      : sql`length(cast(audio_target as blob))`;
  await db.schema
    .createTable("music_rendition_desired_assignments")
    .addColumn("representation_id", "text", (c) =>
      c.primaryKey().notNull().references("music_representations.id").onDelete("restrict")
    )
    .addColumn("profile_id", "text", (c) =>
      c.notNull().references("representation_profiles.id").onDelete("restrict")
    )
    .addColumn("root_folder_id", "text", (c) =>
      c.notNull().references("root_folders.id").onDelete("restrict")
    )
    .addColumn("audio_target", "text", (c) => c.notNull())
    .addColumn("revision", "integer", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addCheckConstraint("music_rendition_desired_target_bytes", sql`${bytes} <= 256`)
    .addCheckConstraint(
      "music_rendition_desired_revision",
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
          "Music desired-assignment downgrade requires a fresh read-committed transaction"
        );
      await sql`lock table music_rendition_desired_assignments in access exclusive mode nowait`.execute(
        transaction
      );
    }
    const retained = await sql`select 1 from music_rendition_desired_assignments limit 1`.execute(
      transaction
    );
    if (retained.rows.length)
      throw new Error(
        "Retained Music desired assignments require a pre-assignment backup before downgrade"
      );
    await transaction.schema.dropTable("music_rendition_desired_assignments").execute();
  };
  if (db.isTransaction) await rollback(db);
  else {
    const transaction = db.transaction();
    await (postgres ? transaction.setIsolationLevel("read committed") : transaction).execute(
      rollback
    );
  }
}
