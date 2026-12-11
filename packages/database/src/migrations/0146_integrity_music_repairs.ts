import { PostgresAdapter, sql, type Kysely } from "kysely";

/** Exact repair-to-journal ownership, retained independently of mutable Music mappings. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema
    .createTable("integrity_music_repairs")
    .addColumn("plan_id", "text", (c) => c.primaryKey())
    .addColumn("deletion_plan_id", "text", (c) => c.notNull().unique())
    .addColumn("grant_id", "text", (c) => c.notNull().unique())
    .addColumn("representation_id", "text", (c) => c.notNull())
    .addColumn("track_id", "text", (c) => c.notNull())
    .addColumn("file_asset_id", "text", (c) => c.notNull())
    .addColumn("canonical_json", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  if (!db.isTransaction) return db.transaction().execute(down);
  if (db.getExecutor().adapter instanceof PostgresAdapter)
    await sql`lock table integrity_music_repairs in access exclusive mode nowait`.execute(db);
  const r = await sql<{ n: number }>`select count(*) n from integrity_music_repairs`.execute(db);
  if (Number(r.rows[0]?.n)) throw new Error("Cannot discard Music integrity recovery evidence");
  await db.schema.dropTable("integrity_music_repairs").execute();
}
