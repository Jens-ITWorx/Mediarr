import { PostgresAdapter, sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("comic_reading_lists")
    .addColumn("archived_at", "text", (column) => column.defaultTo(null))
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const postgres = db.getExecutor().adapter instanceof PostgresAdapter;
  const rollback = async (transaction: Kysely<unknown>) => {
    if (postgres) {
      const isolation = await sql<{
        transaction_isolation: string;
      }>`select current_setting('transaction_isolation') as transaction_isolation`.execute(
        transaction
      );
      if (isolation.rows[0]?.transaction_isolation !== "read committed")
        throw new Error(
          "Comic reading-list lifecycle downgrade requires a fresh read-committed transaction to preserve retained archive state"
        );
      await sql`lock table comic_reading_lists in access exclusive mode nowait`.execute(
        transaction
      );
    }
    const retained = await sql`
      select 1 from comic_reading_lists where archived_at is not null limit 1
    `.execute(transaction);
    if (retained.rows.length)
      throw new Error(
        "Retained Comic reading-list archive state would be lost; downgrade requires a pre-archive backup"
      );
    await transaction.schema.alterTable("comic_reading_lists").dropColumn("archived_at").execute();
  };
  if (db.isTransaction) await rollback(db);
  else {
    const transaction = db.transaction();
    await (postgres ? transaction.setIsolationLevel("read committed") : transaction).execute(
      rollback
    );
  }
}
