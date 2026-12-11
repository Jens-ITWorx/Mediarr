import type { Kysely } from "kysely";

/**
 * WebSub (PubSubHubbub) subscriptions for monitored sources (master TODO 21). The id doubles as the
 * unguessable callback path token; a push only brings the source's next poll forward — the pushed
 * content itself is never trusted or imported.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("websub_subscriptions")
    .addColumn("id", "text", (c) => c.primaryKey().notNull())
    .addColumn("source_id", "text", (c) =>
      c.notNull().references("monitorable_sources.id").onDelete("cascade")
    )
    .addColumn("hub", "text", (c) => c.notNull())
    .addColumn("topic", "text", (c) => c.notNull())
    .addColumn("secret", "text", (c) => c.notNull())
    .addColumn("state", "text", (c) => c.notNull())
    .addColumn("lease_expires_at", "text")
    .addColumn("last_push_at", "text")
    .addColumn("last_error", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("websub_subscriptions_source_idx")
    .on("websub_subscriptions")
    .column("source_id")
    .unique()
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("websub_subscriptions").ifExists().execute();
}
