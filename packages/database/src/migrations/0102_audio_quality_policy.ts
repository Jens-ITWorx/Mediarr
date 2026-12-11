import { PostgresAdapter, sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const byteLength =
    db.getExecutor().adapter instanceof PostgresAdapter
      ? sql`octet_length(audio_policy)`
      : sql`length(cast(audio_policy as blob))`;
  await db.schema
    .alterTable("quality_profiles")
    .addColumn("audio_policy", "text", (column) =>
      column.defaultTo(null).check(sql`${byteLength} <= 4096`)
    )
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const postgres = db.getExecutor().adapter instanceof PostgresAdapter;
  const rollback = async (transaction: Kysely<unknown>) => {
    if (postgres) {
      const isolation = await sql<{
        isolation: string;
      }>`select current_setting('transaction_isolation') as isolation`.execute(transaction);
      if (isolation.rows[0]?.isolation !== "read committed")
        throw new Error(
          "Audiobook policy rollback requires read committed isolation; use a fresh transaction"
        );
      // Exclude writers before taking a fresh admission snapshot; a retained RR snapshot is unsafe.
      await sql`lock table quality_profiles in access exclusive mode`.execute(transaction);
    }
    const assigned =
      await sql`select 1 from quality_profiles where audio_policy is not null limit 1`.execute(
        transaction
      );
    if (assigned.rows.length)
      throw new Error(
        "Audiobook policy rollback requires a pre-audio-policy backup; stored policies cannot be discarded"
      );
    await transaction.schema.alterTable("quality_profiles").dropColumn("audio_policy").execute();
  };
  if (db.isTransaction) await rollback(db);
  else {
    const transaction = db.transaction();
    await (postgres ? transaction.setIsolationLevel("read committed") : transaction).execute(
      rollback
    );
  }
}
