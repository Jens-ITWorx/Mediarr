import type { Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("sonarr_report_holds")
    .addColumn("report_id", "text", (c) =>
      c.notNull().references("migration_reports.id").onDelete("cascade")
    )
    .addColumn("position", "integer", (c) => c.notNull())
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("finding", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("sonarr_report_holds_pk", ["report_id", "position"])
    .execute();
  await db.schema
    .createIndex("sonarr_report_holds_reason")
    .on("sonarr_report_holds")
    .columns(["report_id", "reason", "position"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("sonarr_report_holds").execute();
}
