import { PostgresAdapter, sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const byteLength =
    db.getExecutor().adapter instanceof PostgresAdapter
      ? sql`octet_length(audiobook_binding)`
      : sql`length(cast(audiobook_binding as blob))`;
  await db.schema
    .alterTable("acquisition_delays")
    .addColumn("audiobook_binding", "text", (column) =>
      column.defaultTo(null).check(sql`${byteLength} <= 8192`)
    )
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
          "Audio delay binding downgrade requires a fresh read-committed transaction to preserve retained authority"
        );
      await sql`lock table acquisition_delays in access exclusive mode nowait`.execute(transaction);
    }
    const retained =
      await sql`select 1 from acquisition_delays where audiobook_binding is not null limit 1`.execute(
        transaction
      );
    if (retained.rows.length)
      throw new Error(
        "Retained Audio delay bindings preserve original authority; downgrade requires a pre-binding backup"
      );
    await transaction.schema
      .alterTable("acquisition_delays")
      .dropColumn("audiobook_binding")
      .execute();
  };
  if (db.isTransaction) await rollback(db);
  else {
    const transaction = db.transaction();
    await (postgres ? transaction.setIsolationLevel("read committed") : transaction).execute(
      rollback
    );
  }
}
