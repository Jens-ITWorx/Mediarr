import { sql, type Kysely } from "kysely";

/** Private immutable recovery evidence, deliberately independent of mutable inventory rows. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema
    .createTable("file_record_retirements")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("file_asset_id", "text", (c) => c.notNull())
    .addColumn("plan_id", "text", (c) => c.notNull().unique())
    .addColumn("revision", "text", (c) => c.notNull())
    .addColumn("actor_id", "text", (c) => c.notNull())
    .addColumn("private_scope", "text", (c) =>
      c.notNull().check(sql`private_scope in ('adult','public')`)
    )
    .addColumn("before_image", "text", (c) => c.notNull())
    .addColumn("absence_evidence", "text", (c) => c.notNull())
    .addColumn("retired_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createTable("integrity_podcast_repairs")
    .addColumn("plan_id", "text", (c) => c.primaryKey())
    .addColumn("deletion_plan_id", "text", (c) => c.notNull().unique())
    .addColumn("episode_id", "text", (c) => c.notNull())
    .addColumn("file_asset_id", "text", (c) => c.notNull())
    .addColumn("canonical_json", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  for (const table of ["file_record_retirements", "integrity_podcast_repairs"]) {
    const result = await sql<{ n: number }>`select count(*) n from ${sql.table(table)}`.execute(db);
    if (Number(result.rows[0]?.n)) throw new Error("Cannot discard integrity recovery evidence");
  }
  await db.schema.dropTable("integrity_podcast_repairs").execute();
  await db.schema.dropTable("file_record_retirements").execute();
}
