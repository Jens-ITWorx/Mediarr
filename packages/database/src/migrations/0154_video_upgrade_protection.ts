import { sql, type Kysely } from "kysely";
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("video_upgrade_protection")
    .addColumn("kind", "text", c => c.notNull()).addColumn("parent_id", "text", c => c.notNull())
    .addColumn("protected", "integer", c => c.notNull()).addColumn("revision", "text", c => c.notNull())
    .addColumn("updated_at", "text", c => c.notNull()).addColumn("actor_id", "text", c => c.notNull())
    .addPrimaryKeyConstraint("video_upgrade_protection_pk", ["kind", "parent_id"])
    .addCheckConstraint("video_upgrade_protection_values", sql`kind in ('movie','series') and protected in (0,1) and length(revision)=64`).execute();
  await db.schema.createTable("video_upgrade_protection_operations")
    .addColumn("operation_id", "text", c => c.primaryKey()).addColumn("actor_id", "text", c => c.notNull())
    .addColumn("kind", "text", c => c.notNull()).addColumn("parent_id", "text", c => c.notNull())
    .addColumn("request_digest", "text", c => c.notNull()).addColumn("receipt", "text", c => c.notNull())
    .addColumn("completed_at", "text", c => c.notNull())
    .addCheckConstraint("video_upgrade_protection_receipt_size", sql`length(receipt)<=4096 and length(request_digest)=64`).execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("video_upgrade_protection_operations").execute();
  await db.schema.dropTable("video_upgrade_protection").execute();
}
