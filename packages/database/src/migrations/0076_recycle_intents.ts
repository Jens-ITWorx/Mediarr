import type { Kysely } from "kysely";

/** A recycle destination and reviewed source are durable before any byte move. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("recycle_intents")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("original_path", "text", (c) => c.notNull())
    .addColumn("recycle_path", "text", (c) => c.notNull().unique())
    .addColumn("expected", "text", (c) => c.notNull())
    .addColumn("sha256", "text", (c) => c.notNull())
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("state", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("recycle_intents").execute();
}
